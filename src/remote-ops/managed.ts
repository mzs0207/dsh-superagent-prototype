/** Shared management service: UI-only vault edits and scoped diagnostic and website operations. */
import { randomUUID } from 'node:crypto'
import { ManagedStore } from './managed-store.ts'
import { Inspections } from './inspections.ts'
import { matchingFiles } from './repository.ts'
import { TraceSchema, type ProjectTrace } from './managed-types.ts'
import { InventorySchema, normalizeName, type Inventory } from './inventory.ts'
import { diagnosticCommand, InspectSchema, planInspection, type InspectRequest } from './commands.ts'
import { productionQuery } from './query.ts'
import { RemoteOps } from './runner.ts'
import { probeHostKey, runManagedSsh, withManagedSshForward } from './managed-ssh.ts'
import type { WebsiteSystem } from './api.ts'
import { checkResource, isWebsiteApiPath, isWebsiteReadPath, openWebsite, type WebsiteConnection, type WebsiteReadResult,
  type WebsiteWriteResult } from './resource-checks.ts'
import { DatabaseSqlSchema, RemoteManagementError, ProbeSchema, TrustSchema, ResourceActionSchema, ResourceExecSchema, ResourceLoginSchema, ResourceSearchSchema,
  ResourceSessionReadSchema, ResourceSessionWriteSchema, type ConnectionTest, type HostKeyProbe, type ManagedEnvironment, type ManagedHost,
  type DatabaseSqlMutation, type DatabaseSqlPlan, type DatabaseSqlRequest, type ManagedView, type PostgresResource, type TemporaryWebsiteLogin,
  type WebsiteMode } from './managed-types.ts'
import { ProjectRefresh, type SummaryRuntime } from './project-refresh.ts'
import { assertDatabaseStatement, executeTunneledSql } from './database-sql.ts'
import { RemoteCall, interruption, type RemoteKind, type RemoteLog } from './remote-call.ts'

interface ManagedSshTransport {
  probe: typeof probeHostKey
  run: typeof runManagedSsh
}
interface Challenge { environment: string; host: string; address: string; port: number; revision: number; fingerprint: string; expires: number }
const LIMITS = { timeoutMs: 30000, maxOutputBytes: 65536 }
const WEBSITE_TTL_MS = 5 * 60_000
const MAX_WEBSITE_SESSIONS = 4
interface WebsiteOpening { owner: object; key: string; slot: string; stop: AbortController }
interface WebsiteLease extends WebsiteOpening {
  connection: WebsiteConnection
  origin: string
  system: WebsiteSystem
  temporary: boolean
  revision: number
  expiresAt: number
  timer: NodeJS.Timeout
  busy: boolean
}

export type DatabaseWriteTarget = { environment: ManagedEnvironment; database: PostgresResource & { id: string }; request: DatabaseSqlMutation; revision: number }

function hasDatabase(resource: PostgresResource, database: string): boolean {
  return resource.database === database || resource.additionalDatabases?.includes(database) === true
}

function selectDatabase(resource: PostgresResource, database?: string): string {
  if (database === undefined) {
    if (resource.additionalDatabases) {
      throw new RemoteManagementError(400, 'database_required', 'This connection has multiple databases. Specify a configured database name.')
    }
    return resource.database
  }
  if (!hasDatabase(resource, database)) {
    throw new RemoteManagementError(400, 'database_not_configured', 'That database is not configured on this connection.')
  }
  return database
}

function registeredProductionDatabase(view: ManagedView, target: PostgresResource, database: string): boolean {
  const host = normalizeName(target.host)
  return view.environments.some(env => env.production && env.resources?.some(resource =>
    resource.type === 'postgresql' && resource.port === target.port && normalizeName(resource.host) === host && hasDatabase(resource, database)))
}

function selectEnvironment(view: ManagedView, selector: string): ManagedEnvironment {
  const key = normalizeName(selector)
  const environment = view.environments.find(item => [item.id, item.name, ...item.aliases].some(value => normalizeName(value) === key))
  if (!environment) throw new RemoteManagementError(404, 'remote/not-found', 'Remote environment not found; create it in the environment management page')
  return environment
}

function requireTrustedFingerprint(host: ManagedHost): string {
  if (!host.hostKeyFingerprint) throw new RemoteManagementError(400, 'remote/untrusted', 'SSH host fingerprint is not trusted')
  return host.hostKeyFingerprint
}

// Resolve aliases first. A copied production host must not gain a shell through another environment.
function allowsCommand(view: ManagedView, environment: ManagedEnvironment, host: ManagedHost): boolean {
  return !environment.production && !environment.shared
    && !view.environments.some(env => env.production && env.hosts.some(other =>
      (other.port === host.port && normalizeName(other.host) === normalizeName(host.host))
      || (host.hostKeyFingerprint !== null && other.hostKeyFingerprint === host.hostKeyFingerprint)))
}

