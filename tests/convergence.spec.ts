import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition, type Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, LlmError, LlmRuntime, ReasoningEffortId, createUserMessage, type GenerateOptions, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { key } from '../src/core/ids.ts'
import { KV } from '../src/kv.ts'
import { apply as mountSupervisor, Config as SupervisorConfig } from '../src/supervisor/index.ts'

let host: Host
const restoreAgents: (() => void)[] = []
const max = ReasoningEffortId('max')
const route = { provider: 'local', model: 'agent', reasoningEffort: max }
const human = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const request = '修复 get_other_material()，只改一行过滤条件'

async function setup(efforts = ['low', 'medium', 'high', 'max'], supervise?: (request: GenerateOptions) => Promise<string | StreamChunk[]>) {
  const ctx = new Context(), llm = new LlmRuntime(ctx)
  const calls: string[] = []
  class Adapter extends LlmAdapter {
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, ...(efforts.length ? { reasoning: {
        efforts: efforts.map(id => ({ id: ReasoningEffortId(id), name: id })), defaultEffort: max,
      } } : {}) }
    }
    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      if (options.purpose === 'supervision' && supervise) {
        const text = await supervise(options)
        if (typeof text !== 'string') { yield* text; return }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      calls.push(`${options.model}/${options.reasoningEffort ?? 'default'}`)
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  llm.registerAdapter(['local'], new Adapter())
  const flush = vi.fn(async (_session: Session) => true)
  ctx.reflect.provide('sessions', { flush })
  host = await startRuntime(undefined, ctx)
  const plugin = ctx.plugin({ name: 'supervisor-test', apply: mountSupervisor },
    SupervisorConfig({ provider: 'local', model: 'judge', useModel: !!supervise }))
  await plugin
  function driver(id = 'ordinary', initial: { provider: string; model: string; reasoningEffort?: typeof max } = route, parent?: string) {
    const session = Session.create(SessionId(id), [], parent
      ? { ...Session.create(SessionId(id)).header, parentSession: SessionId(parent), origin: 'subagent' } : undefined)
    const projection = modelSelectionProjectionDefinition
    const model = new AgentModel(() => session.snapshotEvents().reduce(projection.apply, projection.init(session.header, session.inheritedEventCount)), session, initial)
    const previous = host.agents.get(id)
    if (previous) restoreAgents.push(() => { host.agents.set(id, previous) })
    const agent = { session, id: session.id, model, status: 'running', inbox: { nextStep: [], nextTurn: [] } } as unknown as Agent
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
  return { driver, calls, flush, plugin }
}

afterEach(async () => {
  for (const restore of restoreAgents.splice(0).reverse()) restore()
  await host?.stop()
  vi.useRealTimers()
})

it('assesses every new turn without intent keywords and delivers a focus reminder without asking for edits', async () => {
  const snapshots: { trigger: string; goal: string }[] = []
  const { driver } = await setup(undefined, async opts => {
    const block = opts.messages[0]?.content[0]
    if (block?.type !== 'text') throw new Error('Missing evidence')
    snapshots.push(JSON.parse(block.text))
    return '{"action":"focus","effort":"original"}'
  })
  const d = driver()
  const prompts = ['帮我 review 一下这段代码', '看看这个方案有没有问题', '实现这个功能', '优化一下性能', '你好', '只读，别动代码']
  for (const text of prompts) {
    d.start()
    expect(await d.next(human(text))).toBe('')
    await setImmediate()
    await d.tool('read', { file_path: 'notes.md' }); d.finish()
    const reminder = await d.next()
    expect(reminder).toContain('回到当前问题')
    expect(reminder).not.toMatch(/修复|修改|编辑/)
    d.finish(); d.end()
  }
  expect(snapshots.map(s => s.trigger)).toEqual(prompts.map(() => 'request'))
  expect(snapshots.map(s => s.goal)).toContain('耗时')
  expect(JSON.stringify(snapshots)).not.toMatch(/"scope":|只读核查|问题修复|适配兼容|你好|notes\.md/)
  const records = host.runtime.optimization.records().items.filter(row => row.kind === 'repair-turn')
  expect(records).toHaveLength(prompts.length)
  for (const row of records) expect(row.repair).toMatchObject({ supervisorCalls: 1, supervisorAdvice: 1, reminders: 1 })
})

it('supervises router, delegated, scheduled and background turns without treating notices as user instructions', async () => {
  const requests: GenerateOptions[] = []
  const { driver } = await setup(undefined, async opts => {
    requests.push(opts)
    return '{"action":"focus","effort":"medium"}'
  })
  const relay = createUserMessage({ content: [{ type: 'text', text: '{"trigger_id":"private","text":"修复网关"}' }],
    source: { kind: 'dsh-superagent', form: 'relay' } })
  const scheduled = createUserMessage({ content: [{ type: 'text', text: 'private schedule 网关' }],
    source: { kind: 'schedule' } as never })
  const job = createUserMessage({ content: [{ type: 'text', text: 'private job 网关' }],
    source: { kind: 'tool-jobs', form: 'notice', summary: 'job' } })
  for (const [d, message] of [[driver(host.runtime.masterId), relay], [driver('child', route, 'parent'), human('看看这里')],
    [driver('scheduled'), scheduled], [driver('background'), job], [driver('worker-unknown'), relay]] as const) {
    d.start(); await d.next(message); await setImmediate()
    await d.tool('read', { file_path: 'private.md' }); d.finish()
    expect(await d.next()).toContain('回到当前问题')
    if (message.source.kind === 'user') expect(d.model.current()?.reasoningEffort).toBe('medium')
    else expect(d.model.current()).toEqual(route)
    d.finish(); d.end()
  }
  expect(requests).toHaveLength(5)
  expect(JSON.stringify(requests.map(r => r.messages))).not.toMatch(/private|网关|看看这里/)
})

it('reassesses long work at behavior checkpoints without requiring an edit or a new message', async () => {
  const triggers: string[] = []
  const { driver } = await setup(undefined, async opts => {
    const block = opts.messages[0]?.content[0]
    if (block?.type === 'text') triggers.push(JSON.parse(block.text).trigger)
    return '{"action":"continue","effort":"original"}'
  })
  const d = driver()
  d.start(); await d.next(human('看看这个方案'))
  for (let step = 1; step <= 11; step++) {
    await setImmediate()
    await d.tool('read', { file_path: `design-${step}.md` })
    if (step === 11) d.advance(180_000)
    d.finish(); await d.next()
  }
  await setImmediate()
  expect(triggers).toEqual(['request', 'checkpoint', 'stalled'])
  d.finish(); d.end()
})

it('applies local checks to ordinary questions and restores effort on risk or plugin removal', async () => {
  const { driver, plugin } = await setup()
  const d = driver()
  d.start()
  expect(await d.next(human('如果要兼容 /api/auth/auth/check-email，Kong 要怎么修改呢？'))).toBe('')
  await d.tool('read', { file_path: 'kong.yml' }); d.finish()
  expect(await d.next(human('这两个接口在 2.0 有做兼容吗'))).toBe('')
  await d.tool('read', { file_path: 'routes.py' }); d.finish()
  expect(d.model.current()?.reasoningEffort).toBe('high')
  d.end(); await Promise.resolve()
  d.start()
  await d.next(human('基于 main 给 GET /api/auth/auth/check-email 做路由兼容，新增别名'))
  await d.tool('read', { file_path: 'kong.yml' })
  expect(d.model.current()?.reasoningEffort).toBe('high')
  await d.next(human('还要修改鉴权逻辑，兼容新的签名'))
  expect(d.model.current()).toEqual(route)
  const live = driver('live')
  live.start(); await live.next(human('请适配旧客户端接口')); await live.tool('edit', { file_path: 'router.ts' })
  expect(live.model.current()?.reasoningEffort).toBe('medium')
  await plugin.dispose()
  expect(live.model.current()).toEqual(route)
  const off = driver('disabled')
  off.start(); expect(await off.next(human(request))).toBe('')
  await off.tool('read', { file_path: 'x.py' })
  expect(off.model.current()).toEqual(route)
})

it('asks a tool-free model using only bounded evidence, and applies its judgment without echoing output', async () => {
  const requests: GenerateOptions[] = []
  const { driver, calls } = await setup(undefined, async opts => {
    requests.push(opts)
    return JSON.stringify({ effort: 'medium', action: 'focus' })
  })
  const d = driver()
  d.start(); await d.next(human('给 /api/auth/auth/login 修改路由做兼容，备注：私有客户代号A TOKEN=abcdef'))
  await setImmediate()
  await d.tool('read', { file_path: 'private-token.ts' }, 'private-log'); d.finish()
  expect(await d.next()).toContain('监督建议')
  expect(calls).toEqual(['agent/max', 'agent/medium'])
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ provider: 'local', model: 'judge', reasoningEffort: 'low', tools: [], purpose: 'supervision' })
  expect(requests[0]?.sessionId).toBeUndefined()
  await d.tool('read', { file_path: 'private-token.ts' }, 'private-log'); d.finish()
  expect(await d.next()).toContain('重复查询')
  await setImmediate()
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests)).not.toMatch(/私有客户|abcdef|private-token|login|private-log/)
  expect(JSON.stringify(requests[1]?.messages)).toContain('repeat')
})

