import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition, type Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, LlmRuntime, ReasoningEffortId, createUserMessage, type GenerateOptions, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { key } from '../src/core/ids.ts'
import { KV } from '../src/kv.ts'

let host: Host
const restoreAgents: (() => void)[] = []
const max = ReasoningEffortId('max')
const route = { provider: 'local', model: 'agent', reasoningEffort: max }
const human = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const request = '修复 get_other_material()，只改一行过滤条件'

async function setup(efforts = ['low', 'medium', 'high', 'max']) {
  const ctx = new Context(), llm = new LlmRuntime(ctx)
  const calls: string[] = []
  class Adapter extends LlmAdapter {
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, ...(efforts.length ? { reasoning: {
        efforts: efforts.map(id => ({ id: ReasoningEffortId(id), name: id })), defaultEffort: max,
      } } : {}) }
    }
    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      calls.push(`${options.model}/${options.reasoningEffort ?? 'default'}`)
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  llm.registerAdapter(['local'], new Adapter())
  const flush = vi.fn(async (_session: Session) => true)
  ctx.reflect.provide('sessions', { flush })
  host = await startRuntime(undefined, ctx)
  function driver(id = 'ordinary', initial: { provider: string; model: string; reasoningEffort?: typeof max } = route, parent?: string) {
    const session = Session.create(SessionId(id), [], parent
      ? { ...Session.create(SessionId(id)).header, parentSession: SessionId(parent), origin: 'subagent' } : undefined)
    const projection = modelSelectionProjectionDefinition
    const model = new AgentModel(() => session.snapshotEvents().reduce(projection.apply, projection.init(session.header, session.inheritedEventCount)), session, initial)
    const previous = host.agents.get(id)
    if (previous) restoreAgents.push(() => { host.agents.set(id, previous) })
    const agent = { session, id: session.id, model, status: 'running' } as unknown as Agent
    host.agents.set(id, agent as never)
    // Keep the full simulated turn inside the real ledger's default window ending at now.
    let turn = 0, step = 0, serial = 0, now = Date.now() - 300_000
    const emit = (type: string, data: object) => ctx.emit('session/event', session, { type, data, seq: serial++, time: now } as never)
    const advance = (ms: number) => { now += ms }
    const start = () => { turn++; step = 0; emit('turn/start', { turn }) }
    const end = (kind = 'completed') => emit('turn/end', { turn, reason: { kind } })
    async function next(message?: UserMessage) {
      if (message) ctx.emit('agent/inbox/claimed', { agent, message, turn })
      const modelSelection = model.current()!, signal = new AbortController().signal
      const messages = message ? [message] : []
      const decision = await ctx.waterfall('agent/pre-step', { agent, turn, step: ++step, signal, messages, modelSelection },
        async () => ({ kind: 'enter' as const, messages }))
      if (decision.kind !== 'enter') throw new Error('Unexpected rejection')
      emit('step/start', { turn, step })
      const prepared = await llm.prepareCall(modelSelection)
      for await (const chunk of prepared.stream({ ...prepared.config, messages: [], sessionId: agent.id })) {
        if (chunk.type === 'finish') expect(chunk.reason.kind).toBe('stop')
      }
      return decision.messages.filter(m => m !== message).flatMap(m => m.content.map(c => c.type === 'text' ? c.text : '')).join('')
    }
    async function tool(name: string, args: object, output = '', error = false, ms = 0, jobId?: string) {
      const callId = String(serial)
      emit('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
      if (jobId) emit('job/registered', { owner: id, jobId, toolCall: { callId } })
      advance(ms)
      const result = { turn, step, message: { toolCallId: callId, content: [{ type: 'text', text: output }], isError: error } }
      emit('tool/result', result)
      await Promise.resolve()
      return result
    }
    const finish = () => emit('step/end', { turn, step })
    async function compact(model = 'summary', error?: string, manual = false) {
      const owner = manual ? null : turn
      emit('compaction/start', { turn: owner })
      try {
        for await (const chunk of llm.stream({ provider: 'local', model, purpose: 'compaction', messages: [], sessionId: agent.id })) {
          if (chunk.type === 'finish' && chunk.reason.kind === 'error') throw new Error(chunk.reason.failure.message)
        }
      } catch (err) { emit('compaction/end', { turn: owner, error: String(err) }); throw err }
      emit('compaction/end', { turn: owner, error })
    }
    return { agent, start, end, next, tool, emit, finish, advance, compact, model }
  }
  return { driver, calls, flush }
}