function registeredInProduction(view: ManagedView, origin: string): boolean {
  const hostOrigin = new URL(origin).origin
  return view.environments.some(item => item.production && item.resources?.some(
    resource => resource.type === 'website-account' && new URL(resource.origin).origin === hostOrigin))
}

/** Resolve the site from catalog metadata only; an unsaved credential cannot select an unregistered origin. */
function temporaryWebsite(view: ManagedView, environment: ManagedEnvironment, { system, origin, username }: TemporaryWebsiteLogin, worker: boolean) {
  const origins = new Set(environment.resources?.flatMap(item => item.type === 'website-account' && item.system === system ? [item.origin] : []))
  if (origin === undefined && origins.size === 1) origin = origins.values().next().value
  if (!origin || !origins.has(origin)) {
    throw new RemoteManagementError(400, 'website_target_not_allowed', 'Use the exact registered website address for this system and environment. It can be omitted only when there is one address.')
  }
  if (worker && environment.production && !environment.resources?.some(item =>
    item.type === 'website-account' && item.system === system && item.origin === origin && item.allowWorker)) {
    throw new RemoteManagementError(400, 'resource_not_allowed', 'The Worker needs permission to use this production site.')
  }
  if (!environment.production && registeredInProduction(view, origin)) {
    throw new RemoteManagementError(400, 'website_target_not_allowed', 'This website origin is also registered in a production environment.')
  }
  return { type: 'website-account' as const, origin, system, username }
}

