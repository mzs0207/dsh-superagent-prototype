/** Desktop DSH conversation list, unread results, and read-only Feishu task context. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { HttpHost } from './http.ts'
import { sourceTrigger, ticketOfSession } from '../executor/dsh.ts'
import { latestReport, ticketStage, type Assignment } from '../core/index.ts'
import { KV } from '../kv.ts'
import { CONVERSATION_FILTERS } from './api.ts'

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/)
const listQuery = z.object({ offset: z.coerce.number().int().nonnegative().default(0),
  filter: z.enum(CONVERSATION_FILTERS).default('all') }).strict()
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

export class Conversations {
  constructor(private readonly ctx: Context, private readonly host: Pick<HttpHost, 'store' | 'masterId'>) {}
  trackResults(): () => void {
    return this.ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end' || session.header.origin === 'subagent') return
      const reason = event.data.reason
      const outcome = reason.kind === 'completed' ? 'completed' : reason.kind === 'error' || reason.kind === 'max-tokens' ? 'failed'
        : reason.kind === 'blocked' ? 'blocked' : undefined
      if (outcome) this.host.store.set(KV.sessions.result(session.id), { seq: event.seq, at: event.time, outcome, unread: true })
    })
  }
  async list(query: Record<string, string>): Promise<ConversationList> {
    const { offset, filter } = listQuery.parse(query)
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
    visible.sort((left, right) => right.updatedAt - left.updatedAt)
    return { items: visible.slice(offset, offset + 20), total: visible.length,
      next_offset: offset + 20 < visible.length ? offset + 20 : null }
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
