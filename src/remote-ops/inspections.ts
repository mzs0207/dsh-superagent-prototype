/** Reusable fixed diagnostics. No saved shell, SQL, login, raw logs or model calls. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key } from '../core/ids.ts'
import { nextRun, parseFrequency } from './frequency.ts'
import { ContainerSchema, InspectSchema } from './commands.ts'
import type { ManagedRemoteOps } from './managed.ts'
import { RemoteManagementError, RevisionSchema, type ManagedView } from './managed-types.ts'
import type { ProcessResult } from './runner.ts'

export const InspectionSchema = z.object({ environment: z.uuid(), server: z.uuid().optional(), container: ContainerSchema.optional(),
  path: InspectSchema.shape.path, resource: z.uuid().optional(), database: z.string().trim().min(1).max(100).optional() }).strict()
  .refine(plan => (!plan.path || !!plan.container) && (!plan.container || !!plan.server) && (!plan.resource || !!plan.server)
    && (!!plan.resource === !!plan.database), 'Select a host for targeted checks and a container for a file digest.')
export type Inspection = z.infer<typeof InspectionSchema>
export const SaveCheck = z.object({ revision: RevisionSchema, name: z.string().trim().min(1).max(80).regex(/^[^\p{C}]+$/u), plan: InspectionSchema }).strict()
const Field = z.enum(['state', 'image', 'health', 'revision', 'restarts', 'digest', 'errors', 'migration'])
const Fact = z.object({ target: z.string(), field: Field, value: z.string().nullable(), abnormal: z.boolean() })
export interface Report { at: number; ok: boolean; facts: z.infer<typeof Fact>[] }
export interface Difference { target: string; field: z.infer<typeof Field>; left?: string | null; right?: string | null; state: 'unknown' | 'equal' | 'changed' }
const Frequency = z.string().max(12).refine(value => parseFrequency(value) === value)
export const ScheduleInput = z.object({ frequency: Frequency, feishu: z.boolean() }).strict().nullable()
const Schedule = z.object({ generation: z.uuid(), frequency: Frequency, recipient: z.string().optional(), next: z.int(),
  last: z.int().optional(), incident: z.string().optional(), issues: z.array(z.string()).optional(), undeliverable: z.boolean().optional() }).strict()
export interface CheckChannel { binding: string; send(id: string, text: string): void; withdraw(id: string): void }
export const Template = SaveCheck.omit({ revision: true }).extend({ id: z.uuid(), binding: z.string(),
  restarts: z.number().optional(), schedule: Schedule.optional() })
export type SavedCheck = z.infer<typeof Template>
export const CheckFile = z.object({ items: z.array(Template).max(100), pending: z.array(z.string().regex(/^[a-f0-9]{32}$/)) }).strict()
export const RunCheck = z.object({ plan: InspectionSchema, revision: RevisionSchema, against: InspectionSchema.optional() }).strict()
export const ToolCheck = z.object({ id: z.uuid().optional(), against: z.uuid().optional(), plan: InspectionSchema.optional() }).strict()
  .refine(v => !(v.plan && (v.id || v.against)) && (!v.against || !!v.id && v.id !== v.against))
const conflict = () => new RemoteManagementError(409, 'remote/conflict', 'Inspection target changed. Review the current resources and save again.')
const invalid = () => new RemoteManagementError(400, 'invalid_input', 'Select trusted targets and obtain a complete sample before saving.')

function binding(view: ManagedView, plan: Inspection) {
  const env = view.environments.find(item => item.id === plan.environment)
  const hosts = env?.hosts.filter(host => !plan.server || host.id === plan.server)
  const db = env?.resources?.find(resource => resource.id === plan.resource)
  if (!env || !hosts?.length || hosts.some(h => !h.hostKeyFingerprint) || plan.resource && (db?.type !== 'postgresql'
    || ![db.database, ...db.additionalDatabases ?? []].includes(plan.database!))) throw invalid()
  return key(env.id, String(env.production), JSON.stringify(hosts.map(h => [h.id, h.host, h.port, h.username, h.hostKeyFingerprint])),
    db?.type === 'postgresql' ? JSON.stringify([db.id, db.host, db.port, db.username, db.tls, plan.database]) : '')
}

/** A missing or ambiguous target is not evidence of a difference, let alone equality. */
export function compare(left: Report, right: Report): Difference[] {
  const rows = new Map<string, Omit<Difference, 'state'>>()
  for (const side of ['left', 'right'] as const) for (const { target, field, value } of (side === 'left' ? left : right).facts) {
    const id = `${target}\0${field}`, row = rows.get(id) ?? { target, field }
    row[side] = side in row ? null : value
    rows.set(id, row)
  }
  return [...rows.values()].map(row => ({ ...row, state: row.left == null || row.right == null ? 'unknown' as const
    : row.left === row.right ? 'equal' as const : 'changed' as const }))
}