/** Owns an encrypted host store, UI trust challenges, and the common bounded diagnostic connection lifecycle. */
export class ManagedRemoteOps {
  readonly store: ManagedStore
  readonly projects: ProjectRefresh
  readonly inspections = new Inspections(this)
  private readonly runner = new RemoteOps({ inventoryFile: '', maxConcurrent: 2, ...LIMITS })
  private readonly challenges = new Map<string, Challenge>()
  private readonly opening = new Set<WebsiteOpening>()
  private readonly logins = new Set<WebsiteLease>()
  private readonly closingLogins = new Set<Promise<void>>()
  private readonly stopped = new AbortController()
  constructor(directory: string,
    private readonly ssh: ManagedSshTransport = { probe: probeHostKey, run: runManagedSsh },
    private readonly browserExecutable = '', llm: () => SummaryRuntime | undefined = () => undefined,
    private readonly log?: RemoteLog) {
    this.store = new ManagedStore(directory)
    this.projects = new ProjectRefresh(this.store, llm)
  }
  private signal(signal: AbortSignal): AbortSignal { return AbortSignal.any([signal, this.stopped.signal]) }
  private async bounded<T>(kind: RemoteKind, signal: AbortSignal, run: (call: RemoteCall) => Promise<T>) {
    const call = new RemoteCall(this.signal(signal), LIMITS.timeoutMs, kind, this.log)
    try {
      const result = await run(call)
      call.finish('ok')
      return result
    } catch (error) {
      call.finish('failed')
      if (call.signal.aborted && (error === call.signal.reason ||
        (error instanceof RemoteManagementError && (error.code === 'remote/cancelled' || error.code === 'remote/timeout')))) {
        const stopped = interruption(call.signal)
        const status = kind === 'sql' ? ' No COMMIT was sent.' : kind === 'ssh' ? ' No SSH command was sent.' : ''
        throw new RemoteManagementError(400, stopped.code, stopped.message + status)
      }
      throw error
    }
  }
  private async target(environment: string, host: string, revision: number): Promise<ManagedHost> {
    const view = await this.store.view()
    if (view.revision !== revision) throw new RemoteManagementError(409, 'remote/conflict', 'Remote configuration changed; reload before continuing')
    const target = view.environments.find(item => item.id === environment)?.hosts.find(item => item.id === host)
    if (!target) throw new RemoteManagementError(404, 'remote/not-found', 'Remote host not found')
    return target
  }
  async probe(environment: string, host: string, input: unknown, signal: AbortSignal): Promise<HostKeyProbe> {
    const { revision } = ProbeSchema.parse(input), linked = this.signal(signal)
    for (const [token, value] of this.challenges) if (value.expires <= Date.now()) this.challenges.delete(token)
    if (this.challenges.size >= 100) throw new RemoteManagementError(400, 'remote/busy', 'Too many pending fingerprint checks; wait and retry')
    const { target, fingerprint } = await this.bounded('probe', linked, async call => {
      call.phase = 'queue'
      const result = await this.runner.withSlot(call.signal, async active => {
        const target = await call.wait('credentials', () => this.target(environment, host, revision))
        const fingerprint = await this.ssh.probe({ host: target.host, port: target.port }, active, LIMITS, call)
        return { target, fingerprint }
      })
      await call.wait('authorize', () => this.target(environment, host, revision))
      return result
    })
    const token = randomUUID(), expires = Date.now() + 5 * 60 * 1000
    this.challenges.set(token, { environment, host, address: target.host, port: target.port, revision, fingerprint, expires })
    return { fingerprint, token, expiresAt: new Date(expires).toISOString() }
  }
  async trust(environment: string, host: string, input: unknown): Promise<ManagedView> {
    const { revision, token } = TrustSchema.parse(input)
    const challenge = this.challenges.get(token)
    if (!challenge || challenge.expires <= Date.now() || challenge.environment !== environment || challenge.host !== host || challenge.revision !== revision) {
      throw new RemoteManagementError(400, 'remote/challenge', 'Fingerprint confirmation expired or does not match this host; obtain it again')
    }
    const target = await this.target(environment, host, revision)
    if (target.host !== challenge.address || target.port !== challenge.port) throw new RemoteManagementError(409, 'remote/conflict', 'Remote endpoint changed; obtain its fingerprint again')
    this.challenges.delete(token)
    return this.store.trustHost(environment, host, revision, challenge.fingerprint)
  }
  async test(environment: string, host: string, input: unknown, signal: AbortSignal): Promise<ConnectionTest> {
    const { revision } = ProbeSchema.parse(input), linked = this.signal(signal)
    const result = await this.bounded('ssh', linked, async call => {
      const target = await call.wait('prepare', () => this.target(environment, host, revision))
      if (!target.hostKeyFingerprint) throw new RemoteManagementError(400, 'remote/untrusted', 'Verify and trust the SSH host fingerprint before authenticating')
      call.phase = 'queue'
      return this.runner.withSlot(call.signal, async active => {
        const { host: target, revision: _, ...secret } = await call.wait('credentials', () => this.store.credentials(environment, host, revision))
        if (!target.hostKeyFingerprint) throw new RemoteManagementError(400, 'remote/untrusted', 'SSH host fingerprint is not trusted')
        return this.ssh.run({ host: target.host, port: target.port, username: target.username,
          ...secret, fingerprint: target.hostKeyFingerprint }, undefined, active, LIMITS, undefined, call)
      })
    })
    return { ok: result.ok, message: result.ok ? 'SSH authentication succeeded; no remote command was executed'
      : result.error ?? 'SSH connection test failed', durationMs: result.durationMs }
  }
  async inventory({ nonProductionSshCommands = false, productionSshQueries = false, productionSshWrites = false }:
    { nonProductionSshCommands?: boolean; productionSshQueries?: boolean; productionSshWrites?: boolean } = {}) {
    const view = await this.store.view()
    return { configured: true, source: 'managed', readOnly: true, environments: view.environments.map(environment => ({
      id: environment.id, label: environment.name, aliases: environment.aliases, production: environment.production,
      ...(environment.shared && { shared: true }),
      servers: environment.hosts.map(host => ({ id: host.id, label: host.name, trusted: !!host.hostKeyFingerprint,
        canExec: nonProductionSshCommands && !!host.hostKeyFingerprint && allowsCommand(view, environment, host),
        canQuery: productionSshQueries && !!host.hostKeyFingerprint && environment.production,
        canPlanWrite: productionSshWrites && !!host.hostKeyFingerprint && environment.production })),
    })) }
  }
  async sshTarget(request: { environment: string; host: string }, production: boolean) {
    const view = await this.store.view()
    const environment = selectEnvironment(view, request.environment)
    const target = environment.hosts.find(host => host.id === request.host)
    if (!target) throw new RemoteManagementError(404, 'resource_not_found', 'Select a saved SSH host in the specified environment.')
    if (production ? !environment.production : !allowsCommand(view, environment, target)) {
      throw new RemoteManagementError(400, 'resource_not_allowed', 'This SSH operation is not enabled for the host. Check remote_ops_inventory.')
    }
    return { environmentId: environment.id, environment: environment.name, host: target.name, hostId: target.id,
      revision: view.revision, fingerprint: requireTrustedFingerprint(target) }
  }