afterEach(async () => {
  for (const restore of restoreAgents.splice(0).reverse()) restore()
  await host?.stop()
  vi.useRealTimers()
})

it('uses the prior diagnosis on a follow-up, lowers subsequent real requests, and restores the original selection', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  d.start()
  expect(await d.next(human('查一下为什么会显示已删除材料'))).toBe('')
  d.emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '查询函数少了 `status == 0` 条件。' }] } })
  d.finish(); d.end(); d.start()
  expect(await d.next(human('帮我基于 main 分支来修复这个问题'))).toMatch(/原始.*症状/)
  await d.tool('bash', { command: 'git merge-base HEAD main; sed -n 1,10p services/work/alembic/versions/step.py' }); d.finish()
  await d.next(); await d.tool('edit', { file_path: 'catalog.py' }); d.finish()
  await d.next(); await d.tool('bash', { command: 'pytest test_catalog.py' }, '1 failed, 4 passed', true); d.finish()
  await d.next(); d.end()
  expect(calls).toEqual(['agent/max', 'agent/max', 'agent/medium', 'agent/medium', 'agent/max'])
  expect(d.model.current()).toEqual(route)
})

it('recognizes only the Worker source request and leaves manual changes, router and child sessions alone', async () => {
  const { driver } = await setup(['high', 'max'])
  const { sessionId, ticket } = await host.acceptedTicket(feishu('converge1', request))
  const d = driver(sessionId)
  d.start()
  const relay = (payload: object) => createUserMessage({ source: { kind: 'dsh-superagent', form: 'relay' },
    content: [{ type: 'text', text: JSON.stringify(payload) }] })
  expect(await d.next(relay({ context: true, trigger_id: 'context', text: request }))).toBe('')
  expect(await d.next(relay({ trigger: { text: request }, historical_memory: '数据库迁移' }))).toMatch(/修复/)
  await d.tool('read', { file_path: 'x.py' })
  expect(d.model.current()?.reasoningEffort).toBe('high')
  d.model.select({ ...route, model: 'manual' })
  await d.tool('edit', { file_path: 'x.py' }); d.end('aborted'); await Promise.resolve()
  expect(d.model.current()?.model).toBe('manual')
  expect(host.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
  for (const other of [driver(host.runtime.masterId), driver('child', route, sessionId)]) {
    other.start(); expect(await other.next(human(request))).toBe('')
    await other.tool('read', { file_path: 'x.py' }); other.end()
    expect(other.model.current()).toEqual(route)
  }
})

it('counts completed steps and matched successful edits, ignores prune replays and redacts the ledger', async () => {
  const { driver } = await setup()
  const d = driver(); d.start()
  await d.next(human(request + ' password=private'))
  for (let step = 1; step <= 10; step++) {
    await d.tool('bash', { command: 'rg private-symbol src', description: `search ${step}` }, 'private-result')
    d.advance(18_000); d.finish()
    const prompt = await d.next()
    expect(prompt.includes('重复查询')).toBe(step === 2)
    expect(prompt.includes('10 轮')).toBe(step === 10)
    expect(prompt.includes('3 分钟')).toBe(step === 10)
    if (step === 3) expect(prompt).toMatch(/补充核对/)
  }
  await d.tool('edit', { file_path: '/home/private/name.py' }, '', true, 10)
  await d.tool('edit', { file_path: '/home/private/name.py' }, 'changed', false, 30)
  d.finish(); await d.next()
  const result = await d.tool('bash', { command: 'pytest private.py' }, '4 passed in 0.8s', false, 800)
  d.advance(1_000); d.emit('tool/result', result); d.finish()
  expect(await d.next()).toMatch(/原始.*症状/)
  d.finish(); d.end(); await Promise.resolve()
  const record = (await host.api('GET', 'optimization/records')).body.items as object[]
  expect(record).toContainEqual(expect.objectContaining({ kind: 'repair-turn', component: 'conversation', durationMs: 181840,
    repair: expect.objectContaining({ firstEditMs: 180040, investigationSteps: 10, verificationMs: 800, checks: 1 }) }))
  expect(JSON.stringify(record)).not.toMatch(/private|ordinary|catalog\.py/)
})

it('does not lower complex, diagnostic or explicitly low requests and restores on cancellation and risky operations', async () => {
  const { driver } = await setup()
  for (const text of ['只排查，暂时不要修复', '修复跨服务的鉴权和数据库迁移', '修复生产环境支付 bug，只改一行']) {
    const d = driver(); d.start(); await d.next(human(text)); await d.tool('read', { file_path: 'x.py' }); d.end()
    expect(d.model.current()).toEqual(route)
  }
  const low = driver('low', { ...route, reasoningEffort: ReasoningEffortId('low') })
  low.start(); await low.next(human(request)); await low.tool('edit', { file_path: 'x.py' })
  expect(low.model.current()?.reasoningEffort).toBe('low')
  for (const action of ['abort', 'sql', 'new-input']) {
    const d = driver(action, { provider: 'local', model: 'agent' }); d.start(); await d.next(human(request))
    await d.tool('read', { file_path: 'x.py' })
    expect(d.model.current()?.reasoningEffort).toBe('medium')
    if (action === 'abort') { d.end('aborted'); await Promise.resolve() }
    if (action === 'sql') await d.tool('remote_ops_resource_sql', { mode: 'write' })
    if (action === 'new-input') await d.next(human('还要处理生产库数据迁移'))
    expect(d.model.current()).toEqual({ provider: 'local', model: 'agent' })
  }
})

it('carries a sensitive diagnosis into its repair follow-up without suppressing an unrelated later fix', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  d.start(); await d.next(human('只排查鉴权绕过问题，不要改代码'))
  d.emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '根因：缺少权限校验。' }] } })
  d.finish(); d.end(); d.start()
  await d.next(human('修复这个问题')); await d.tool('read', { file_path: 'router.py' }); d.finish()
  await d.next(); await d.tool('edit', { file_path: 'router.py' }); d.finish()
  await d.next(); d.finish(); d.end(); d.start()
  await d.next(human(request)); await d.tool('read', { file_path: 'catalog.py' }); d.finish()
  await d.next()
  expect(calls).toEqual(['agent/max', 'agent/max', 'agent/max', 'agent/max', 'agent/max', 'agent/medium'])
})

