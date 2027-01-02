/** Desktop DSH conversation list, unread results, and read-only Feishu task context. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { HttpHost } from './http.ts'
import { sourceTrigger, ticketOfSession } from '../executor/dsh.ts'
import { latestReport, ticketStage, type Assignment } from '../core/index.ts'
import { KV } from '../kv.ts'
import { CONVERSATION_FILTERS } from './api.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { runningJobs } from '../executor/background.ts'
import { TurnActivity, type Activity } from './activity.ts'

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/)
const listQuery = z.object({ offset: z.coerce.number().int().nonnegative().default(0),
  filter: z.enum(CONVERSATION_FILTERS).default('all'), order: z.enum(['recent', 'duration', 'tokens', 'repeats']).default('recent') }).strict()
const readBody = z.object({ seq: z.number().int().nonnegative(), at: z.number().int().nonnegative() }).strict()

export interface ConversationResult {
  seq: number
  at: number
  outcome: 'completed' | 'failed' | 'blocked'
  unread: boolean
}

export interface ConversationRow {
  id: string
  kind: 'conversation' | 'orchestrator' | 'worker'
  title: string
  needsAttention: boolean
  running: boolean
  updatedAt: number
  result?: ConversationResult | undefined
  activity?: Activity
}

export interface ConversationList {
  items: ConversationRow[]
  total: number
  next_offset: number | null
}

/** Human-facing context already recorded for a Feishu ticket. */
export interface FeishuSessionTask {
  request: string
  report?: Assignment['report']
  question?: string
}

/** Project live events without waking idle sessions or exposing raw journal content. */
export class Conversations {
  private readonly active = new Map<string, TurnActivity>()
  private readonly stale = new Set<string>()
  private readonly resuming = new Map<string, () => void>()
  constructor(private readonly ctx: Context, private readonly host: Pick<HttpHost, 'store' | 'masterId'>) {}
  trackResults(): () => void {
    const calls = this.ctx.on('dsh-superagent/advisor-call', (id, turn) => {
      const current = this.active.get(id)
      if (current?.turn === turn) current.consultations++
    })
    const release = (id: string) => {
      this.resuming.get(id)?.()
      this.resuming.delete(id)
    }
    const dispose = this.ctx.on('agent/disposed', ({ agent }) => { this.active.delete(agent.id); release(agent.id) })
    const events = this.ctx.on('session/event', (session, event) => {
      if (session.header.origin === 'subagent') return
      const id = session.id
      if (event.type === 'turn/end') release(id)
      if (event.type === 'turn/start') this.active.set(id, new TurnActivity(event.data.turn, event.time))
      const current = this.active.get(id)
      if (current) {
        current.observe(event)
        const end = event.type === 'turn/end' && current.turn === event.data.turn ? event.data.reason.kind : undefined
        if (end || event.type === 'turn/start' || current.checkpoint) {
          if (end) this.active.delete(id)
          const snapshot = current.view(this.ctx.agents.get(id), event.time, end)
          // A failed projection must not mask the unread result or offer an older checkpoint.
          try {
            this.host.store.set(KV.sessions.activity(id), snapshot)
            this.stale.delete(id)
          } catch {
            if (!this.stale.has(id)) this.ctx.logger.warn('Conversation progress could not be saved. Hiding the stale checkpoint.')
            this.stale.add(id)
          }
        }
      }
      if (event.type !== 'turn/end') return
      const reason = event.data.reason
      const outcome = reason.kind === 'completed' ? 'completed' : reason.kind === 'error' || reason.kind === 'max-tokens' ? 'failed'
        : reason.kind === 'blocked' ? 'blocked' : undefined
      if (outcome) this.host.store.set(KV.sessions.result(session.id), { seq: event.seq, at: event.time, outcome, unread: true })
    })
    return () => {
      calls(); dispose(); events(); this.active.clear()
      for (const id of this.resuming.keys()) release(id)
    }
  }
  activity(id: string): Activity | null {
    const run = this.active.get(identity.parse(id))
    if (!run && this.stale.has(id)) return null
    const agent = this.ctx.agents.get(id as SessionId)
    const last = run ? run.view(agent, Date.now()) : this.host.store.get(KV.sessions.activity(id))
    if (!last) return null
    if (!run && last.running) {
      last.running = false; last.phase = 'interrupted'; last.queued = 0; delete last.diagnosis
    }
    if (agent) {
      const n = runningJobs(this.ctx, id).length
      if (n) last.background = n
    }
    if (!last.running && !last.background && (last.phase === 'interrupted' || last.phase === 'failed') &&
        id !== this.host.masterId && !ticketOfSession(id) && !this.resuming.has(id)) last.recoverable = true
    return last
  }