it('distinguishes identical activity on a gateway goal from a client-only goal without exposing raw inputs', async () => {
  const seen: { goal: string; recent: string[]; acceptance: string; steps: number; edits: number; reads: number; checks: number }[] = []
  const { driver } = await setup(undefined, async opts => {
    const block = opts.messages[0]?.content[0]
    if (block?.type !== 'text') throw new Error('Missing evidence')
    const data = JSON.parse(block.text)
    if (data.trigger !== 'verified') return '{"effort":"medium","action":"continue"}'
    seen.push(data)
    // Decide from the transmitted goal and observations alone, not the fixture order or session id.
    const drift = data.goal.includes('仅限客户端') && data.recent.some((s: string) => s.startsWith('修改:网关:'))
    return JSON.stringify({ effort: drift ? 'original' : 'medium', action: drift ? 'focus' : 'finish' })
  })
  for (const area of ['网关', '客户端']) {
    const d = driver(`private-${area}`)
    d.start()
    await d.next(human(`请兼容旧版接口别名，仅限${area}，目标 /api/auth/customer-123 user@example.org`))
    await setImmediate()
    await d.tool('read', { file_path: '/secret/kong/kong.yml' }, 'private source'); d.finish()
    await d.next(); await d.tool('edit', { file_path: '/secret/kong/kong.yml', new_string: 'sensitive' }); d.finish()
    await d.next(); await d.tool('bash', { command: 'pytest tests/test_kong.py', description: 'secret label' }, '5 passed, private output'); d.finish()
    await d.next(); await setImmediate()
    await d.tool('read', { file_path: 'README.md' }); d.finish()
    const prompt = await d.next()
    expect(prompt).toContain(area === '网关' ? '核对用户要求' : '回到当前问题')
    expect(d.model.current()?.reasoningEffort).toBe(area === '网关' ? 'medium' : 'max')
    d.end()
  }
  expect(seen.map(({ steps, edits, reads, checks }) => [steps, edits, reads, checks])).toEqual([[3, 1, 1, 1], [3, 1, 1, 1]])
  expect(seen[0]?.goal).toContain('仅限网关')
  expect(seen[1]?.goal).toContain('仅限客户端')
  for (const facts of seen) {
    expect(facts.recent).toEqual(['读取:网关:成功', '修改:网关:成功', '定向测试:网关:通过'])
    expect(facts.acceptance).toBe('修改后测试通过，原场景未确认')
  }
  expect(JSON.stringify(seen)).not.toMatch(/customer-123|example\\.org|auth|kong\\.yml|pytest|private|sensitive|secret/i)
})