it('restores full effort for a promoted failing test even when the shell job itself completed', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  d.start(); await d.next(human(request)); await d.tool('edit', { file_path: 'catalog.py' }); d.finish()
  await d.next()
  await d.tool('bash', { command: 'pytest tests/catalog.py' }, '[still running after 5000ms; moved to background job test1]', false, 5000, 'test1')
  d.finish()
  d.emit('job/settled', { owner: 'ordinary', jobId: 'unrelated', status: 'completed', detail: 'exit code: 2' })
  await Promise.resolve()
  await d.next(); d.finish()
  d.emit('job/settled', { owner: 'ordinary', jobId: 'test1', status: 'completed', detail: 'exit code: 1' })
  await Promise.resolve()
  await d.next()
  expect(calls).toEqual(['agent/max', 'agent/medium', 'agent/medium', 'agent/max'])
})

it('retains a test job past turn end and applies its nonzero exit only to the woken owner', async () => {
  const { driver } = await setup()
  const d = driver(), other = driver('other')
  d.start(); await d.next(human(request))
  await d.tool('bash', { command: 'pytest tests/catalog.py' }, 'moved to background job later', false, 5000, 'later')
  d.finish(); d.end(); await Promise.resolve()
  const failure = { owner: 'ordinary', jobId: 'later', status: 'completed', detail: 'exit code: 1' }
  other.start(); other.emit('job/settled', failure)
  await other.next(human(request)); await other.tool('read', { file_path: 'other.py' })
  expect(other.model.current()?.reasoningEffort).toBe('medium')
  d.emit('job/settled', failure)
  d.start()
  await d.next(createUserMessage({ content: [{ type: 'text', text: 'background job later finished' }],
    source: { kind: 'tool-jobs', form: 'notice', summary: 'test job' } }))
  d.finish(); d.end(); await Promise.resolve()
  d.start(); await d.next(human('修复这个问题')); await d.tool('read', { file_path: 'catalog.py' })
  expect(d.model.current()).toEqual(route)
  d.finish(); d.end(); await Promise.resolve()
  d.emit('job/settled', failure)
  d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'fresh.py' })
  expect(d.model.current()?.reasoningEffort).toBe('medium')
})

