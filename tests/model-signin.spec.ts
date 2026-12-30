import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
const account = credentialKey('codex-subscription', 'accounts')
const renewal = { code: 'AUTH', status: 401, message: 'ChatGPT sign-in needs to be renewed' }
const describeRecord = vi.fn(async () => ({ configured: true, kind: 'grant' }))
beforeEach(async () => {
  const ctx = new Context()
  ctx.reflect.provide('credentials', { describeRecord })
  h = await startRuntime(undefined, ctx)
})
afterEach(async () => { vi.useRealTimers(); await h.stop(); describeRecord.mockClear() })

function request(id: string, provider = 'openai-codex') {
  const session = Session.create(SessionId(id))
  const route = { provider, model: 'current' }
  const agent = Object.assign(h.agents.get(id) ?? { id, status: 'running', inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn(), steer: vi.fn() }, {
    session, model: { current: () => ({ ...route }) },
  }) as unknown as Agent
  h.agents.set(id, agent as never)
  const controller = new AbortController()
  const fail = (failure = renewal, turn = 1, step = 3) => h.ctx.waterfall('agent/request-error', {
    agent, turn, step, provider, failure, signal: controller.signal, retryPolicy: undefined,
  }, async () => undefined)
  const notices = () => session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data] : [])
  return { agent, controller, fail, notices, route }
}

it('waits for a configured grant and limits recovery to the original failed step of each turn', async () => {
  const ordinary = request('ordinary')
  const scheduled = request('scheduled')
  const waits = [ordinary.fail(), scheduled.fail()]
  await setImmediate()
  expect(h.runtime.health.models).toMatchObject({ state: 'error', detail: expect.stringContaining('2') })
  expect(ordinary.notices()[0]?.source).toMatchObject({ kind: 'dsh-superagent', form: 'notice', summary: '模型登录已失效' })
  h.ctx.emit('credentials/record-updated', credentialKey('another', 'accounts'))
  h.ctx.emit('llm/adapters-updated')
  expect(describeRecord).not.toHaveBeenCalled()
  describeRecord.mockResolvedValueOnce({ configured: false, kind: '' })
  h.ctx.emit('credentials/record-updated', account)
  await setImmediate()
  expect(h.runtime.health.models?.state).toBe('error')
  h.ctx.emit('credentials/record-updated', account)
  expect(await Promise.all(waits)).toEqual([{ kind: 'retry' }, { kind: 'retry' }])
  expect(h.runtime.health.models?.state).toBe('ready')
  await expect(ordinary.fail(renewal, 1, 4)).resolves.toBeUndefined()
  expect(ordinary.notices()).toHaveLength(1)
  expect(ordinary.agent.inbox.nextTurn).toEqual([])
  const next = ordinary.fail(renewal, 2)
  await setImmediate()
  h.ctx.emit('credentials/record-updated', account)
  await expect(next).resolves.toEqual({ kind: 'retry' })
})

it('keeps waiting after unrelated grant changes still return 401 and consumes each change only once', async () => {
  const { fail, notices } = request('ordinary')
  // Account selection, removing another account and background refresh have the same public event as login.
  for (let attempt = 0; attempt < 4; attempt++) {
    const pending = fail()
    await setImmediate()
    expect(h.runtime.health.models?.state).toBe('error')
    expect(describeRecord).toHaveBeenCalledTimes(attempt)
    h.ctx.emit('credentials/record-updated', account)
    await expect(pending).resolves.toEqual({ kind: 'retry' })
  }
  await expect(fail()).resolves.toBeUndefined()
  expect(notices()).toHaveLength(1)
  expect(h.runtime.health.models?.state).toBe('ready')
})

it('coalesces concurrent changes but retains a new grant that arrived during a rejected request', async () => {
  const { fail } = request('ordinary')
  const first = fail()
  await setImmediate()
  h.ctx.emit('credentials/record-updated', account)
  h.ctx.emit('credentials/record-updated', account)
  await expect(first).resolves.toEqual({ kind: 'retry' })
  h.ctx.emit('credentials/record-updated', account)
  await expect(fail()).resolves.toEqual({ kind: 'retry' })
  const third = fail()
  await setImmediate()
  expect(h.runtime.health.models?.state).toBe('error')
  h.ctx.emit('credentials/record-updated', account)
  await expect(third).resolves.toEqual({ kind: 'retry' })
})

