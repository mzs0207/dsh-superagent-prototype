import { afterEach, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { RepairTurn } from '../src/supervisor/repair.ts'
import { StreamWatch, STALLED } from '../src/supervisor/stream.ts'

const empty: StreamChunk = { type: 'block-end', index: 0, block: { type: 'reasoning', text: '' } }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '现在进度如何？' }] })
async function collectChunks(source: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}
function sample() {
  vi.useFakeTimers({ toFake: ['Date'] })
  const signal = new AbortController(), cancelled = vi.fn(() => signal.abort()), closed = vi.fn()
  const run = new RepairTurn(Date.now(), 1), nextTurn: UserMessage[] = [], nextStep: UserMessage[] = []
  const agent = { cancel: cancelled, inbox: { nextTurn, nextStep } } as unknown as Agent
  const watch = new StreamWatch(agent, run)
  async function* frames(before?: StreamChunk, progress?: StreamChunk) {
    try {
      if (before) yield before
      for (let n = 0; n <= 100; n++) {
        if (n === 70 && progress) yield progress
        yield { ...empty, index: n }
        vi.advanceTimersByTime(1000)
      }
      yield stop
    } finally { closed() }
  }
  const collect = (before?: StreamChunk, progress?: StreamChunk) => collectChunks(watch.observe(frames(before, progress), signal.signal))
  return { run, watch, closed, collect, signal, cancelled, nextTurn, nextStep }
}
afterEach(() => vi.useRealTimers())

it('closes a stream of empty blocks at 90 seconds, and grants exactly one same-step retry', async () => {
  const { collect, closed, watch, run, signal } = sample()
  const start = Date.now()
  expect((await collect()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: STALLED } } })
  expect(Date.now() - start).toBe(90_000)
  expect(closed).toHaveBeenCalledOnce()
  expect(watch.retry(signal.signal)).toBe(true)
  await collect()
  expect(watch.retry(signal.signal)).toBe(false)
  expect(run.metrics).toMatchObject({ stalledStreams: 2, streamRetries: 1 })
})

it('does not treat sustained nonempty output, a long first token or a clean stop as a stall', async () => {
  for (const type of ['text-delta', 'reasoning-delta'] as const) {
    const { collect, run } = sample()
    expect((await collect(undefined, { type, index: 200, text: 'progress' })).at(-1)).toEqual(stop)
    expect(run.metrics.stalledStreams).toBe(0)
  }
  const { watch, signal } = sample()
  async function* slow() { yield empty; vi.advanceTimersByTime(120_000); yield empty; yield stop }
  expect(await collectChunks(watch.observe(slow(), signal.signal))).toEqual([empty, empty, stop])
})

it('preserves queued steering instead of replaying the old request or executing a partial tool', async () => {
  const { nextStep, collect, watch, signal, cancelled, run } = sample()
  nextStep.push(input)
  const chunks = await collect({ type: 'tool-call-delta', index: 300, id: ToolCallId('c'), name: 'edit', argumentsDelta: '{' })
  expect(chunks.at(-1)?.type).not.toBe('finish')
  expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'hook' }), { keepInbox: true })
  expect(watch.retry(signal.signal)).toBe(false)
  expect(nextStep).toEqual([input])
  expect(run.metrics.queuedHandoffs).toBe(1)
})

it('never retries after visible text, tool output, user cancellation or a queued prompt', async () => {
  for (const first of [{ type: 'text-delta', text: 'already visible', index: 1 },
    { type: 'block-end', index: 1, block: { type: 'tool-call', name: 'write', arguments: '{}', id: ToolCallId('call') } }] as const) {
    const { collect, watch, signal } = sample()
    await collect(first)
    expect(watch.retry(signal.signal)).toBe(false)
  }
  const cancelled = sample(); await cancelled.collect(); cancelled.signal.abort()
  expect(cancelled.watch.retry(cancelled.signal.signal)).toBe(false)
  const queued = sample(); queued.nextTurn.push(input); await queued.collect()
  expect(queued.watch.retry(queued.signal.signal)).toBe(false)
})