it('distinguishes baseline checks from regression evidence and read-only history from an actual merge', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human(request))
  await d.tool('bash', { command: 'pytest tests/catalog.py' }, '26 passed'); d.finish()
  expect(await d.next()).not.toMatch(/定向验证已通过/)
  await d.tool('edit', { file_path: 'app.py' })
  await d.tool('bash', { command: '.venv/bin/python -m pytest tests/catalog.py -q | tail' }, '4 passed'); d.finish()
  expect(await d.next()).toMatch(/定向验证已通过/)
  expect(d.model.current()?.reasoningEffort).toBe('medium')
  await d.tool('bash', { command: 'cd work && git merge main' })
  expect(d.model.current()).toEqual(route)
})

it('keeps a model without reasoning controls usable and does not turn a failed test into a pass', async () => {
  const { driver, calls } = await setup([])
  const d = driver('fixed', { provider: 'local', model: 'agent' }); d.start()
  await d.next(human(request)); await d.tool('edit', { file_path: 'x.py' }); d.finish()
  await d.next(); await d.tool('bash', { command: 'pytest test_x.py | tail' }, '1 failed, 4 passed in 1s'); d.finish()
  expect(await d.next()).not.toMatch(/定向验证已通过/)
  expect(calls).toEqual(['agent/default', 'agent/default', 'agent/default'])
})

it('returns to the original effort for multiple files and recovers an interrupted temporary choice', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('帮我修复这个问题'))
  await d.tool('read', { file_path: 'a.ts' })
  expect(d.model.current()?.reasoningEffort).toBe('high')
  await d.tool('edit', { file_path: 'a.ts' })
  expect(d.model.current()?.reasoningEffort).toBe('medium')
  await d.tool('edit', { file_path: 'b.ts' })
  expect(d.model.current()).toEqual(route)
  const interrupted = driver('resumed')
  interrupted.start(); await interrupted.next(human(request)); await interrupted.tool('read', { file_path: 'a.ts' })
  const resumed = driver('resumed', interrupted.model.current()!)
  await host.ctx.parallel('agent/created', { agent: resumed.agent, source: 'resume' })
  expect(resumed.model.current()).toEqual(route)
})

it('distinguishes a negative symptom from a request not to change code', async () => {
  const { driver } = await setup()
  for (const text of ['不生效，请修复', '不生效，请现在就修复', '登录不正常请修复', '开关不生效。帮我修复这个问题']) {
    const d = driver(text)
    d.start()
    expect(await d.next(human(text))).toContain('原始症状')
    await d.tool('read', { file_path: 'setting.py' })
    expect(d.model.current()?.reasoningEffort).toBe('high')
    d.end()
  }
  for (const text of ['暂不修复', '先别直接修复', '不需要进行修复', '只排查，不要改代码', 'do not fix this',
    '不要现在修复，先说原因', '先别现在就修复', '暂时不要马上修复', '不要立刻帮我修复', '别急着修复']) {
    const d = driver(text)
    d.start()
    expect(await d.next(human(text))).toBe('')
    await d.tool('read', { file_path: 'setting.py' })
    expect(d.model.current()).toEqual(route)
    d.end()
  }
})