  async exec(input: unknown, signal: AbortSignal, mode: 'exec' | 'query' | { environmentId: string; revision: number; authorize: () => Promise<() => void> },
    liveWorker?: () => boolean) {
    const request = ResourceExecSchema.parse(input)
    return this.bounded('ssh', signal, async call => {
      const confirm = typeof mode === 'object' ? await call.wait('authorize', mode.authorize) : undefined
      const requireAccess = () => {
        if (liveWorker && !liveWorker()) throw new RemoteManagementError(400, 'resource_not_allowed', 'SSH commands require an open Worker ticket.')
        confirm?.()
      }
      requireAccess()
      const readOnly = mode === 'query'
      const command = readOnly ? productionQuery(request.command) : request.command
      const route = await call.wait('prepare', () => this.sshTarget(request, mode !== 'exec'))
      if (typeof mode === 'object' && (route.revision !== mode.revision || route.environmentId !== mode.environmentId)) {
        throw new RemoteManagementError(409, 'remote/conflict', 'SSH target changed; prepare a new plan.')
      }
      call.phase = 'queue'
      return this.runner.withSlot(call.signal, async active => {
        const { host, revision: _, ...secret } = await call.wait('credentials',
          () => this.store.credentials(route.environmentId, route.hostId, route.revision))
        requireAccess()
        const result = await this.ssh.run({ host: host.host, port: host.port, username: host.username, ...secret, fingerprint: route.fingerprint },
          command, active, LIMITS, async () => {
            // Authentication can outlive a confirmation, an open ticket, or a production cutover.
            if ((await this.store.view()).revision !== route.revision) {
              throw new RemoteManagementError(409, 'remote/conflict', 'Environment resources changed; the SSH command was not sent.')
            }
            requireAccess()
          }, call)
        return { environment: route.environmentId, host: host.id, readOnly, ...result }
      })
    })
  }
  /** Search a bounded connected component. Never use credential resources or enable scans on imported records. */
  async trace(input: unknown, parent: AbortSignal): Promise<ProjectTrace> {
    const { environment, resource, query } = TraceSchema.parse(input), view = await this.store.view()
    const root = selectEnvironment(view, environment)
    const entries = view.environments.flatMap(env => (env.catalog ?? []).map(item => ({ env, item })))
    if (!entries.some(({ env, item }) => (env.shared || env.id === root.id) && item.type === 'project' && item.id === resource)) {
      throw new RemoteManagementError(404, 'project_not_found', 'Select a project in this environment.')
    }
    const links = entries.flatMap(({ item }) => item.type === 'project-relationship' ? [item] : [])
    const selected = new Set([resource])
    let truncated = false
    for (const id of selected) for (const { source, target } of links) {
      const neighbor = source === id ? target : target === id ? source : undefined
      if (!neighbor || selected.has(neighbor)) continue
      if (selected.size === 6) { truncated = true; continue }
      selected.add(neighbor)
    }
    const signal = AbortSignal.any([this.signal(parent), AbortSignal.timeout(20_000)])
    const projects: ProjectTrace['projects'] = []
    for (const id of selected) {
      signal.throwIfAborted()
      const { item, env } = entries.find(entry => entry.item.id === id)!
      if (item.type !== 'project') continue
      const info = { name: item.name, id, environment: env.name }
      if (!item.scanEnabled) { projects.push({ ...info, files: [] }); continue }
      try {
        const result = await matchingFiles(item.localPath, query, signal)
        const summary = item.commit === result.commit ? await this.store.projectSummary(env.id, id) : null
        projects.push({ ...info, ...result, overview: summary?.commit === result.commit ? summary.overview.slice(0, 900) : undefined })
      } catch {
        signal.throwIfAborted()
        projects.push({ ...info, files: [] })
      }
    }
    const related = links.filter(link => selected.has(link.source) && selected.has(link.target))
    return { projects, truncated: truncated || related.length > 24,
      links: related.slice(0, 24).map(({ source, target, description }) => ({ source, target, description: description.slice(0, 200) })) }
  }
  async findResources(input: unknown) {
    const request = ResourceSearchSchema.parse(input), view = await this.store.view()
    const environment = selectEnvironment(view, request.environment)
    const keyword = request.keyword?.normalize('NFKC').toLowerCase()
    const shared = view.environments.find(env => env.shared)
    const catalog = (shared && shared !== environment ? [environment, shared] : [environment]).flatMap(env =>
      (env.catalog ?? []).map(item => {
        const fields = { id: item.id, name: item.name, type: item.type, notes: item.notes, environment: env.name }
        switch (item.type) {
          case 'project': return { ...fields, localPath: item.localPath, repository: item.repository, commit: item.commit }
          case 'person': return { ...fields, position: item.position, responsibility: item.responsibility }
          case 'team': return { ...fields, members: item.members.slice(0, 20), membersTruncated: item.members.length > 20 }
          case 'project-relationship': return { ...fields, source: item.source, target: item.target, description: item.description }
        }
      }))
    const resources = [
      ...environment.hosts.map(host => ({ id: host.id, name: host.name, type: 'linux-host' as const, notes: host.notes ?? '',
        trusted: !!host.hostKeyFingerprint })),
      ...(environment.resources ?? []).map(resource => resource.type === 'postgresql'
        ? { id: resource.id, name: resource.name, type: resource.type, notes: resource.notes, allowWorker: resource.allowWorker,
            host: resource.host, port: resource.port, database: resource.database,
            ...(resource.additionalDatabases && { additionalDatabases: resource.additionalDatabases }) }
        : { id: resource.id, name: resource.name, type: resource.type, notes: resource.notes, allowWorker: resource.allowWorker,
            origin: resource.origin, system: resource.system }),
      ...catalog,
    ].filter(resource => (!request.resource || resource.id === request.resource) && (!request.type || resource.type === request.type)
      && (!keyword || `${resource.name}\n${resource.notes}`.normalize('NFKC').toLowerCase().includes(keyword)
        || (resource.type === 'postgresql' && (normalizeName(resource.database).includes(keyword)
          || resource.additionalDatabases?.some(name => normalizeName(name).includes(keyword))))))
    let projectSummary
    if (request.summary) {
      const resource = request.resource
      if (!resource || !resources.some(item => item.type === 'project' && item.id === resource)) {
        throw new RemoteManagementError(400, 'project_summary_requires_project',
          'A repository summary requires a visible catalog project UUID. Look it up with type "project", not a Linux host or Compose project ID.')
      }
      const owner = environment.catalog?.some(item => item.id === resource) ? environment : shared!
      const summary = await this.store.projectSummary(owner.id, resource)
      if (summary) {
        const text = summary[request.summary]
        projectSummary = { commit: summary.commit, markdown: text.slice(0, 12_000), truncated: text.length > 12_000 }
      }
    }
    return { environment: environment.name, production: environment.production, resources: resources.slice(0, 30),
      truncated: resources.length > 30, ...(projectSummary && { projectSummary }) }
  }
  async check(input: unknown, signal: AbortSignal, worker: boolean, expectedRevision?: number): Promise<ConnectionTest> {
    const request = ResourceActionSchema.parse(input), view = await this.store.view()
    if (expectedRevision !== undefined && view.revision !== expectedRevision) {
      throw new RemoteManagementError(409, 'remote/conflict', 'Remote configuration changed; reload before continuing')
    }
    const environment = selectEnvironment(view, request.environment)
    const target = environment.resources?.find(resource => resource.id === request.resource)
    if (!target) throw new RemoteManagementError(404, 'resource_not_found', 'Environment resource was not found.')
    if ((target.type === 'postgresql') !== (request.action === 'database')
      || (target.type !== 'postgresql' && request.database !== undefined)) {
      throw new RemoteManagementError(400, 'resource_type_mismatch', 'This operation does not match the resource type.')
    }
    let database: string | undefined
    if (target.type === 'postgresql') {
      database = selectDatabase(target, request.database)
      if (!environment.production && registeredProductionDatabase(view, target, database)) {
        throw new RemoteManagementError(400, 'resource_not_allowed', 'Connection checks cannot target a registered production database.')
      }
    }
    return this.runner.withSlot(this.signal(signal), async active => {
      const { resource, password } = await this.store.resourceCredentials(environment.id, target.id, view.revision, worker, target.type)
      active.throwIfAborted()
      return checkResource(resource.type === 'postgresql' && database !== undefined && database !== resource.database
        ? { ...resource, database } : resource, password, request.action, this.browserExecutable, active)
    })
  }
  private async databaseRoute(request: DatabaseSqlRequest | DatabaseSqlPlan, productionSql: boolean, liveWorker?: () => boolean) {
    assertDatabaseStatement(request.mode === 'plan' ? { ...request, mode: 'write' } : request)
    const view = await this.store.view()
    const environment = selectEnvironment(view, request.environment)
    const database = environment.resources?.find(resource => resource.id === request.resource)
    const host = environment.hosts.find(item => item.id === request.host)
    if (!host || database?.type !== 'postgresql') {
      throw new RemoteManagementError(404, 'resource_not_found', 'Choose a saved SSH host and PostgreSQL resource from the same environment.')
    }
    const databaseName = selectDatabase(database, request.database)
    if ((!environment.production && registeredProductionDatabase(view, database, databaseName))
      || (environment.production && request.mode !== 'read' && !productionSql) || (request.mode === 'plan' && !environment.production)) {
      throw new RemoteManagementError(400, 'resource_not_allowed', 'SQL execution or planning is not enabled for this database or route.')
    }
    const requireWorker = () => {
      if (liveWorker && (!liveWorker() || !database.allowWorker)) {
        throw new RemoteManagementError(400, 'resource_not_allowed', 'The Worker needs an open ticket and permission to use this database.')
      }
    }
    return { environment, database, databaseName, host, revision: view.revision, requireWorker }
  }