it('keeps goal context on status requests and distinguishes failed, pending and stale verification', async () => {
  const snapshots: string[] = []
  const { driver } = await setup(undefined, async opts => {
    const block = opts.messages[0]?.content[0]
    if (block?.type === 'text') snapshots.push(block.text)
    return '{"effort":"high","action":"continue"}'
  })
  const d = driver()
  d.start(); await d.next(human('修复消息列表，只改一行')); await setImmediate()
  await d.tool('edit', { file_path: 'inbox.py' }); d.finish()
  await d.next(); await d.tool('bash', { command: 'pytest tests/test_inbox.py' }, 'moved to background job private-7'); d.finish()
  await d.next(human('进展如何')); await setImmediate()
  await d.tool('bash', { command: 'pytest tests/test_inbox.py' }, '1 failed, 3 passed'); d.finish()
  await d.next(); await setImmediate()
  await d.tool('edit', { file_path: 'inbox.py' }); d.finish()
  await d.next(human('现在是什么进度')); await setImmediate()
  expect(snapshots.map(raw => JSON.parse(raw).acceptance)).toEqual(['尚未修改', '验证进行中', '验证失败', '修改后尚未验证'])
  expect(snapshots.every(raw => JSON.parse(raw).goal.includes('消息'))).toBe(true)
  expect(snapshots.join('')).not.toMatch(/private-7|inbox\\.py|进展如何/)
})

it('does not wait for the judge or apply stale decisions after an input change', async () => {
  const pending = Promise.withResolvers<string>()
  const requests: GenerateOptions[] = []
  const { driver, calls } = await setup(undefined, async opts => {
    requests.push(opts)
    return requests.length === 1 ? pending.promise : '{"action":"continue","effort":"original"}'
  })
  const d = driver()
  d.start(); await d.next(human(request)); await d.tool('read', { file_path: 'x' }); d.finish()
  await d.next(human('现在只排查，先不要修复'))
  pending.resolve('{"action":"focus","effort":"medium"}')
  await setImmediate()
  expect(requests[0]?.signal?.aborted).toBe(true)
  expect(requests[1]?.messages[0]?.content).toEqual([expect.objectContaining({ text: expect.stringContaining('scope-change') })])
  await d.tool('read', { file_path: 'x' }); d.finish()
  expect(await d.next()).toBe('')
  expect(calls).toEqual(['agent/max', 'agent/max', 'agent/max'])
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair)
    .toMatchObject({ supervisorCalls: 2, supervisorFailures: 0, supervisorAdvice: 1 })
})