it('interprets zero failure counts, TAP failures and exit markers before recommending completion', async () => {
  const { driver } = await setup()
  const examples = [
    ['4 passed, 0 failed', true, false],
    ['# pass 4\n# fail 0', true, false],
    ['0 failed', false, false],
    ['# pass 4\n# fail 1', false, true],
    ['1 failed, 4 passed', false, true],
    ['FAIL tests/login.spec.ts\n4 passed', false, true],
    ['4 passed, 0 failed\n[exit code: 1]', false, true],
  ] as const
  for (const [index, [output, passed, failed]] of examples.entries()) {
    const d = driver(`check-${index}`)
    d.start(); await d.next(human(request)); await d.tool('edit', { file_path: 'app.ts' }); d.finish()
    await d.next(); await d.tool('bash', { command: 'node --test' }, output); d.finish()
    expect((await d.next()).includes('定向验证已通过'), output).toBe(passed)
    expect(d.model.current()?.reasoningEffort, output).toBe(failed ? 'max' : 'medium')
    d.end()
  }
})

it.each(['先不要修改，只排查原因', '不要现在修复，先说原因'])('keeps repair metrics but stops guidance and downshifts after: %s', async steer => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'x.ts' }); d.finish()
  await d.next(); await d.tool('edit', { file_path: 'x.ts' }, '', false, 35); d.finish()
  expect(await d.next(human(steer))).toBe('')
  expect(d.model.current()).toEqual(route)
  await d.tool('bash', { command: 'pytest test_x.py' }, '2 passed')
  d.finish(); expect(await d.next()).toBe(''); d.finish(); d.end()
  d.start(); await d.next(human('只排查，不要修复')); d.finish(); d.end()
  const records = host.runtime.optimization.records().items.filter(row => row.kind === 'repair-turn')
  expect(records).toMatchObject([{ repair: { firstEditMs: 35, investigationSteps: 1, checks: 0 } }])
})

it('keeps the recovery marker through a failed checkpoint and clears it only after successful recovery', async () => {
  const { driver, flush } = await setup()
  const d = driver(), marker = KV.sessions.repairEffort(key(d.agent.id))
  d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'x.ts' })
  const persisted = d.model.current()!
  expect(persisted.reasoningEffort).toBe('medium')
  flush.mockRejectedValueOnce(new Error('checkpoint unavailable'))
  d.end('aborted')
  await setImmediate()
  expect(d.model.current()).toEqual(route)
  expect(host.runtime.store.get(marker)?.applied).toBe('medium')
  const resumed = driver('ordinary', persisted)
  await host.ctx.parallel('agent/created', { agent: resumed.agent, source: 'resume' })
  expect(resumed.model.current()).toEqual(route)
  await vi.waitFor(() => expect(host.runtime.store.get(marker)).toBeUndefined())
})

it('recovers either durable side of a high-to-medium transition until its session checkpoint lands', async () => {
  const { driver, flush } = await setup()
  for (const persisted of ['high', 'medium', 'low']) {
    const id = `interrupted-${persisted}`, d = driver(id)
    d.start(); await d.next(human('帮我修复这个问题')); await d.tool('read', { file_path: 'x.ts' }); d.finish()
    expect(d.model.current()?.reasoningEffort).toBe('high')
    const checkpoint = Promise.withResolvers<boolean>()
    flush.mockReturnValueOnce(checkpoint.promise)
    try {
      await d.next(); await d.tool('edit', { file_path: 'x.ts' })
      await setImmediate()
      expect(d.model.current()?.reasoningEffort).toBe('medium')
      // A restarted host sees the new SQLite guard and only the session prefix that survived the crash.
      const resumed = driver(id, { ...route, reasoningEffort: ReasoningEffortId(persisted) })
      await host.ctx.parallel('agent/created', { agent: resumed.agent, source: 'resume' })
      expect(resumed.model.current()?.reasoningEffort).toBe(persisted === 'low' ? 'low' : 'max')
    } finally { checkpoint.resolve(true) }
    await setImmediate()
    expect(host.runtime.store.get(KV.sessions.repairEffort(key(id)))).toBeUndefined()
  }
})