const Container = z.object({ Names: ContainerSchema, Image: z.string().min(1).max(400), State: z.string().regex(/^[a-z]+$/), Status: z.string() })
const Batch = z.object({ results: z.array(z.object({ server: z.string(), ok: z.boolean(), stdout: z.string(), stderr: z.string(),
  cancelled: z.boolean(), timedOut: z.boolean(), truncated: z.boolean() })) })
function complete(row: Pick<ProcessResult, 'ok' | 'truncated' | 'cancelled' | 'timedOut'>) {
  return row.ok && !row.truncated && !row.cancelled && !row.timedOut
}

/** Resolves each saved target again before use. A template conveys no credential authority. */
export class Inspections {
  constructor(private readonly remote: ManagedRemoteOps) {}

  channel?: () => CheckChannel | undefined
  private timer?: NodeJS.Timeout
  private sweep?: Promise<void>
  private readonly stopped = new AbortController()
  private readonly running = new Map<string, AbortController>()
  private wakeAt = 0
  private readonly drafts = new Map<string, { revision: number; plan: Inspection; at: number }>()

  async conversation(input: Inspection, signal: AbortSignal, worker?: () => boolean) {
    const plan = InspectionSchema.parse(input)
    const { revision } = await this.remote.store.view()
    const report = await this.run(plan, signal, { revision, worker })
    if (report.ok) {
      this.drafts.delete(plan.environment)
      if (this.drafts.size >= 10) this.drafts.delete(this.drafts.keys().next().value!)
      this.drafts.set(plan.environment, { revision, plan, at: report.at })
    }
    return report
  }

  recent(revision: number) {
    return [...this.drafts.values()].filter(item => item.revision === revision && item.at > Date.now() - 3_600_000).map(item => item.plan)
  }

  start(warn: () => void) {
    const check = () => { void this.tick().catch(warn) }
    this.timer = setInterval(check, 60_000)
    this.timer.unref()
    check()
  }
  async stop() {
    clearInterval(this.timer)
    this.stopped.abort()
    await this.sweep
  }

  /** The file records desired state before SQLite sees an ID. Replaying a handoff never mints a new notice. */
  private readonly deliver = (id: string, item?: SavedCheck) => {
    const channel = this.channel?.()
    if (!channel || item && channel.binding !== item.schedule?.recipient) {
      this.wakeAt = 0
      return false
    }
    if (item) channel.send(id, `只读巡检异常：${item.name}（${item.schedule!.issues!.join(',')}）。请在环境资源中核对，未执行修复。`)
    else channel.withdraw(id)
    return true
  }

  async schedule(id: string, input: z.infer<typeof ScheduleInput>, now = Date.now(), remove = false) {
    const settings = ScheduleInput.parse(input)
    const recipient = settings?.feishu ? this.channel?.()?.binding : undefined
    if (settings?.feishu && !recipient) throw new RemoteManagementError(400, 'remote/channel', 'Configure a private Feishu notification recipient first.')
    try {
      const all = await this.remote.store.checks(items => {
        const item = items.find(candidate => candidate.id === id)
        if (!item) throw new RemoteManagementError(404, 'remote/not-found', 'Inspection template not found.')
        if (remove) items.splice(items.indexOf(item), 1)
        else if (!settings) delete item.schedule
        else item.schedule = { generation: randomUUID(), recipient, frequency: settings.frequency, next: nextRun(settings.frequency, now) }
      }, this.deliver)
      this.running.get(id)?.abort()
      return all
    } finally { this.wakeAt = 0 }
  }