it('limits assessments in a Worker, omits quoted history and never lets the model override a sensitive scope', async () => {
  const requests: GenerateOptions[] = []
  const { driver } = await setup(undefined, async opts => {
    requests.push(opts)
    return '{"action":"finish","effort":"medium"}'
  })
  const { sessionId } = await host.acceptedTicket(feishu('supervise1', '修复支付事务'))
  const d = driver(sessionId)
  d.start()
  for (let i = 0; i < 7; i++) {
    const payload = JSON.stringify({ trigger_id: 'trigger', text: `修复支付事务 ${i}`, historical_memory: 'confidential' })
    const notes = await d.next(createUserMessage({ source: { kind: 'dsh-superagent', form: 'relay' },
      content: [{ type: 'text', text: payload }] }))
    expect(notes).not.toContain('监督建议')
    await setImmediate()
    await d.tool('read', { file_path: `transactions-${i}` }); d.finish()
    expect(d.model.current()).toEqual(route)
  }
  d.end()
  expect(requests).toHaveLength(4)
  expect(JSON.stringify(requests)).not.toMatch(/confidential|支付事务|transactions-/)
})

it('drops a timed-out model verdict without slowing or failing the main request', async () => {
  const timer = new AbortController()
  const { driver } = await setup(undefined, async options => {
    const pending = Promise.withResolvers<string>()
    options.signal!.addEventListener('abort', () => pending.reject(new Error('cancelled')), { once: true })
    return pending.promise
  })
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  try {
    const d = driver()
    d.start(); await d.next(human(request)); await setImmediate()
    timer.abort(); await setImmediate()
    await d.tool('read', { file_path: 'login.ts' }); d.finish()
    expect(d.model.current()?.reasoningEffort).toBe('medium')
    d.end()
    expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair)
      .toMatchObject({ supervisorFailures: 1, supervisorAdvice: 0, supervisorErrors: [{ trigger: 'request', reason: 'timeout' }] })
  } finally { timeout.mockRestore() }
})

it('records a deadline even if the adapter has not returned by turn end, but not a cancelled call', async () => {
  const timer = new AbortController(), pending = Promise.withResolvers<string>()
  const { driver } = await setup(undefined, () => pending.promise)
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  try {
    const d = driver()
    d.start(); await d.next(human('看看这里')); d.finish(); d.end('aborted')
    d.start(); await d.next(human('再看看')); timer.abort(); d.finish(); d.end()
    pending.resolve('{"action":"focus","effort":"medium"}')
    await setImmediate()
    const rows = host.runtime.optimization.records().items.filter(r => r.kind === 'repair-turn')
    expect(rows.find(r => r.status === 'aborted')?.repair?.supervisorFailures).toBe(0)
    expect(rows.find(r => r.status === 'completed')?.repair).toMatchObject({
      supervisorFailures: 1, supervisorAdvice: 0, supervisorErrors: [{ trigger: 'request', reason: 'timeout' }],
    })
  } finally { timeout.mockRestore() }
})

it('preserves per-call causes in the records API without provider messages, arbitrary codes or model output', async () => {
  let call = 0
  const { driver } = await setup(undefined, async () => {
    switch (++call) {
      case 1: throw new LlmError('private connection details', 'TRANSPORT')
      case 2: return [{ type: 'finish', reason: { kind: 'error',
        failure: { code: 'private-provider-code', status: 429, message: 'private credential' } } }]
      case 3: return 'not JSON: private response'
      default: return '{"action":"private","effort":"high"}'
    }
  })
  const d = driver()
  d.start()
  for (let n = 0; n < 4; n++) {
    await d.next(human(`private input ${n}`)); await setImmediate(); d.finish()
  }
  d.end()
  const records = (await host.api('GET', 'optimization/records')).body.items as { kind: string; repair?: unknown }[]
  const record = records.find(r => r.kind === 'repair-turn')
  expect(record?.repair).toMatchObject({ supervisorCalls: 4, supervisorFailures: 4, supervisorAdvice: 0 })
  expect(record?.repair).toHaveProperty('supervisorErrors', [
    { trigger: 'request', reason: 'network', code: 'TRANSPORT' },
    { trigger: 'scope-change', reason: 'rate-limited', status: 429 },
    { trigger: 'scope-change', reason: 'invalid-json' },
    { trigger: 'scope-change', reason: 'invalid-verdict' },
  ])
  expect(JSON.stringify(record)).not.toContain('private')
})

it('distinguishes incomplete, truncated, oversized and tool-bearing responses without treating them as advice', async () => {
  const responses: StreamChunk[][] = [
    [{ type: 'text-delta', index: 0, text: '{"action":"focus","effort":"high"}' }],
    [{ type: 'finish', reason: { kind: 'max-tokens' } }],
    [{ type: 'text-delta', index: 0, text: 'x'.repeat(2049) }],
    [{ type: 'block-start', index: 0, blockType: 'tool-call' }],
  ]
  const { driver } = await setup(undefined, async () => responses.shift()!)
  const d = driver()
  d.start()
  for (let n = 0; n < 4; n++) {
    await d.next(human('看看这里')); await setImmediate(); d.finish()
  }
  d.end()
  const repair = host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair
  expect(repair?.supervisorErrors?.map(e => e.reason)).toEqual(['incomplete-stream', 'max-tokens', 'response-too-large', 'unexpected-tool-call'])
  expect(repair?.supervisorAdvice).toBe(0)
})