it('ignores a late configured response after the account has been removed', async () => {
  const { fail } = request('ordinary')
  const pending = fail()
  await setImmediate()
  const old = Promise.withResolvers<{ configured: boolean; kind: string }>()
  describeRecord.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ configured: false, kind: '' })
  h.ctx.emit('credentials/record-updated', account)
  h.ctx.emit('credentials/record-updated', account)
  old.resolve({ configured: true, kind: 'grant' })
  await setImmediate()
  expect(h.runtime.health.models?.state).toBe('error')
  h.ctx.emit('credentials/record-updated', account)
  await expect(pending).resolves.toEqual({ kind: 'retry' })
})

it('does not extend the original deadline when a changed grant is still rejected', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const { fail } = request('ordinary')
  const first = fail()
  await vi.advanceTimersByTimeAsync(110_000)
  h.ctx.emit('credentials/record-updated', account)
  await expect(first).resolves.toEqual({ kind: 'retry' })
  const second = fail()
  await vi.advanceTimersByTimeAsync(9_999)
  expect(h.runtime.health.models?.state).toBe('error')
  await vi.advanceTimersByTimeAsync(1)
  await expect(second).resolves.toBeUndefined()
  expect(h.runtime.health.models?.state).toBe('ready')
})

it('keeps a Worker on its original assignment without queueing a tool, message or ticket retry', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', 'Review the report'))
  const worker = request(sessionId)
  h.agents.get(sessionId)!.inbox.nextTurn.length = 0
  h.deliveries.mockClear()
  const pending = worker.fail()
  await setImmediate()
  h.ctx.emit('credentials/record-updated', account)
  await expect(pending).resolves.toEqual({ kind: 'retry' })
  expect(h.runtime.store.tickets.get(ticket.id)?.assignments).toEqual(ticket.assignments)
  expect(h.deliveries).not.toHaveBeenCalled()
  expect(h.runtime.optimization.records().items.some(row => row.kind === 'worker-retry')).toBe(false)
})

it.each(['cancel', 'switch', 'input', 'timeout', 'disposed', 'stop'] as const)('does not resume stale work after %s', async reason => {
  const { agent, controller, fail, route } = request('ordinary')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const pending = fail()
  await setImmediate()
  if (reason === 'cancel') controller.abort()
  if (reason === 'switch') route.model = 'another'
  if (reason === 'input') {
    const message = createUserMessage({ content: [{ type: 'text', text: '暂停' }], source: { kind: 'user' } })
    h.agents.get(agent.id)!.inbox.nextStep.push(message)
    h.ctx.emit('agent/inbox/inserted', { agent, message })
  }
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(120_000)
  if (reason === 'disposed') h.ctx.emit('agent/disposed', { agent } as never)
  if (reason === 'stop') await h.runtime.stop()
  h.ctx.emit('credentials/record-updated', account)
  await expect(pending).resolves.toBeUndefined()
  if (reason === 'input') {
    expect(agent.cancel).toHaveBeenCalledWith(expect.objectContaining({ kind: 'hook' }), { keepInbox: true })
    h.ctx.emit('agent/status', { agent, status: 'idle' })
    expect(agent.steer).toHaveBeenCalledTimes(1)
  }
  expect(h.runtime.health.models?.state).not.toBe('error')
})

it('distinguishes generic 401, IP restrictions, other providers and ordinary transport errors without exposing diagnostics', async () => {
  const local = request('local', 'local')
  const native = request('ordinary')
  await expect(local.fail()).resolves.toBeUndefined()
  await expect(native.fail({ ...renewal, code: 'CODEX_IP_DENIED' })).resolves.toBeUndefined()
  await expect(native.fail({ code: 'NETWORK', status: 503, message: 'private upstream value' })).resolves.toBeUndefined()
  expect(native.notices()).toEqual([])
  await expect(native.fail({ ...renewal, message: 'private upstream value' })).resolves.toBeUndefined()
  expect(native.notices()[0]?.source).toMatchObject({ form: 'notice', summary: '模型认证失败' })
  expect(JSON.stringify(native.notices())).not.toContain('private upstream value')
  expect(describeRecord).not.toHaveBeenCalled()
})