  async tick(now = Date.now()) {
    if (now < this.wakeAt || this.stopped.signal.aborted) return
    return this.sweep ??= this.due(now).catch(error => {
      this.wakeAt = 0
      throw error
    }).finally(() => { this.sweep = undefined })
  }
  private async due(now: number) {
    this.wakeAt = Infinity
    const items = await this.remote.store.checks(undefined, this.deliver)
    for (const item of items) {
      const schedule = item.schedule
      if (!schedule || this.stopped.signal.aborted) continue
      if (schedule.next > now) { this.wakeAt = Math.min(this.wakeAt, schedule.next); continue }
      const cancel = new AbortController()
      this.running.set(item.id, cancel)
      const signal = AbortSignal.any([cancel.signal, this.stopped.signal])
      try {
        const fresh = (await this.list()).find(entry => entry.id === item.id)
        if (signal.aborted || fresh?.schedule?.generation !== schedule.generation) continue
        let issues: string[], restarts: string | null | undefined
        try {
          const report = await this.run(item.plan, signal, { saved: item })
          issues = [...new Set(report.facts.filter(f => f.abnormal).map(f => f.field))]
          restarts = report.facts.find(f => f.field === 'restarts')?.value
        } catch (error) {
          if (signal.aborted) continue
          issues = [error instanceof RemoteManagementError && error.status === 409 ? 'changed' : 'unavailable']
        }
        if (signal.aborted) continue
        await this.remote.store.checks(items => {
          const current = items.find(saved => saved.id === item.id), state = current?.schedule
          if (!current || !state || state.generation !== schedule.generation || signal.aborted) return
          if (restarts) current.restarts = Number(restarts)
          const signature = issues.join(',')
          if (state.issues?.join(',') !== signature) {
            if (signature && state.recipient) state.incident = key('inspection', state.generation, String(state.next), signature)
            else delete state.incident
          }
          state.issues = issues
          state.undeliverable = !!state.recipient && state.recipient !== this.channel?.()?.binding
          state.last = now
          state.next = nextRun(state.frequency, now)
          this.wakeAt = Math.min(this.wakeAt, state.next)
        }, this.deliver)
      } finally { this.running.delete(item.id) }
    }
  }