  /** An action refers to one interrupted ordinary turn, never arbitrary text or a new session. */
  async checkpoint(id: string, body: unknown) {
    const { turn, start, action } = z.object({ turn: z.int().nonnegative(), start: z.int().nonnegative(),
      action: z.enum(['continue', 'dismiss']) }).strict().parse(body)
    const valid = () => {
      const entry = this.activity(id)
      return entry?.recoverable && entry.turn === turn && entry.start === start ? entry : undefined
    }
    if (!valid()) return { accepted: false }
    if (action === 'dismiss') {
      this.host.store.delete(KV.sessions.activity(id))
      return { accepted: true }
    }
    const result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result) return { accepted: false }
    const { agent } = result, checkpoint = valid()
    if (!checkpoint || agent.status !== 'idle' || agent.session.header.parentSession || agent.session.header.origin === 'subagent'
      || agent.session.header.agentPreset?.startsWith('dsh-superagent-') || agent.inbox.nextStep.length || agent.inbox.nextTurn.length) return { accepted: false }
    const events = agent.session.snapshotEvents()
    const boundary = events.findLast(event => event.type === 'turn/start')
    const end = events.findLast(event => event.type === 'turn/end')
    if (boundary?.time !== start || boundary.data.turn !== turn || end?.data.turn !== turn ||
      !['aborted', 'error', 'max-tokens', 'interrupted'].includes(end.data.reason.kind)) return { accepted: false }
    // No inherited approval, opaque shell, subagent, deployment or outbound write on a recovery turn.
    const readOnly = checkpoint.verifyWrite || checkpoint.writes > 0
    const reads = new Map<string, string>()
    const guard = agent.ctx.tools.guard(({ name, arguments: args, callId }) => {
      if (!readOnly && args && typeof args === 'object' && 'file_path' in args && typeof args.file_path === 'string') {
        const path = args.file_path
        if (name === 'read') reads.set(callId, path)
        if (name === 'edit' && agent.session.snapshotEvents().some(event => event.type === 'tool/result' &&
          event.data.turn > turn && reads.get(event.data.message.toolCallId) === path && !event.data.message.isError)) return
      }
      if (['read', 'read_image', 'grep', 'glob', 'job_list', 'todo_write', 'remote_ops_inventory', 'remote_ops_resources',
        'remote_ops_inspect', 'remote_ops_checks', 'remote_ops_trace', 'remote_ops_resource_query', 'remote_ops_resource_read'].includes(name)) return
      if (name === 'remote_ops_resource_sql' && args && typeof args === 'object' && 'mode' in args && args.mode === 'read') return
      return 'Checkpoint continuation cannot replay actions. Inspect current evidence and request fresh user instructions.'
    })
    this.resuming.set(id, guard)
    try {
      const text = `续接中断的第 ${turn} 回合。先只读核对工作区和真实执行状态，保留已完成工作，不重放命令或沿用历史授权。` +
        `已记录文件编辑 ${checkpoint.edits} 次、远程回执 ${checkpoint.writes} 次，最近测试信号 ${checkpoint.checks ?? '未确认'}。` +
        (readOnly ? '本轮仅核对并报告，尤其是未决写入；不能确定则说明缺失证据。' : '按原范围继续未完成的分析或已授权的本地编辑；先读取文件。外部操作和命令需新指令。')
      agent.followup(createUserMessage({ content: [{ type: 'text', text }],
        source: { kind: 'dsh-superagent', form: 'notice', summary: '任务续接与状态核对' } }))
    } catch (error) { guard(); this.resuming.delete(id); throw error }
    return { accepted: true }
  }
  async list(query: Record<string, string>): Promise<ConversationList> {
    const { offset, filter, order } = listQuery.parse(query)
    const { items } = await this.ctx.sessionController.list({}, AbortSignal.timeout(10_000))
    const visible: ConversationRow[] = []
    for (const item of items) {
      if (item.origin === 'subagent') continue
      const id = item.sessionId, ticketId = ticketOfSession(id)
      const ticket = ticketId ? this.host.store.tickets.get(ticketId) : undefined
      const values = item.projections?.values
      const questions = values && 'userQuestions' in values ? values.userQuestions : undefined
      const hasQuestion = typeof questions === 'object' && questions !== null && 'active' in questions
        && Array.isArray(questions.active) && questions.active.length > 0
      const needsAttention = hasQuestion || (!!ticket && ticketStage(ticket).stage === 'person')
      if (filter === 'attention' && !needsAttention || filter === 'running' && (needsAttention || !item.running)) continue
      if (filter === 'unread' && (needsAttention || item.running)) continue
      const result = this.host.store.get(KV.sessions.result(id))
      if (filter === 'unread' && !result?.unread) continue
      const kind = id === this.host.masterId ? 'orchestrator' : ticket ? 'worker' : 'conversation'
      const candidate = values?.title
      const title = typeof candidate === 'string' && candidate ? candidate : ticket?.title ?? (kind === 'orchestrator' ? '主调度会话' : '未命名会话')
      visible.push({ id, kind, title, running: item.running, needsAttention, result, updatedAt: Math.max(item.updatedAt, result?.at ?? 0) })
    }
    if (order !== 'recent') for (const row of visible) row.activity = this.activity(row.id) ?? undefined
    visible.sort((left, right) => (order === 'recent' ? 0 : (right.activity?.[order] ?? -1) - (left.activity?.[order] ?? -1))
      || right.updatedAt - left.updatedAt)
    const page = visible.slice(offset, offset + 20)
    if (order === 'recent') for (const row of page) row.activity = this.activity(row.id) ?? undefined
    return { items: page, total: visible.length, next_offset: offset + 20 < visible.length ? offset + 20 : null }
  }
  /** Only a receipt for the exact listed turn can acknowledge a result. */
  read(id: string, body: unknown) {
    const { seq, at } = readBody.parse(body), key = KV.sessions.result(identity.parse(id))
    const result = this.host.store.get(key)
    if (result?.seq !== seq || result.at !== at) return { read: false }
    if (result.unread) this.host.store.set(key, { ...result, unread: false })
    return { read: true }
  }
  /** Shows existing Feishu task context without loading or waking the Worker Session. */
  feishuTask(id: string): FeishuSessionTask | null {
    const ticketId = ticketOfSession(identity.parse(id)), { store } = this.host
    const ticket = ticketId && store.tickets.get(ticketId)
    if (!ticket) return null
    const origin = sourceTrigger(this.host, ticket)
    if (origin?.source !== 'feishu') return null
    return { request: origin.text, report: latestReport(ticket), question: ticket.attention?.question }
  }
}