it('retains high effort for model-identified risk, and never takes permission from a decision', async () => {
  const { driver } = await setup(undefined, async () => '{"action":"continue","effort":"original"}')
  const d = driver()
  d.start(); await d.next(human(request)); await setImmediate()
  await d.tool('read', { file_path: 'x' })
  expect(d.model.current()).toEqual(route)
})

it('falls back to local checks on invalid model output and keeps telemetry payload-free', async () => {
  const { driver } = await setup(undefined, async () => '{"action":"finish","effort":"medium","text":"unsafe text"}')
  const d = driver()
  d.start(); await d.next(human(request)); await setImmediate()
  await d.tool('edit', { file_path: 'x' }); d.finish()
  expect(await d.next()).not.toContain('unsafe')
  expect(d.model.current()?.reasoningEffort).toBe('medium')
  d.finish(); d.end()
  const record = host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')
  expect(record?.repair).toMatchObject({ supervisorCalls: 1, supervisorFailures: 1,
    supervisorErrors: [{ trigger: 'request', reason: 'invalid-verdict' }] })
  expect(JSON.stringify(record)).not.toContain('unsafe')
})

it('nudges toward original acceptance after a narrow check but keeps an explicitly required full suite', async () => {
  const { driver } = await setup(undefined, async () => '{"action":"finish","effort":"medium"}')
  for (const full of [false, true]) {
    const d = driver('scope-' + full)
    d.start(); await d.next(human(request + (full ? '；必须运行全量测试' : '')))
    await d.tool('edit', { file_path: 'setting.py' }); d.finish(); await d.next()
    await d.tool('bash', { command: 'pytest tests/test_setting.py' }, '5 passed'); d.finish()
    await setImmediate()
    const prompt = await d.next()
    expect(prompt).toContain('原始')
    expect(prompt.includes('整套')).toBe(!full)
  }
})

it('uses the prior diagnosis on a follow-up, lowers subsequent real requests, and restores the original selection', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  d.start()
  expect(await d.next(human('查一下为什么会显示已删除材料'))).toBe('')
  d.emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '查询函数少了 `status == 0` 条件。' }] } })
  d.finish(); d.end(); d.start()
  await d.next(human('帮我基于 main 分支来修复这个问题'))
  await d.tool('bash', { command: 'git merge-base HEAD main; sed -n 1,10p services/work/alembic/versions/step.py' }); d.finish()
  await d.next(); await d.tool('edit', { file_path: 'catalog.py' }); d.finish()
  await d.next(); await d.tool('bash', { command: 'pytest test_catalog.py' }, '1 failed, 4 passed', true); d.finish()
  await d.next(); d.end()
  expect(calls).toEqual(['agent/max', 'agent/max', 'agent/medium', 'agent/medium', 'agent/max'])
  expect(d.model.current()).toEqual(route)
})

it('supervises a Worker without a repair keyword, ignoring quoted context and preserving manual changes', async () => {
  const requests: GenerateOptions[] = []
  const { driver } = await setup(['low', 'high', 'max'], async opts => {
    requests.push(opts)
    return '{"action":"continue","effort":"medium"}'
  })
  const { sessionId, ticket } = await host.acceptedTicket(feishu('converge1', request))
  const d = driver(sessionId)
  d.start()
  const relay = (payload: object) => createUserMessage({ source: { kind: 'dsh-superagent', form: 'relay' },
    content: [{ type: 'text', text: JSON.stringify(payload) }] })
  await d.next(relay({ trigger: { text: '看看这个页面' }, historical_memory: '数据库迁移' }))
  await setImmediate()
  await d.tool('read', { file_path: 'x.py' }); d.finish()
  await d.next(relay({ context: true, trigger_id: 'context', text: '数据库迁移' }))
  await setImmediate()
  expect(requests).toHaveLength(1)
  expect(JSON.stringify(requests[0]?.messages)).toContain('客户端')
  expect(JSON.stringify(requests[0]?.messages)).not.toMatch(/数据库|迁移|看看/)
  expect(d.model.current()?.reasoningEffort).toBe('high')
  d.model.select({ ...route, model: 'manual' })
  await d.tool('edit', { file_path: 'x.py' }); d.end('aborted'); await Promise.resolve()
  expect(d.model.current()?.model).toBe('manual')
  expect(host.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
  expect(host.runtime.optimization.records().items).toContainEqual(expect.objectContaining({
    kind: 'repair-turn', component: 'worker', repair: expect.objectContaining({ supervisorCalls: 1 }),
  }))
})

it.each([
  ['approvalWaitMs', 42_744_432],
  ['questionWaitMs', 893_054],
  ['jobOutputWaitMs', 360_038],
] as const)('pauses the stall clock for %s, retaining the active time on both sides', async (metric, wait) => {
  const triggers: string[] = []
  const { driver } = await setup(undefined, async opts => {
    const block = opts.messages[0]?.content[0]
    if (block?.type === 'text') triggers.push(JSON.parse(block.text).trigger)
    return '{"action":"continue","effort":"original"}'
  })
  const d = driver()
  d.advance(-wait)
  d.start(); await d.next(human('看看这里')); await setImmediate()
  d.advance(166_000)
  if (metric === 'approvalWaitMs') {
    d.emit('approval/asked', { id: 'private-id', toolName: 'bash', reason: 'private reason' })
    d.advance(wait)
    d.emit('approval/decided', { id: 'private-id', outcome: 'allowed-once' })
  } else if (metric === 'questionWaitMs') {
    const answered = await d.tool('ask_user_question', { questions: [{ id: 'private-id', question: 'private question' }] },
      'private answer', false, wait)
    d.emit('tool/result', answered)
  } else {
    const result = await d.tool('job_output', { job_id: 'private-id', wait: true, timeout_ms: 360_000 },
      'private output, still running', false, wait)
    d.emit('tool/result', result)
  }
  d.advance(3_000); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  d.advance(10_999); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  await setImmediate()
  expect(triggers).toEqual(['request'])
  d.advance(1); d.finish()
  expect(await d.next()).toContain('3 分钟')
  await setImmediate()
  expect(triggers).toEqual(['request', 'stalled'])
  d.finish(); d.end()
  const record = host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')
  expect(record).toMatchObject({ durationMs: wait + 180_000, repair: { [metric]: wait, reminders: 1 } })
  expect(JSON.stringify(record)).not.toContain('private')
})

it('counts nonblocking job reads as active time and stops subtracting when a wait returns early', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('看看这里'))
  d.advance(179_000)
  await d.tool('job_output', { job_id: 'job', wait: true }, 'still running', false, 15_000)
  await d.tool('job_output', { job_id: 'job', wait: true, timeout_ms: 60_000 }, 'cancelled', true, 3_000)
  await d.tool('job_output', { job_id: 'job', wait: false }, '', false, 500)
  d.finish(); expect(await d.next()).not.toContain('3 分钟')
  await d.tool('job_output', { job_id: 'job', timeout_ms: 60_000 }, '', false, 500)
  d.finish(); expect(await d.next()).toContain('3 分钟')
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn'))
    .toMatchObject({ durationMs: 198_000, repair: { jobOutputWaitMs: 18_000 } })
})