  async run(input: Inspection, signal: AbortSignal, options: { revision?: number; saved?: SavedCheck; worker?: () => boolean } = {}): Promise<Report> {
    signal.throwIfAborted()
    const plan = InspectionSchema.parse(input), { environment, server, container, path, resource, database } = plan
    const view = await this.remote.store.view(), saved = options.saved
    if (options.revision !== undefined && options.revision !== view.revision) throw conflict()
    const scope = binding(view, plan)
    if (saved && saved.binding !== scope) throw conflict()
    const env = view.environments.find(item => item.id === environment)!
    if (resource && options.worker && !env.resources?.some(db => db.id === resource && db.allowWorker)) {
      throw new RemoteManagementError(400, 'resource_not_allowed', 'Worker database access is not enabled.')
    }
    const facts: Report['facts'] = []
    const add = (field: z.infer<typeof Field>, value: string | null, abnormal = false, target = '') => {
      facts.push({ field, target, value, abnormal: abnormal || value === null })
    }
    const inspect = async (action: 'status' | 'release' | 'logs' | 'file_sha256') => {
      signal.throwIfAborted()
      if (options.worker && !options.worker()) throw new RemoteManagementError(400, 'resource_not_allowed', 'Worker ticket ended.')
      return Batch.parse(await this.remote.inspect({ environment, server, action, ...(action !== 'status' && { container }),
        ...(action === 'file_sha256' && { path }), ...(action === 'logs' && { tail: 200, since: '30m' }) }, signal, view.revision)).results
    }
    const hosts = await inspect('status')
    for (const host of hosts) {
      const prefix = hosts.length > 1 ? `${env.hosts.find(h => h.id === host.server)!.name} / ` : ''
      if (!complete(host)) { add('state', null, true, prefix); continue }
      let found = false
      for (const line of host.stdout.split('\n')) {
        if (!line.trim()) continue
        let parsed: unknown
        try { parsed = JSON.parse(line) } catch { parsed = null }
        const row = Container.safeParse(parsed)
        if (!row.success) { add('state', null, true, prefix); break }
        const { Names, Image, State, Status } = row.data
        if (container && Names !== container) continue
        found = true
        const target = container ? '' : prefix + Names
        add('state', State, State !== 'running', target)
        add('image', Image, false, target)
        const health = /\((unhealthy|healthy|health: starting)\)/.exec(Status)?.[1]
        if (health) add('health', health, health !== 'healthy', target)
      }
      if (!found) add('state', null, true, prefix)
    }
    if (container && facts.some(f => f.field === 'state' && f.value === 'running')) {
      const release = (await inspect('release'))[0]!
      const meta = complete(release) && /^(\d+) ([0-9a-f]{7,64}|-)$/i.exec(release.stdout.trim())
      const restarts = meta ? Number(meta[1]) : null
      add('restarts', restarts === null ? null : String(restarts), restarts !== null && saved?.restarts !== undefined && restarts > saved.restarts)
      if (meta && meta[2] !== '-') add('revision', meta[2]!)
      const logs = (await inspect('logs'))[0]!
      const count = complete(logs) ? `${logs.stdout}\n${logs.stderr}`.split('\n').filter(line => /\b(error|fatal|panic|exception|traceback)\b/i.test(line)).length : null
      add('errors', count === null ? null : String(count), !!count)
      if (path) {
        const file = (await inspect('file_sha256'))[0]!
        add('digest', complete(file) ? /^([a-f\d]{64})\s/i.exec(file.stdout)?.[1] ?? null : null)
      }
    } else if (container) add('restarts', null)
    if (resource) {
      try {
        const sql = 'SELECT version_num FROM alembic_version ORDER BY version_num LIMIT 101'
        const result = await this.remote.databaseSql({ environment, host: server, resource, database, mode: 'read', sql }, signal,
          () => false, false, options.worker, view.revision)
        const values = result.rows.map(row => row[0])
        add('migration', !result.truncated && values.length && values.every(v => v && /^[\w.-]{1,100}$/.test(v)) ? values.join(', ') : null)
      } catch (error) {
        if (!(error instanceof RemoteManagementError) || error.code !== 'database_statement_failed') throw error
        add('migration', null)
      }
    }
    signal.throwIfAborted()
    return { at: Date.now(), facts, ok: facts.length > 0 && !facts.some(f => f.abnormal) }
  }

  async save(input: z.infer<typeof SaveCheck>, signal: AbortSignal) {
    const { name, plan, revision } = SaveCheck.parse(input)
    const sample = await this.run(plan, signal, { revision })
    if (!sample.facts.length || sample.facts.some(f => f.value === null)) throw invalid()
    const restarts = sample.facts.find(f => f.field === 'restarts')?.value
    const view = await this.remote.store.view()
    if (revision !== view.revision) throw conflict()
    const saved: SavedCheck = { name, plan, binding: binding(view, plan), id: randomUUID(), ...(restarts && { restarts: Number(restarts) }) }
    await this.remote.store.checks(items => {
      signal.throwIfAborted()
      if (items.length >= 100 || items.some(item => item.name === name)) throw invalid()
      items.push(saved)
    })
    return saved
  }
  list() { return this.remote.store.checks() }
  async repeat(id: string, signal: AbortSignal, worker?: () => boolean) {
    const saved = (await this.list()).find(item => item.id === id)
    if (!saved) throw new RemoteManagementError(404, 'remote/not-found', 'Inspection template not found.')
    return this.run(saved.plan, signal, { saved, worker })
  }
}