  async productionSqlPlan(request: DatabaseSqlPlan, liveWorker?: () => boolean) {
    const { environment, database, databaseName, host, revision, requireWorker } = await this.databaseRoute(request, true, liveWorker)
    requireWorker()
    requireTrustedFingerprint(host)
    return { environmentId: environment.id, environment: environment.name, database: databaseName,
      resource: database.id, host: host.name, revision }
  }

  async databaseSql(input: unknown, signal: AbortSignal, authorizeWrite: (target: DatabaseWriteTarget) => boolean | Promise<boolean>,
    productionSql: boolean, liveWorker?: () => boolean, expectedRevision?: number) {
    const request = DatabaseSqlSchema.parse(input)
    return this.bounded('sql', signal, call => this.runDatabase(request, call, authorizeWrite, productionSql, liveWorker, expectedRevision))
  }

  private async runDatabase(request: DatabaseSqlRequest, call: RemoteCall, authorizeWrite: (target: DatabaseWriteTarget) => boolean | Promise<boolean>,
    productionSql: boolean, liveWorker?: () => boolean, expectedRevision?: number) {
    const { environment, database, databaseName, host, revision, requireWorker } = await call.wait('prepare',
      () => this.databaseRoute(request, productionSql, liveWorker))
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new RemoteManagementError(409, 'remote/conflict', 'Database target changed.')
    const requireAccess = async () => {
      requireWorker()
      if (request.mode !== 'read' && !await authorizeWrite({ environment, database, request, revision })) {
        throw new RemoteManagementError(400, 'database_write_not_authorized', environment.production
          ? 'Confirm the production SQL plan and action with a fresh six-digit Authenticator code in this conversation.'
          : 'A production SQL plan ID cannot be used with a non-production database.')
      }
    }
    await call.wait('authorize', requireAccess)
    const fingerprint = requireTrustedFingerprint(host)
    call.phase = 'queue'
    return this.runner.withSlot(call.signal, async active => {
      const { host: verified, revision: _, ...sshSecret } = await call.wait('credentials',
        () => this.store.credentials(environment.id, host.id, revision))
      const { password } = await call.wait('credentials',
        () => this.store.resourceCredentials(environment.id, database.id, revision, liveWorker !== undefined, 'postgresql'))
      const beforeOperation = async () => {
        if ((await this.store.view()).revision !== revision) throw new RemoteManagementError(409, 'remote/conflict', 'Configuration changed; SQL was not committed.')
        await requireAccess()
      }
      const connection = database.database === databaseName ? database : { ...database, database: databaseName }
      return withManagedSshForward({ host: verified.host, port: verified.port, username: verified.username,
        ...sshSecret, fingerprint }, connection, active, LIMITS, async channel => {
        await call.wait('authorize', beforeOperation)
        return executeTunneledSql(channel, connection, password, request, active, beforeOperation, call)
      }, call)
    })
  }