it('merges concurrent job waits with approval and question waits without pausing for unrelated results', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('看看这里')); d.advance(120_000)
  const start = (callId: string) => d.emit('tool/call', { turn: 1, step: 1, callId, name: 'job_output',
    arguments: JSON.stringify({ job_id: 'job', wait: true }) })
  const finish = (toolCallId: string) => d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId, content: [] } })
  d.emit('approval/asked', { id: 'a' }); d.advance(5_000)
  start('a'); d.advance(5_000)
  d.emit('approval/decided', { id: 'a', outcome: 'allowed-once' })
  start('b'); d.advance(5_000)
  finish('a'); d.advance(5_000)
  await d.tool('ask_user_question', { questions: [] }, '', false, 5_000)
  d.advance(5_000); finish('b')
  d.advance(59_999); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  d.advance(1); d.finish()
  expect(await d.next()).toContain('3 分钟')
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn'))
    .toMatchObject({ durationMs: 210_000, repair: { jobOutputWaitMs: 25_000, approvalWaitMs: 10_000, questionWaitMs: 5_000 } })
})

it('subtracts the union of concurrent approvals, not their sum, including rejected or cancelled requests', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('看看这里'))
  d.advance(120_000)
  d.emit('approval/asked', { id: 'one' }); d.advance(20_000)
  d.emit('approval/asked', { id: 'two' }); d.advance(20_000)
  d.emit('approval/decided', { id: 'one', outcome: 'rejected' }); d.advance(20_000)
  d.emit('approval/decided', { id: 'two', outcome: 'cancelled' })
  d.advance(59_999); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  d.advance(1); d.finish()
  expect(await d.next()).toContain('3 分钟')
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair?.approvalWaitMs).toBe(60_000)
})

it('pauses once across overlapping questions and approval, ending on error or a timed pending result', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('看看这里')); d.advance(120_000)
  const ask = (callId: string) => d.emit('tool/call', { turn: 1, step: 1, callId, name: 'ask_user_question', arguments: '{}' })
  const answer = (toolCallId: string, isError: boolean) => d.emit('tool/result', { turn: 1, step: 1,
    message: { toolCallId, isError, content: [{ type: 'text', text: isError ? 'cancelled' : '{"pending":true}' }] } })
  ask('one'); d.advance(10_000)
  ask('two'); d.advance(10_000)
  answer('one', true); d.advance(10_000)
  d.emit('approval/asked', { id: 'two' }); d.advance(10_000)
  answer('two', false); d.advance(10_000)
  d.emit('approval/decided', { id: 'two', outcome: 'allowed-once' })
  d.advance(59_999); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  d.advance(1); d.finish()
  expect(await d.next()).toContain('3 分钟')
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn'))
    .toMatchObject({ durationMs: 230_000, repair: { questionWaitMs: 40_000, approvalWaitMs: 20_000 } })
})

