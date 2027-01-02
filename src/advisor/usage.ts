import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

interface Usage { tokens: number; missing: number }
export type Rejection = 'arguments' | 'scope' | 'permission' | 'workspace' | 'busy' | 'budget' | 'cancelled' | 'tool'
export interface AdvisorMetrics {
  operations?: {
    confirmedWrites: number; failedWrites: number; unknownWrites: number; partial: boolean
    databaseVerified: number; databaseRejected: number; databaseReadbacks: number
    healthy: number; unhealthy: number
  }
  calls: number
  /** Lightweight routing is not a technical consultation and never uses its budget. */
  intent?: Usage & { calls: number; shared: number; plans: number; failures: number }
  /** Absent on older turns where zero calls did not distinguish rejected requests. */
  rejections?: Partial<Record<Rejection, number>>
  guidance: number
  reviews: number
  handoffs: number
  executor: Usage
  advisor: Usage
  verification: 'unconfirmed' | 'failed' | 'passed'
  afterGuidance: boolean
}
export interface AdvisorObservation {
  sessionId: string; turn: number; start: number; end: number; status: string; metrics: AdvisorMetrics
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'dsh-superagent/advisor-call'(sessionId: string, turn: number): void
    'dsh-superagent/advisor-turn'(observation: AdvisorObservation): void
  }
}

/** DSH input excludes cache reads and writes; reasoning is already part of output. */
export function countUsage(meter: Usage, usage?: TokenUsage) {
  if (!usage) { meter.missing++; return }
  meter.tokens += usage.totalTokens ?? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
}

/** A terminal message and its embedded stream describe one call, not two. */
export function countEvent(meter: Usage, event: SessionEvent) {
  if (event.type === 'assistant/message') countUsage(meter, event.data.usage)
  if (event.type === 'assistant/attempt') {
    const last = event.data.stream.findLast(record => record.type === 'chunk' && record.chunk.type === 'usage')
    countUsage(meter, last?.type === 'chunk' && last.chunk.type === 'usage' ? last.chunk.usage : undefined)
  }
}
