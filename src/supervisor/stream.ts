/** Detect a busy but unproductive stream, not a slow first token, a quiet connection or a long-running tool. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { RepairTurn } from './repair.ts'

export const STALLED = 'SUPERVISOR_EMPTY_STREAM'
const EMPTY_MS = 90_000
const MIN_EMPTY_BLOCKS = 16
const WARNING = '模型持续返回空内容，监督插件已停止该次请求。已完成的工具无需重复执行。'

export class StreamWatch {
  private retryable = false
  interrupted = false
  disabled = false

  constructor(private readonly agent: Agent, private readonly run: RepairTurn) {}

  /** Only real input should wake the owner. Background notices by themselves are not fresh instructions. */
  get waiting() {
    const { nextTurn, nextStep } = this.agent.inbox
    return [nextStep, nextTurn].some(queue => queue.some(({ source }) => source.kind === 'user' ||
      (source.kind === 'dsh-superagent' && source.form === 'relay')))
  }

  async *observe(stream: AsyncIterable<StreamChunk>, signal?: AbortSignal): AsyncGenerator<StreamChunk> {
    let since = 0, lastEmpty = 0, empty = 0, exposed = false
    this.retryable = false
    for await (const chunk of stream) {
      if (this.disabled || signal?.aborted) { yield chunk; continue }
      if (chunk.type === 'block-end' && (chunk.block.type === 'reasoning' || chunk.block.type === 'text') && !chunk.block.text.trim()) {
        const now = Date.now()
        // A burst followed by silence is not 90 seconds of continuously arriving empty blocks.
        if (!empty || now - lastEmpty > 15_000) { since = now; empty = 0 }
        lastEmpty = now
        empty++
        if (empty >= MIN_EMPTY_BLOCKS && now - since >= EMPTY_MS) {
          this.run.metrics.stalledStreams++
          const waiting = this.waiting
          if (waiting || exposed) {
            // Native cancellation records partial text but discards uncommitted tools. Never manufacture a successful finish.
            this.interrupted = true
            if (waiting) this.run.metrics.queuedHandoffs++
            this.agent.cancel({ kind: 'hook', reason: WARNING }, { keepInbox: true })
            return
          }
          // Closing the upstream iterator precedes the failure boundary and any retry.
          this.retryable = true
          break
        }
      } else if (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta') {
        if (chunk.text.trim()) {
          empty = 0
          if (chunk.type === 'text-delta') exposed = true
        }
      } else if (chunk.type === 'block-end' || chunk.type === 'tool-call-delta' ||
        (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
        empty = 0
        if (chunk.type !== 'block-end' || chunk.block.type !== 'reasoning') exposed = true
      }
      yield chunk
    }
    if (this.retryable && !signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: STALLED, message: WARNING } } }
    }
  }

  /** DSH re-prepares only this uncommitted model request. Never replay the Worker or its tool history. */
  retry(signal: AbortSignal) {
    if (!this.retryable || this.disabled || signal.aborted || this.run.metrics.streamRetries) return false
    this.retryable = false
    if (this.waiting) {
      this.interrupted = true
      this.run.metrics.queuedHandoffs++
      this.agent.cancel({ kind: 'hook', reason: WARNING }, { keepInbox: true })
      return false
    }
    this.run.metrics.streamRetries++
    return true
  }
}