it.each([
  ['ask_user_question', 'questionWaitMs'],
  ['job_output', 'jobOutputWaitMs'],
] as const)('excludes only the nested %s wait, not the outer program or other tool results', async (name, metric) => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('看看这里'))
  d.emit('tool/call', { turn: 1, step: 1, name: 'run_code', callId: 'root', arguments: '{}' })
  d.advance(120_000)
  const nested = { subCallId: 'root:ptc:1', name, arguments: name === 'job_output' ? { job_id: 'job', wait: true } : {} }
  d.emit('tool/ptc-dispatch-start', nested); d.advance(10_000)
  d.emit('tool/ptc-dispatch', { subCallId: 'root:ptc:2', name: 'read' }); d.advance(15_000)
  d.emit('tool/ptc-dispatch', { ...nested, isError: false })
  const poll = { subCallId: 'root:ptc:3', name: 'job_output', arguments: { job_id: 'job', wait: false } }
  d.emit('tool/ptc-dispatch-start', poll); d.advance(500)
  d.emit('tool/ptc-dispatch', { ...poll, isError: false })
  d.advance(59_499)
  d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'root', content: [] } })
  d.finish(); expect(await d.next()).not.toContain('3 分钟')
  d.advance(1); d.finish()
  expect(await d.next()).toContain('3 分钟')
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair?.[metric]).toBe(25_000)
})

it('subtracts only the part after the latest progress when another tool completes during approval', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('看看这里'))
  d.emit('approval/asked', { id: 'one' }); d.advance(45_000)
  await d.tool('edit', { file_path: 'local.ts' }); d.advance(5_000)
  d.emit('approval/decided', { id: 'one', outcome: 'unavailable' })
  d.advance(179_999); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  d.advance(1); d.finish()
  expect(await d.next()).toContain('3 分钟')
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair?.approvalWaitMs).toBe(50_000)
})

it('checks prolonged read-only work for repetition and lack of progress without pushing changes or lowering effort', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('只读，看看这个方案'))
  for (let step = 1; step <= 10; step++) {
    await d.tool('read', { file_path: 'design.md' })
    d.advance(18_000); d.finish()
    const prompt = await d.next()
    expect(prompt.includes('重复查询')).toBe(step === 2)
    expect(prompt.includes('10 步')).toBe(step === 10)
    expect(prompt.includes('3 分钟')).toBe(step === 10)
    expect(prompt).not.toMatch(/修复|修改|编辑/)
    expect(d.model.current()).toEqual(route)
  }
  d.finish(); d.end()
  expect(host.runtime.optimization.records().items.find(r => r.kind === 'repair-turn')?.repair)
    .toMatchObject({ supervisorCalls: 0, reminders: 3, reducedSteps: 0 })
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
    expect(prompt.includes('10 步')).toBe(step === 10)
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

it('does not count availability probes or let help text verify an edit', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human(request))
  await d.tool('edit', { file_path: 'catalog.py' })
  await d.tool('bash', { command: 'python -m pytest --version' }, "No module named 'pytest'\n[exit code: 1]")
  await d.tool('bash', { command: 'pytest --help' }, 'Example: 12 passed')
  await d.tool('bash', { command: 'pytest --collect-only -q' }, '2 tests collected')
  d.finish()
  expect(await d.next()).not.toContain('定向验证已通过')
  await d.tool('bash', { command: 'pytest --version; pytest -v tests/test_catalog.py' }, '12 passed')
  d.finish()
  expect(await d.next()).toContain('定向验证已通过')
  d.end()
  expect(host.runtime.optimization.records().items.find(row => row.kind === 'repair-turn')?.repair?.checks).toBe(1)
})

it('withholds supervisor pass reminders until the last named pytest failure has been rerun', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human(request))
  await d.tool('edit', { file_path: 'lib.py' })
  await d.tool('bash', { command: 'pytest -q tests' }, 'FAILED t.py::test_a\nFAILED t.py::test_b\n2 failed')
  await d.tool('bash', { command: 'pytest t.py::test_b' }, '1 passed'); d.finish()
  expect(await d.next()).not.toContain('定向验证已通过')
  await d.tool('bash', { command: 'pytest t.py::test_a' }, '1 passed'); d.finish()
  expect(await d.next()).toContain('定向验证已通过')
  d.end()
})
it('uses real test output after job settlement, redacts wrapper details and notices continued progress', async () => {
  const seen: { trigger: string; checks: number; checked: boolean; recent: string[] }[] = []
  const { driver } = await setup(undefined, async options => {
    const block = options.messages[0]!.content[0]!
    if (block.type !== 'text') throw new Error('Missing evidence')
    seen.push(JSON.parse(block.text))
    return '{"effort":"original","action":"continue"}'
  })
  const d = driver()
  d.start(); await d.next(human(request)); await setImmediate()
  await d.tool('edit', { file_path: 'parser.py' }); d.finish()
  await d.next()
  const command = 'env PYTHONPATH=/private-repo API_TOKEN=private-key "$PYTHON" -m pytest tests/test_parser.py -q'
  d.emit('tool/call', { turn: 1, step: 2, name: 'bash', arguments: JSON.stringify({ command }), callId: 'test' })
  d.emit('job/registered', { owner: 'ordinary', jobId: 'visible', toolCall: { callId: 'test' } })
  d.advance(181_000)
  d.emit('job/settled', { owner: 'ordinary', jobId: 'visible', status: 'completed', detail: 'exit code: 0' })
  d.emit('tool/result', { turn: 1, step: 2, message: { toolCallId: 'test', content: [{ type: 'text', text: '10 passed' }] } })
  d.finish()
  expect(await d.next()).toContain('定向验证已通过')
  await setImmediate()
  expect(seen.at(-1)).toMatchObject({ trigger: 'verified', checks: 1, checked: true })
  expect(JSON.stringify(seen)).not.toMatch(/private-key|private-repo|test_parser|API_TOKEN/)
  expect(seen.some(row => row.trigger === 'stalled')).toBe(false)
  d.end()
})