  async login(input: unknown, owner: object, signal: AbortSignal, worker: boolean) {
    const request = ResourceLoginSchema.parse(input), view = await this.store.view()
    const environment = selectEnvironment(view, request.environment)
    const temporary = 'temporary' in request
    const target = temporary ? temporaryWebsite(view, environment, request.temporary, worker) : undefined
    const resourceId = temporary ? randomUUID() : request.resource
    const key = `${environment.id}:${resourceId}:${request.mode}`
    // Temporary handles rotate on replacement; the slot is stable for the same account and resolved site.
    const slot = target ? JSON.stringify([environment.id, target.system, target.origin, target.username]) : key
    const previous = [...this.logins].find(login => login.owner === owner && login.slot === slot)
    if (this.logins.size - Number(!!previous) + this.opening.size >= MAX_WEBSITE_SESSIONS
      || [...this.opening].some(login => login.owner === owner && login.slot === slot)) {
      throw new RemoteManagementError(400, 'resource_busy', 'A website login is already opening or the session limit has been reached.')
    }
    const opening = { owner, key, slot, stop: new AbortController() }
    this.opening.add(opening)
    const linked = AbortSignal.any([this.signal(signal), opening.stop.signal])
    try {
      if (previous) await this.closeLogin(previous)
      return await this.runner.withSlot(linked, async active => {
        if (temporary && (await this.store.view()).revision !== view.revision) {
          throw new RemoteManagementError(409, 'remote/conflict', 'Remote configuration changed; sign in again.')
        }
        const { resource, password } = temporary && target
          ? { resource: target, password: request.temporary.password }
          : await this.store.resourceCredentials(environment.id, resourceId, view.revision, worker, 'website-account')
        if (resource.type !== 'website-account') throw new RemoteManagementError(404, 'resource_not_found', 'Website account was not found.')
        active.throwIfAborted()
        let connection: WebsiteConnection | undefined
        try {
          connection = await openWebsite(resource, password, request.mode, this.browserExecutable,
            AbortSignal.any([active, AbortSignal.timeout(25_000)]))
        } catch { /* Authentication failures can include secrets. */ }
        if (!connection) { active.throwIfAborted(); return { ok: false, message: 'Website login could not be verified.' } }
        if (active.aborted) { await connection.close(); active.throwIfAborted() }
        const expiresAt = Date.now() + WEBSITE_TTL_MS
        const lease: WebsiteLease = { ...opening, connection, origin: resource.origin, system: resource.system, temporary,
          revision: view.revision, expiresAt, busy: false,
          timer: setTimeout(() => { void this.closeLogin(lease) }, WEBSITE_TTL_MS) }
        lease.timer.unref()
        this.logins.add(lease)
        return { ok: true, resource: resourceId, origin: resource.origin, system: resource.system, expiresAt: new Date(expiresAt).toISOString() }
      })
    } finally { this.opening.delete(opening) }
  }