it('does not undo a manual high selection once medium was checkpointed', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('修复这个问题')); await d.tool('read', { file_path: 'x.ts' }); d.finish()
  await d.next(); await d.tool('edit', { file_path: 'x.ts' })
  await setImmediate()
  const manual = { ...route, reasoningEffort: ReasoningEffortId('high') }
  const resumed = driver('ordinary', manual)
  await host.ctx.parallel('agent/created', { agent: resumed.agent, source: 'resume' })
  expect(resumed.model.current()).toEqual(manual)
})

it('a late successful flush cannot retire an identical downshift in the next turn', async () => {
  const { driver, flush } = await setup()
  const d = driver(), marker = KV.sessions.repairEffort(key(d.agent.id))
  const checkpoint = Promise.withResolvers<boolean>()
  flush.mockReturnValueOnce(checkpoint.promise)
  try {
    d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'x.ts' }); d.end()
    await setImmediate()
    expect(d.model.current()).toEqual(route)
    expect(flush).toHaveBeenCalledWith(d.agent.session)
    expect(host.runtime.store.get(marker)?.applied).toBe('medium')
    d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'x.ts' })
    checkpoint.resolve(true)
    await setImmediate()
    expect(host.runtime.store.get(marker)?.applied).toBe('medium')
    expect(d.model.current()?.reasoningEffort).toBe('medium')
    d.end()
    await vi.waitFor(() => expect(host.runtime.store.get(marker)).toBeUndefined())
  } finally { checkpoint.resolve(true) }
})

it('does not retire the override ahead of a manual selection checkpoint', async () => {
  const { driver, flush } = await setup()
  const d = driver(), marker = KV.sessions.repairEffort(key(d.agent.id))
  const checkpoint = Promise.withResolvers<boolean>()
  flush.mockReturnValueOnce(checkpoint.promise)
  try {
    d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'x.ts' })
    const manual = { ...route, model: 'manual' }
    d.model.select(manual); d.emit('model/selection', manual); d.end()
    await setImmediate()
    expect(host.runtime.store.get(marker)?.applied).toBe('medium')
    checkpoint.resolve(true)
    await vi.waitFor(() => expect(host.runtime.store.get(marker)).toBeUndefined())
    expect(d.model.current()).toEqual(manual)
  } finally { checkpoint.resolve(true) }
})

it('does not count a cancelled summary and reopens an automatic route after five minutes', async () => {
  const { driver, calls } = await setup()
  vi.useFakeTimers({ toFake: ['Date'] })
  const d = driver()
  d.start(); await d.compact('summary', '{"kind":"user"}')
  await d.compact('summary', 'overflow'); await d.compact('summary', 'overflow')
  await expect(d.compact()).rejects.toThrow(/暂停/)
  vi.setSystemTime(Date.now() + 300_001)
  await d.compact()
  expect(calls).toHaveLength(4)
})

it('stops repeated automatic summaries only for the failing session and route; a manual success releases it', async () => {
  const { driver, calls } = await setup()
  const d = driver(); d.start(); await d.next(human(request)); await d.tool('edit', { file_path: 'x.py' }); d.finish()
  await d.compact('summary', 'overflow'); await d.compact('summary', 'overflow')
  await expect(d.compact()).rejects.toThrow(/暂停/)
  expect(await d.next()).toMatch(/压缩.*已编辑/)
  const other = driver('other'); other.start(); await other.compact()
  expect(calls.filter(c => c.startsWith('summary/'))).toHaveLength(3)
  await d.compact('summary', undefined, true); await d.compact()
  await d.compact('summary', 'overflow'); await d.compact('summary', 'overflow'); await d.compact('replacement')
  expect(calls.at(-1)).toBe('replacement/max')
})