it('credits distinct successful database targets and writes, not polling, descriptions or failed receipts', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('核对开发和测试数据库'))
  const read = { resource: 'one', mode: 'read', sql: 'SELECT count(*) FROM a' }
  const result = '{"ok":true,"mode":"read","committed":false,"rows":[["3"]]}'
  for (const args of [read, { ...read, resource: 'two' }, { ...read, sql: 'SELECT count(*) FROM b' }]) {
    await d.tool('remote_ops_resource_sql', args, result, false, 120_000); d.finish()
    expect(await d.next()).not.toContain('3 分钟')
  }
  await d.tool('remote_ops_resource_sql', { ...read, mode: 'write' }, '{"ok":true,"mode":"write","committed":true}', false, 120_000)
  d.finish(); expect(await d.next()).not.toContain('3 分钟')
  await d.tool('remote_ops_resource_sql', { ...read, description: 'retry' }, result, false, 95_000)
  await d.tool('remote_ops_resource_read', { path: '/x' }, '{"ok":false}', false, 90_000)
  d.finish(); expect(await d.next()).toContain('3 分钟')
  d.end()
})

it('requires backup evidence, not a progress message or a repeated digest, to reset the stall clock', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('备份数据库并核对'))
  const command = 'set -e\ndocker exec db pg_dump app > snapshot.sql\nsha256sum snapshot.sql'
  const digest = 'ab'.repeat(32) + '  snapshot.sql'
  await d.tool('bash', { command: 'set -e\nremote "docker exec db pg_dump -Fc app > backup.dump"\nremote "shasum backup.dump"' },
    'backup_hash=' + 'cd'.repeat(20), false, 181_000)
  d.finish(); expect(await d.next()).not.toContain('3 分钟')
  await d.tool('bash', { command }, digest, false, 181_000)
  d.finish(); expect(await d.next()).not.toContain('3 分钟')
  await d.tool('bash', { command: command + '\necho done' }, digest, false, 100_000)
  await d.tool('bash', { command: 'echo "docker exec db pg_dump -Fc app > backup.dump"; echo sha256sum' }, 'de'.repeat(32), false, 40_000)
  await d.tool('bash', { command: command.replaceAll('snapshot', 'other') }, 'backup started', false, 41_000)
  d.finish(); expect(await d.next()).toContain('3 分钟')
  d.end()
})

it('credits a delivered background push once, but not failed commands, repeated probes or polling', async () => {
  const { driver } = await setup()
  const d = driver()
  d.start(); await d.next(human('检查一下进展'))
  await d.tool('bash', { command: 'git -C repo push origin main' }, 'moved to background job publish', false, 1000, 'publish')
  d.advance(155_000)
  d.emit('job/settled', { owner: 'ordinary', jobId: 'publish', status: 'completed', detail: 'exit code: 0' })
  d.advance(30_000); d.finish()
  expect(await d.next()).not.toContain('3 分钟')
  await d.tool('remote_ops_inspect', { host: 'test' }, 'ready')
  d.advance(100_000)
  await d.tool('remote_ops_inspect', { host: 'test' }, 'ready')
  await d.tool('bash', { command: 'git status' }, 'clean')
  await d.tool('bash', { command: 'git merge next' }, '[exit code: 1]', false, 81_000)
  d.finish()
  expect(await d.next()).toContain('3 分钟')
  d.end()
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
    await d.next(human(text))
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
    ['Ran 12 tests in 0.206s\n\nOK', true, false],
    ['Ran 0 tests in 0.001s\n\nOK', false, false],
    ['Ran 43 tests in 0.6s\nFAILED (failures=1)\nRan 5 tests in 0.1s\nOK', false, true],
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

it.each(['先不要修改，只排查原因', '不要现在修复，先说原因'])('keeps tracking activity but stops edit guidance and downshifts after: %s', async steer => {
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
  expect(records).toHaveLength(2)
  expect(records.find(r => r.repair?.firstEditMs !== undefined)?.repair)
    .toMatchObject({ firstEditMs: 35, investigationSteps: 1, checks: 1 })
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