  async readSession(input: unknown, owner: object, signal: AbortSignal, worker: boolean): Promise<WebsiteReadResult> {
    const request = ResourceSessionReadSchema.parse(input)
    const { login } = await this.websiteSession(request, owner, worker)
    if (!isWebsiteReadPath(login.system, request.mode, request.path)) {
      throw new RemoteManagementError(400, 'path_not_allowed', 'This path is not allowed for the selected system and read mode.')
    }
    return this.useWebsiteSession(login, request.path, signal, active => login.connection.read(request.path, active))
  }

  private async websiteWriteTarget(input: unknown, owner: object, production: boolean, liveWorker?: () => boolean) {
    const request = ResourceSessionWriteSchema.parse(input)
    const requireWorker = () => {
      if (liveWorker && !liveWorker()) {
        throw new RemoteManagementError(400, 'resource_not_allowed', 'Website writes require a Superagent Worker with an open ticket.')
      }
    }
    requireWorker()
    const { login, environment, resource } = await this.websiteSession({ ...request, mode: 'api' }, owner, liveWorker !== undefined, 'write')
    if (production !== environment.production) {
      throw new RemoteManagementError(400, 'website_write_not_authorized', environment.production
        ? 'Use mode plan, then confirm the production website change with an Authenticator code in this conversation.'
        : 'Omit mode and planId for non-production websites.')
    }
    const write = login.connection.write
    if (!write || !isWebsiteApiPath(login.system, request.path)) {
      throw new RemoteManagementError(400, 'path_not_allowed', 'This path is not allowed for API writes on the selected system.')
    }
    if (request.body !== undefined) {
      if (Buffer.byteLength(request.body) > 65_536) {
        throw new RemoteManagementError(400, 'invalid_body', 'The JSON body must be at most 65536 bytes.')
      }
      try { JSON.parse(request.body) }
      catch { throw new RemoteManagementError(400, 'invalid_body', 'The body must be valid JSON.') }
    }
    requireWorker()
    return { login, environment, resource, write, request }
  }

  async productionWebsitePlan(input: unknown, owner: object, liveWorker?: () => boolean) {
    const { login, environment, resource } = await this.websiteWriteTarget(input, owner, true, liveWorker)
    return { environment: environment.name, account: resource?.name, origin: login.origin, system: login.system,
      revision: login.revision, expires: login.expiresAt, lease: login.stop.signal }
  }

  async writeSession(input: unknown, owner: object, signal: AbortSignal, liveWorker?: () => boolean,
    approval?: { lease: AbortSignal; confirm: () => void }): Promise<WebsiteWriteResult> {
    const { login, request, write } = await this.websiteWriteTarget(input, owner, !!approval, liveWorker)
    if (approval) {
      if (approval.lease !== login.stop.signal) {
        throw new RemoteManagementError(400, 'website_write_not_authorized', 'Website login changed. Prepare and confirm a new plan.')
      }
      approval.confirm()
    }
    return this.useWebsiteSession(login, request.path, signal, active => write(request, active))
  }

  private async websiteSession(request: { environment: string; resource: string; mode: WebsiteMode }, owner: object,
    worker: boolean, access: 'read' | 'write' = 'read') {
    const view = await this.store.view()
    const environment = selectEnvironment(view, request.environment)
    const login = [...this.logins].find(candidate => candidate.owner === owner
      && candidate.key === `${environment.id}:${request.resource}:${request.mode}`)
    if (!login) throw new RemoteManagementError(400, 'login_required', 'Sign in from this conversation before using the resource.')
    const resource = login.temporary ? undefined : environment.resources?.find(item => item.id === request.resource)
    if (login.expiresAt <= Date.now() || login.revision !== view.revision
      || (!login.temporary && (resource?.type !== 'website-account' || (worker && !resource.allowWorker)))) {
      await this.closeLogin(login)
      throw new RemoteManagementError(400, 'login_expired', 'Sign in again; the resource configuration or login has changed.')
    }
    // Temporary logins already check the origin at sign-in and expire on any vault revision change.
    if (access === 'write' && !environment.production && resource?.type === 'website-account' && registeredInProduction(view, resource.origin)) {
      throw new RemoteManagementError(400, 'website_target_not_allowed', 'This website origin is also registered in a production environment.')
    }
    return { login, environment, resource }
  }

  private async useWebsiteSession<T extends { ok: boolean; path: string }>(login: WebsiteLease, path: string, signal: AbortSignal,
    run: (active: AbortSignal) => Promise<T>): Promise<T | { ok: false; path: string }> {
    if (login.busy) throw new RemoteManagementError(400, 'resource_busy', 'This website session is already serving a request.')
    login.busy = true
    const linked = AbortSignal.any([this.signal(signal), login.stop.signal, AbortSignal.timeout(12_000)])
    try {
      linked.throwIfAborted()
      const result = await run(linked).catch(() => ({ ok: false as const, path }))
      if (linked.aborted || !result.ok) await this.closeLogin(login)
      return linked.aborted ? { ok: false, path } : result
    } finally { login.busy = false }
  }

  async releaseOwner(owner: object): Promise<void> {
    for (const opening of this.opening) if (opening.owner === owner) opening.stop.abort()
    await Promise.all([...this.logins].filter(login => login.owner === owner).map(login => this.closeLogin(login)))
  }

  private async closeLogin(login: WebsiteLease): Promise<void> {
    if (!this.logins.delete(login)) return
    clearTimeout(login.timer); login.stop.abort()
    const work = login.connection.close().catch(() => undefined)
    this.closingLogins.add(work)
    try { await work } finally { this.closingLogins.delete(work) }
  }

  async inspect(input: unknown, signal: AbortSignal, expectedRevision?: number): Promise<unknown> {
    const request = InspectSchema.parse(input)
    return this.bounded('inspect', signal, call => this.inspectHosts(request, call, expectedRevision))
  }

  private async inspectHosts(request: InspectRequest, batch: RemoteCall, expectedRevision?: number) {
    const view = await batch.wait('prepare', () => this.store.view())
    if (expectedRevision !== undefined && expectedRevision !== view.revision) throw new RemoteManagementError(409, 'remote/conflict', 'Inspection target changed.')
    const environment = selectEnvironment(view, request.environment)
    if (!environment.hosts.length) throw new RemoteManagementError(400, 'remote/empty', 'This environment has no hosts')
    const inventory: Inventory = InventorySchema.parse({ version: 1, environments: [{ id: environment.id, label: environment.name,
      aliases: environment.aliases, production: environment.production, servers: environment.hosts.map(host => ({ id: host.id,
        label: host.name, host: host.host, port: host.port, user: host.username })) }] })
    const targets = planInspection(inventory, request)
    // Check every selected trust state and command before starting any connection.
    for (const target of targets) {
      const host = environment.hosts.find(item => item.id === target.server.id)!
      if (!host.hostKeyFingerprint) throw new RemoteManagementError(400, 'remote/untrusted', 'Every selected host needs a verified SSH fingerprint')
      diagnosticCommand(target, request)
    }
    // The batch deadline is already running before the runner waits for a slot. Each
    // host inherits it, so an earlier slow server cannot grant later hosts extra time.
    return batch.wait('queue', () => this.runner.inspectInventory(request, inventory, batch.signal, async (target, planned, active, limits) => {
      batch.phase = 'command'
      try {
        return await this.bounded('ssh', active, async call => {
          const { host, revision: _, ...secret } = await call.wait('credentials',
            () => this.store.credentials(target.environment.id, target.server.id, view.revision))
          const fingerprint = host.hostKeyFingerprint
          if (!fingerprint) throw new RemoteManagementError(400, 'remote/untrusted', 'SSH host fingerprint is not trusted')
          return this.ssh.run({ host: host.host, port: host.port, username: host.username,
            ...secret, fingerprint }, diagnosticCommand(target, planned), active, limits, undefined, call)
        })
      } finally { if (!batch.signal.aborted) batch.phase = 'queue' }
    }))
  }
  async stop(): Promise<void> {
    this.stopped.abort(); this.challenges.clear()
    const closing = [...this.logins].map(login => this.closeLogin(login))
    await Promise.allSettled([this.projects.stop(), this.inspections.stop()])
    await Promise.all([this.runner.stop(), this.store.close(), ...closing, ...this.closingLogins])
  }
}
