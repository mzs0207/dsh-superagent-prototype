import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent, type CreateAgentOptions, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, LlmAdapter, LlmRuntime, ReasoningEffortId, ToolCallId, type GenerateOptions, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { foldSubagentDescriptor, type SubagentActivationSpec, type SubagentProvider, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, expect, it, vi } from 'vitest'
import * as advisor from '../src/advisor/index.ts'
import { scopedTarget } from '../src/advisor/paths.ts'
import { installConvergence } from '../src/supervisor/convergence.ts'
import { Store } from '../src/app/store.ts'
import { OptimizationLedger } from '../src/app/optimization.ts'
import { HealthBoard } from '../src/infra/health.ts'

const executor = { provider: 'test', model: 'small' }, expert = { provider: 'test', model: 'large' }
const takeover = JSON.stringify({ action: 'takeover', advice: '修正空输入分支，再跑原用例。' })
const guide = JSON.stringify({ action: 'guide', advice: '先验证空输入。' })
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

async function setup(answer: string | string[] = guide, options = { advisor: expert }, workspace?: string) {
  const ctx = new Context()
  contexts.push(ctx)
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  const tools = new ToolRuntime(ctx), llm = new LlmRuntime(ctx)
  const calls: GenerateOptions[] = [], activations: SubagentActivationSpec[] = []
  const intents: GenerateOptions[] = []
  let intentReply: (request: GenerateOptions) => string | StreamChunk[] | Promise<string> = () => '{"needsPlan":false}'
  const agents = new Map<string, Agent>()
  const journals: Session[] = []
  ctx.reflect.provide('agents', {
    get: (id: string) => agents.get(id),
    async create(options: CreateAgentOptions) {
      const child = driver(options.sessionId, expert, options.meta?.parentSession).agent
      const session = child.session
      journals.push(session)
      await options.setup!(child.ctx, child)
      await agentEvents(ctx, child).serial('agent/created', { source: 'startup' })
      let work: Promise<void>
      Object.assign(child, {
        followup() {
          session.append('turn/start', { turn: 1 })
          session.append('step/start', { turn: 1, step: 1 })
          work = childRun(child).then(result => {
            session.append('assistant/message', { turn: 1, step: 1, stream: [],
              usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 7, reasoningTokens: 2 },
              message: createAssistantMessage({ content: [...result.output], source: expert }) }, { surfaceOp: 'append' })
            session.append('step/end', { turn: 1, step: 1 })
            session.append('turn/end', { turn: 1, reason: result.stopReason === 'completed' ? { kind: 'completed' } :
              { kind: 'aborted', reason: { kind: 'parent' } } })
          })
        },
        whenIdle: () => work,
      })
      return { agent: child, async dispose() {
        await dispose()
        await work
        agents.delete(child.id)
        await child.ctx.fiber.dispose()
      } }
    },
  })
  class Adapter extends LlmAdapter {
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: ReasoningEffortId('low'), name: 'Low' }] } }
    }
    async *stream(request: GenerateOptions): AsyncGenerator<StreamChunk> {
      const intent = request.purpose === 'advisor-intent'
      if (intent) intents.push(request)
      else calls.push(request)
      const response = typeof answer === 'string' ? answer : answer[calls.length - 1]!
      const text = intent ? await intentReply(request) : response
      if (typeof text !== 'string') { yield* text; return }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 3, cacheWriteTokens: 8, totalTokens: 15 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  llm.registerAdapter(['test'], new Adapter())
  let cwd = workspace ?? '/workspace'
  ctx.reflect.provide('workingDirectory', { get: () => cwd, set: async () => cwd })
  ctx.reflect.provide('fs', workspace ? {
    resolve: (file: string, options?: { cwd?: string }) => realpath(isAbsolute(file) ? file : `${options?.cwd ?? workspace}${sep}${file}`),
    processPath: (path: string) => path,
    contains: (root: string, file: string) => file === root || file.startsWith(root + sep),
    lstat: async (file: string) => {
      const stat = lstatSync(file, { throwIfNoEntry: false })
      return stat && { type: stat.isFile() ? 'file' : 'other' }
    },
    readBytes: (file: string) => readFile(file),
  } : {
    resolve: async (path: string) => path, contains: (_root: string, path: string) => !path.startsWith('../'),
    processPath: (path: string) => `/workspace/${path}`, stat: async () => undefined,
  })
  const executed: string[] = []
  for (const name of ['subagent', 'read', 'edit', 'write', 'glob', 'bash', 'pwsh', 'todo_write', 'remote_ops_resource_write',
    'remote_ops_resource_sql', 'remote_ops_resource_exec', 'remote_ops_resource_query', 'remote_ops_resource_ssh_write']) tools.register({ name, description: name,
    parameters: { type: 'object' }, output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => { executed.push(name); return 'ok' } })
  const completed: SubagentResult = { stopReason: 'completed', output: [{ type: 'text', text: '已处理边界。' }] }
  let childRun: (child: Agent) => Promise<SubagentResult> = async () => completed
  const dispose = vi.fn(async () => {})
  const providers = new Map<string, SubagentProvider>()
  ctx.reflect.provide('subagents', {
    resolveMaxDepth: () => 1,
    registerProvider(provider: SubagentProvider) {
      providers.set(provider.name, provider)
      return () => providers.delete(provider.name)
    },
    async startActivation(spec: SubagentActivationSpec) {
      activations.push(spec)
      const run = await providers.get(spec.provider)!.start!({ ...spec, cwd: '/workspace' })
      let released: Promise<void> | undefined
      const release = () => released ??= run.dispose()
      return { childId: run.id, result: run.result.finally(release), dispose: release }
    },
  })
  const plugin = ctx.plugin(advisor, options)
  await plugin
  function driver(id = 'ordinary', route: ModelSelection = executor, parent?: string) {
    const session = Session.create(SessionId(id), [], parent ? { ...Session.create(SessionId(id)).header,
      parentSession: SessionId(parent), origin: 'subagent' } : undefined)
    const steering: UserMessage[] = []
    const agent = { id: session.id, session, model: { current: () => route }, options: {},
      steer: (message: UserMessage) => { steering.push(message) } } as Agent
    Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
    agents.set(id, agent)
    const events = agentEvents(ctx, agent)
    const signal = new AbortController().signal
    let turn = 0, step = 0, seq = 0, time = 1000
    const emit = (type: string, data: object) => ctx.emit('session/event', session, { type, time, data, seq: ++seq } as never)
    function input(text: string, relay = false) {
      const message = createUserMessage({ content: [{ type: 'text', text }], source: relay
        ? { kind: 'dsh-superagent', form: 'relay' } : { kind: 'user' } })
      events.emit('agent/inbox/inserted', { message })
      events.emit('agent/inbox/claimed', { message, turn })
      return message
    }
    function start(text = '修正空输入', relay = false) {
      step = 0
      emit('turn/start', { turn: ++turn })
      return next(input(text, relay))
    }
    async function next(message?: UserMessage) {
      const messages = message ? [message] : []
      const decision = await events.waterfall('agent/pre-step', { turn, step: ++step, signal, messages, modelSelection: route },
        async () => ({ kind: 'enter' as const, messages }))
      if (decision.kind !== 'enter') throw new Error('unexpected step rejection')
      emit('step/start', { turn, step })
      // A real executor makes an asynchronous model request before it dispatches any tools.
      await new Promise<void>(done => setImmediate(done))
      return decision.messages.filter(item => item !== message).flatMap(item => item.content.map(block => block.type === 'text' ? block.text : '')).join('')
    }
    async function invoke(name: string, args: object) {
      const callId = ToolCallId(`call-${seq}`)
      emit('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
      const pipeline = new ToolExecutionPipeline(ctx)
      const prepared = await pipeline.prepare({ agent, name, arguments: args, callId, signal })
      const { result } = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      emit('tool/result', { turn, step, error: result.error?.info, message: { toolCallId: callId, content: result.content, isError: result.isError } })
      return result
    }
    const stop = () => events.serial('agent/turn-stopping', { turn, signal })
    const end = () => emit('turn/end', { turn, reason: { kind: 'completed' } })
    function tool(name: string, args: object, text = '', failure: boolean | { name: string; code: string } = false, ms = 0) {
      const callId = `call-${seq}`
      emit('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
      time += ms
      emit('tool/result', { turn, step, message: { toolCallId: callId, content: [{ type: 'text', text }], isError: !!failure },
        ...(typeof failure === 'object' ? { error: failure } : {}) })
      emit('step/end', { turn, step })
    }
    async function ask(question = '该如何处理空输入？', files?: string[], brief?: { tried: string; ruledOut: string }) {
      const set = await tools.resolve({ agent, signal, modelSelection: route })
      try {
        return await tools.executable('ask_advisor', agent, set)?.execute({ question, files, ...brief }, { agent, signal, toolSet: set } as ToolRunContext)
      } finally { set.dispose() }
    }
    const edit = (file_path = 'src/parse.ts') => tool('edit', { file_path, old_string: 'return x', new_string: 'return x.trim()' })
    const check = (result = 'FAIL parse > empty input\n1 failed') => tool('bash', { command: 'pnpm test parse.spec.ts' }, result)
    return { start, input, next, emit, tool, edit, check, ask, agent, invoke, stop, end, steering,
      switchTo: (model: ModelSelection) => { route = model; emit('model/selection', model) } }
  }
  return { ctx, tools, calls, intents, activations, journals, plugin, driver, dispose, completed, executed,
    onIntent: (fn: typeof intentReply) => { intentReply = fn },
    moveTo: (path: string) => { cwd = path },
    onChild: (fn: typeof childRun) => { childRun = fn } }
}

it('spends no advisor calls on simple work, unconfigured advisors, router, subagents or the advisor itself', async () => {
  const { driver, calls, intents } = await setup()
  const simple = driver()
  await simple.start('修正文案'); simple.edit(); await simple.next(); simple.check('1 passed'); await simple.next()
  simple.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (const d of [driver('orchestrator-test'), driver('child', executor, 'ordinary'), driver('another', expert)]) {
    await d.start('@advisor 复核'); expect(await d.ask()).toBeUndefined()
  }
  expect(calls).toHaveLength(0)
  const disabled = await setup(guide, { advisor: { provider: '', model: '' } })
  const d = disabled.driver(); await d.start('@advisor 检查'); expect(await d.ask()).toBeUndefined()
  expect(disabled.calls).toHaveLength(0)
  expect(disabled.intents).toHaveLength(0)
  expect(intents).toHaveLength(1)
})

it('uses any existing session selection and skips the advisor only on an exact provider and model match', async () => {
  const { driver, calls } = await setup()
  const selected = { provider: 'another', model: expert.model }
  const d = driver('preexisting', selected)
  expect(await d.start('@advisor 看下这个决策')).toContain('先验证空输入')
  expect(d.agent.model.current()).toEqual(selected)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject(expert)
})

it('consults on demand with a bounded task and relevant code, not prior history, private keys or tool transcripts', async () => {
  const { driver, calls, activations } = await setup()
  const d = driver()
  await d.start('修正解析器\nAPI_KEY=not-for-review\n' + 'a'.repeat(30_000))
  d.tool('bash', { command: 'env' }, 'SECRET-TEXT-OUT'); d.edit(); await d.next()
  expect(JSON.stringify(await d.ask())).toContain('先验证空输入')
  expect(calls[0]).toMatchObject({ ...expert, tools: [], purpose: 'advisor' })
  const payload = JSON.stringify(calls[0]!.messages)
  expect(payload).toContain('修正解析器'); expect(payload).toContain('x.trim()')
  expect(payload).not.toMatch(/not-for-review|SECRET-TEXT-OUT/); expect(payload.length).toBeLessThan(8000)
  expect(activations).toHaveLength(0)
  await d.ask(); await d.ask(); expect(calls).toHaveLength(2)
})

it('separates worker requests from memory, notices, and user-approval and background wait time', async () => {
  const { calls, driver } = await setup()
  const d = driver('worker-17')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'a', text: '检查日志' }, historical_memory: 'not-an-instruction' }), true)
  d.tool('job_output', { wait: true }, '', false, 200_000); await d.next()
  d.tool('ask_user_question', {}, '', false, 200_000); await d.next()
  expect(calls).toHaveLength(0)
  d.tool('read', { file_path: 'file.ts' }, 'result', false, 185_000)
  expect(await d.next()).toContain('先验证空输入')
  expect(JSON.stringify(calls[0]?.messages)).toContain('检查日志')
  expect(JSON.stringify(calls[0]?.messages)).not.toContain('not-an-instruction')
})

it('recognizes a manual Worker assignment without forwarding unrelated ticket context', async () => {
  const { driver, calls } = await setup()
  const d = driver('worker-42')
  await d.start(JSON.stringify({ ticket_id: '42', assignment: '@advisor 检查参数', historical_memory: 'private' }), true)
  expect(calls).toHaveLength(1)
  expect(JSON.stringify(calls[0]!.messages)).toContain('检查参数')
  expect(JSON.stringify(calls[0]!.messages)).not.toContain('private')
})

const plan = JSON.stringify({ goal: '保留解析行为', files: ['src/parse.ts'], steps: ['拆出校验', '复用解析器'],
  constraints: ['不改变返回值'], checks: ['空输入仍返回空串'] })

it('uses a bounded tool-free Luna verdict rather than keyword matches for planning', async () => {
  const { driver, calls, intents, onIntent } = await setup(plan)
  for (const task of ['帮我查一下服务部署在哪，给个文档链接', '为什么这个接口没有权限？', '查看生产环境的部署地址',
    '只读，排查鉴权失败的原因', '只查权限，不要修改', '查询迁移状态', 'Where is the production deployment?', 'Check the current auth configuration']) {
    const d = driver(task)
    await d.start(task)
  }
  const worker = driver('worker-lookup')
  await worker.start(JSON.stringify({ trigger: { trigger_id: 'r', text: '查询生产环境配置' } }), true)
  expect(calls).toHaveLength(0)
  expect(intents[0]).toMatchObject({ provider: 'test', model: 'gpt-6-luna', reasoningEffort: 'low', tools: [], purpose: 'advisor-intent' })
  expect(intents.at(-1)?.messages).toMatchObject([{ content: [{ text: expect.stringContaining('查询生产环境配置') }] }])
  const d = driver('semantic')
  expect(await d.start('重构登录模块')).toBe('')
  expect(calls).toHaveLength(0)
  onIntent(() => '{"needsPlan":true}')
  const before = intents.length
  expect(await d.next(d.input('两边必须保持一致，旧客户端也得照常工作'))).toBe('')
  expect(await d.next()).toContain('保留解析行为')
  expect(intents).toHaveLength(before + 1)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ ...expert, purpose: 'advisor' })
  expect(d.agent.model.current()).toEqual(executor)
  const explicit = await setup()
  expect(await explicit.driver().start('@advisor 为什么授权失败？')).toContain('先验证空输入')
  expect(explicit.intents).toHaveLength(0)
})

it('separates technical examples from deployment intent without suppressing explicit plans or advisor requests', async () => {
  const { calls, driver, intents, onIntent } = await setup(plan)
  const samples = [
    '请排查接口错误\n账号是 “deploy”，网络不通',
    '帮我分析错误原因\n[deploy] 连接出现异常',
    '检查服务是否正常\n[deploy] host unreachable',
    '分析报错：deploy failed at step 2',
    '查一下 https://deploy.example.invalid/auth?user=deploy 的连接状态',
    '查看日志\n[ERROR] deploy: permission denied',
    '调查登录失败\n```sh\ndeploy production\n```',
    '看看配置 user=deploy 为什么不工作',
    '看下这个错误\n> deploy production\n> fix auth',
    '查一下 ssh deploy@host.example.invalid 的错误',
    'Explain this command: `deploy production`',
    '调查登录失败\n{"username":"deploy","command":"migrate"}',
  ]
  for (const [n, task] of samples.entries()) await driver(`lookup-${n}`).start(task)
  expect(calls).toHaveLength(0)
  expect(JSON.stringify(intents.map(call => call.messages))).not.toMatch(/deploy|host\.example|migrate|host unreachable/)
  onIntent(() => '{"needsPlan":true}')
  for (const task of ['日志里显示 “deploy”，请修复鉴权逻辑', '先查看配置，再部署到生产环境', 'Please deploy to production after checking `git status`',
    '只读：设计一个并发事务方案', '帮我执行命令：`deploy production`']) {
    const d = driver(task)
    await d.start(task)
    expect(await d.next()).toContain('保留解析行为')
  }
  const manual = await setup()
  expect(await manual.driver().start('@advisor 解释日志中的 “deploy”')).toContain('先验证空输入')
})

function payload(call: GenerateOptions) {
  const block = call.messages[0]!.content[0]!
  if (block.type !== 'text') throw new Error('Missing classifier payload')
  return JSON.parse(block.text)
}

it.each(['ordinary', 'worker-77'])('carries only a one-turn task summary into a short follow-up in %s', async id => {
  const { driver, onIntent, calls, intents } = await setup(plan)
  const d = driver(id)
  const relay = id.startsWith('worker-')
  const start = (text: string) => d.start(relay ? JSON.stringify({ trigger: { trigger_id: 'x', text },
    historical_memory: 'unrelated-private-memory' }) : text, relay)
  await start('只读检查测试服务器的配置是否一致，私有项目 moonlight\nTOKEN=secret-value')
  d.tool('bash', { command: 'ssh hidden-server cat /private/secret' }, 'private-output')
  d.end()
  onIntent(() => '{"needsPlan":true}')
  await start(relay ? '那帮我处理一下' : '那请帮我去掉一下')
  const prior = payload(intents.at(-1)!).previous
  expect(prior).toMatchObject({ goal: expect.stringContaining('核查'), scope: expect.arrayContaining(['配置', '远程']),
    risks: expect.arrayContaining(['只读']) })
  expect(payload(calls.at(-1)!)).toMatchObject({ previous: prior, allowHandoff: false })
  expect(JSON.stringify([intents.at(-1)!.messages, calls.at(-1)!.messages]))
    .not.toMatch(/moonlight|secret-value|private-memory|hidden-server|private-output|只读检查测试服务器/)
  expect(await d.next()).toContain('保留解析行为')
  d.end()
  onIntent(() => '{"needsPlan":false}')
  await start('查看另外一个页面')
  expect(payload(intents.at(-1)!)).not.toHaveProperty('previous')
  await driver('different').start('按刚才的建议做')
  expect(payload(intents.at(-1)!)).not.toHaveProperty('previous')
})

it('keeps the original goal across permission and action follow-ups but not a new task', async () => {
  const { driver, intents, calls, onIntent } = await setup(plan)
  const d = driver()
  await d.start('把开发环境的数据库同步到测试环境，内部名称 private-catalog')
  d.end()
  await d.start('权限已经开通了，怎么还是不能看？')
  d.end()
  onIntent(() => '{"needsPlan":true}')
  await d.start('帮我完成吧')
  const previous = payload(intents.at(-1)!).previous
  expect(previous.goal).toContain('同步')
  expect(previous.goal).toContain('数据库')
  expect(previous.scope).toEqual(expect.arrayContaining(['开发', '测试', '远程']))
  expect(payload(calls.at(-1)!)).toMatchObject({ previous, allowHandoff: false })
  expect(JSON.stringify(previous)).not.toMatch(/private-catalog|开通了|帮我/)
  d.end()
  onIntent(() => '{"needsPlan":false}')
  await d.start('帮我检查页面布局')
  expect(payload(intents.at(-1)!)).not.toHaveProperty('previous')
  d.end()
  await d.start('按你的建议做')
  expect(payload(intents.at(-1)!).previous.goal).toContain('客户端')
  expect(JSON.stringify(payload(intents.at(-1)!))).not.toContain('数据库')
})

it('does not reuse a previous turn across a workspace switch or a failed turn', async () => {
  const { driver, moveTo, intents } = await setup()
  const d = driver()
  await d.start('检查生产数据库配置'); d.end()
  moveTo('/other')
  await d.start('按你的建议执行')
  expect(payload(intents.at(-1)!)).not.toHaveProperty('previous')
  d.emit('turn/end', { turn: 2, reason: { kind: 'error' } })
  await d.start('继续')
  expect(payload(intents.at(-1)!)).not.toHaveProperty('previous')
})

it.each([['read', { file_path: 'src/entry.ts' }], ['bash', { command: 'git status --short' }],
  ['todo_write', { todos: [] }], ['bash', { command: 'which ssh psql 2>/dev/null; command -v pg_dump' }],
  ['bash', { command: 'type -p git && python3 --version' }], ['pwsh', { command: 'Get-Command git' }],
  ['remote_ops_resource_sql', { mode: 'read' }]] as const)('overlaps Luna with %s exploration, then waits before any edit', async (name, args) => {
  const { driver, executed, onIntent, calls } = await setup(plan)
  const delayed = Promise.withResolvers<string>()
  onIntent(() => delayed.promise)
  const d = driver()
  expect(await d.start('检查兼容性并修正问题')).toBe('')
  expect((await d.invoke(name, args)).isError).toBeFalsy()
  expect(await d.next()).toBe('')
  const edit = d.invoke('edit', { file_path: 'src/entry.ts' })
  await new Promise<void>(done => setImmediate(done))
  expect(executed).toEqual([name])
  delayed.resolve('{"needsPlan":true}')
  expect((await edit).error?.info?.code).toBe('ADVISOR_PAUSED')
  expect(executed).toEqual([name])
  expect(await d.next()).toContain('保留解析行为')
  expect((await d.invoke('edit', { file_path: 'src/entry.ts' })).isError).toBeFalsy()
  expect(executed).toEqual([name, 'edit'])
  expect(calls).toHaveLength(1)
  expect(await d.next()).toBe('')
})

it.each(['which git && git push', 'command -v ssh > local.txt', 'type -p $(touch local.txt)', 'which x | bash',
  'python -c "print(1)"', 'command -v docker; ssh host custom-tool', 'git status --output=result'])(
  'does not let a compound or opaque probe run ahead of a plan: %s', async command => {
    const { driver, onIntent, executed } = await setup(plan)
    onIntent(() => '{"needsPlan":true}')
    const d = driver()
    await d.start()
    expect((await d.invoke('bash', { command })).error?.info?.code).toBe('ADVISOR_PAUSED')
    expect(executed).toEqual([])
  })

it('keeps a mixed shell operation behind Luna and preserves native denial on a negative verdict', async () => {
  const { driver, executed, onIntent, calls } = await setup(plan)
  const delayed = Promise.withResolvers<string>()
  onIntent(() => delayed.promise)
  const d = driver()
  const policy = vi.fn(() => 'not allowed by owner')
  d.agent.ctx.tools.guard(policy)
  await d.start()
  const operation = d.invoke('bash', { command: 'git status; git push origin main' })
  await new Promise<void>(done => setImmediate(done))
  expect(policy).not.toHaveBeenCalled()
  delayed.resolve('{"needsPlan":false}')
  expect((await operation).error?.message).toContain('not allowed by owner')
  expect(policy).toHaveBeenCalledOnce()
  expect(executed).toEqual([])
  expect(calls).toHaveLength(0)
})

it('drops an obsolete plan when the working directory changes while the write is waiting', async () => {
  const { driver, executed, onIntent, moveTo, calls } = await setup(plan)
  const delayed = Promise.withResolvers<string>()
  onIntent(() => delayed.promise)
  const d = driver()
  await d.start()
  const operation = d.invoke('write', { file_path: 'a.ts' })
  moveTo('/another')
  delayed.resolve('{"needsPlan":true}')
  expect((await operation).isError).toBe(true)
  expect(executed).toEqual([])
  expect(calls).toHaveLength(0)
  expect(await d.next()).toBe('')
})

it('starts a new assessment immediately when a steer replaces an unfinished one', async () => {
  const { driver, calls, onIntent, intents } = await setup(plan)
  const delayed = Promise.withResolvers<string>()
  onIntent(() => delayed.promise)
  const d = driver()
  await d.start('检查旧版')
  onIntent(() => '{"needsPlan":true}')
  await d.next(d.input('改为设计合并方案'))
  delayed.resolve('{"needsPlan":false}')
  expect(intents[0]!.signal?.aborted).toBe(true)
  expect(await d.next()).toContain('保留解析行为')
  expect(calls).toHaveLength(1)
  expect(payload(calls[0]!).request).toBe('改为设计合并方案')
})

it('delivers a late plan exactly once to an otherwise terminal turn', async () => {
  const { driver, onIntent } = await setup(plan)
  const delayed = Promise.withResolvers<string>()
  onIntent(() => delayed.promise)
  const d = driver()
  await d.start('设计跨服务兼容方案')
  const stop = d.stop()
  delayed.resolve('{"needsPlan":true}')
  await stop
  expect(JSON.stringify(d.steering)).toContain('保留解析行为')
  await d.stop()
  expect(d.steering).toHaveLength(1)
})

it.each(['steer', 'model', 'unload'])('does not release a waiting write after %s', async cause => {
  const { driver, executed, onIntent, plugin, calls } = await setup(plan)
  const delayed = Promise.withResolvers<string>()
  onIntent(() => delayed.promise)
  const d = driver()
  await d.start()
  const pending = d.invoke('write', { file_path: 'a.ts' })
  if (cause === 'steer') d.input('改为只读')
  if (cause === 'model') d.switchTo(expert)
  if (cause === 'unload') await plugin.dispose()
  delayed.resolve('{"needsPlan":true}')
  expect((await pending).isError).toBe(true)
  expect(executed).toHaveLength(0)
  expect(calls).toHaveLength(0)
})

it('sends only the addressed request to Luna and meters it separately from the two consultations', async () => {
  const { ctx, calls, intents, driver } = await setup()
  const observed: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { observed.push(row.metrics) })
  const d = driver('worker-99')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'a', text: '同步两地进度\nTOKEN=not-for-luna\n> earlier-message\n```js\nprivateCode()\n```\n用户 someone@example.com /home/user/secret.ts' },
    historical_memory: 'not-a-trigger' }), true)
  d.tool('bash', { command: 'env' }, 'hidden-shell-output')
  d.edit(); await d.next()
  await d.ask(); await d.ask()
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(intents).toHaveLength(1)
  const payload = JSON.stringify(intents[0]!.messages)
  expect(payload).toContain('同步两地进度')
  expect(payload).not.toMatch(/earlier-message|not-for-luna|not-a-trigger|privateCode|someone|secret\.ts|hidden-shell-output|x\.trim/)
  expect(calls).toHaveLength(2)
  expect(observed).toMatchObject([{ calls: 2, intent: { calls: 1, shared: 0, plans: 0, tokens: 15 }, advisor: { tokens: 30 } }])
  expect(JSON.stringify(observed)).not.toContain('同步两地进度')
})

it.each(['{"needsPlan":"true"}', '{"needsPlan":true,"action":"takeover"}', 'yes', 'not JSON'])(
  'ignores an invalid intent verdict without falling back to keyword routing: %s', async invalid => {
    const { driver, calls, onIntent, intents, activations } = await setup(takeover)
    onIntent(() => invalid)
    const d = driver()
    expect(await d.start('部署到生产环境')).toBe('')
    await d.next()
    expect(intents).toHaveLength(1)
    expect(calls).toHaveLength(0)
    expect(activations).toHaveLength(0)
  })

it('rejects a Luna stream with tool instructions even when the final JSON requests a plan', async () => {
  const { driver, calls, onIntent } = await setup(plan)
  onIntent(() => [
    { type: 'tool-call-delta', id: ToolCallId('no'), index: 0, name: 'write', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '{"needsPlan":true}' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  expect(await driver().start('重构解析器')).toBe('')
  expect(calls).toHaveLength(0)
})

it.each(['deadline', 'steer', 'model', 'unload'])('does not wait for or honor an obsolete intent decision on %s', async cause => {
  const { driver, calls, intents, onIntent, plugin } = await setup(plan)
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<string>()
  const deadline = new AbortController()
  if (cause === 'deadline') vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  onIntent(() => { started.resolve(); return pending.promise })
  const d = driver()
  const step = d.start('重构共享配置')
  await started.promise
  if (cause === 'deadline') deadline.abort()
  if (cause === 'steer') d.input('停下，改成只读')
  if (cause === 'model') d.switchTo(expert)
  if (cause === 'unload') await plugin.dispose()
  expect(await step).toBe('')
  expect(intents[0]?.signal?.aborted).toBe(true)
  pending.resolve('{"needsPlan":true}')
  expect(calls).toHaveLength(0)
})

it('shares a matching Luna request with supervision, including guidance on a Worker assignment', async () => {
  const { ctx, driver, intents, calls, onIntent } = await setup(plan)
  const directory = await mkdtemp(join(tmpdir(), 'advisor-shared-'))
  const store = new Store(join(directory, 'state.sqlite'))
  const ledger = new OptimizationLedger(store, new HealthBoard().claim('optimization'), () => {}, () => 2000)
  const stop = installConvergence(ctx, store, ledger, { useModel: true, provider: 'test', model: 'gpt-6-luna', reasoningEffort: 'low' })
  const stats: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', s => { stats.push(s.metrics.intent) })
  try {
    onIntent(() => JSON.stringify({ needsPlan: true, supervision: { effort: 'original', action: 'focus' } }))
    const d = driver('worker-joint')
    await d.start(JSON.stringify({ trigger: { trigger_id: 'r', text: '改造两端协议，原有读者要继续工作' },
      historical_memory: 'hidden worker history' }), true)
    const note = await d.next()
    expect(note).toContain('保留解析行为')
    expect(note).toContain('回到当前问题')
    expect(intents).toHaveLength(1)
    expect(JSON.stringify(intents[0]!.messages)).not.toContain('hidden worker history')
    expect(calls.map(c => c.purpose)).toEqual(['advisor'])
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(stats).toMatchObject([{ calls: 1, shared: 1, plans: 1 }])
    expect(ledger.records().items.find(item => item.kind === 'repair-turn')?.repair)
      .toMatchObject({ supervisorCalls: 1, supervisorAdvice: 1, supervisorFailures: 0 })
  } finally {
    await stop()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps real provider errors separate from malformed joint decisions without retrying the same assessment', async () => {
  const { ctx, driver, calls, intents, onIntent } = await setup(plan)
  const directory = await mkdtemp(join(tmpdir(), 'advisor-transport-'))
  const store = new Store(join(directory, 'state.sqlite'))
  const ledger = new OptimizationLedger(store, new HealthBoard().claim('optimization'), () => {}, () => 2000)
  const stop = installConvergence(ctx, store, ledger, { useModel: true, provider: 'test', model: 'gpt-6-luna', reasoningEffort: 'low' })
  try {
    onIntent(() => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'private provider output' } } }])
    const d = driver()
    expect(await d.start('帮我重构模块')).toBe('')
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(intents).toHaveLength(1)
    expect(calls).toHaveLength(0)
    const item = ledger.records().items.find(row => row.kind === 'repair-turn')
    expect(item?.repair?.supervisorErrors).toMatchObject([{ trigger: 'request', reason: 'rate-limited' }])
    expect(JSON.stringify(item)).not.toContain('private provider output')
  } finally {
    await stop()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not send advisor text to a different supervisor model or escalate on a failed intent request', async () => {
  const { ctx, driver, intents, calls, onIntent } = await setup('{"effort":"original","action":"continue"}')
  const directory = await mkdtemp(join(tmpdir(), 'advisor-split-'))
  const store = new Store(join(directory, 'state.sqlite'))
  const ledger = new OptimizationLedger(store, new HealthBoard().claim('optimization'), () => {}, () => 2000)
  const stop = installConvergence(ctx, store, ledger, { useModel: true, provider: 'test', model: 'other-judge', reasoningEffort: 'low' })
  const stats: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', s => { stats.push(s.metrics) })
  try {
    onIntent(() => { throw new Error('private upstream failure') })
    const d = driver()
    expect(await d.start('修复私有接口兼容')).toBe('')
    expect(intents).toHaveLength(1)
    expect(calls.map(c => c.purpose)).toEqual(['supervision'])
    expect(JSON.stringify(calls[0]!.messages)).not.toContain('私有接口')
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(stats).toMatchObject([{ calls: 0, intent: { calls: 1, shared: 0, failures: 1 } }])
    expect(JSON.stringify(stats)).not.toContain('private')
  } finally {
    await stop()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps the actual test summary when the shell job settles before its foreground result', async () => {
  const { ctx, calls, driver } = await setup()
  const d = driver(), observations: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { observations.push(row.metrics) })
  await d.start(); d.edit()
  const command = 'set -e\nPYTHONPATH="$ROOT/src" "$ROOT/.venv/bin/python" -m pytest tests/test_parse.py -q'
  function run(callId: string, output: string, code: number, suffix = '') {
    const data = { owner: d.agent.id, jobId: `j-${callId}` }
    d.emit('tool/call', { turn: 1, step: 2, callId, name: 'bash', arguments: JSON.stringify({ command: command + suffix }) })
    d.emit('job/registered', { ...data, toolCall: { callId } })
    d.emit('job/settled', { ...data, status: 'completed', detail: `exit code: ${code}` })
    d.emit('tool/result', { turn: 1, step: 2, message: { toolCallId: callId, content: [{ type: 'text', text: output }] } })
  }
  run('a', 'FAILED tests/test_parse.py::test_null\n1 failed, 199 passed\n[exit code: 1]', 1)
  await d.next()
  expect(calls).toHaveLength(0)
  run('b', 'FAILED tests/test_parse.py::test_null\n1 failed, 199 passed\n[exit code: 1]', 1)
  expect(await d.next()).toContain('先验证空输入')
  expect(JSON.stringify(calls[0]!.messages)).toContain('test_null')
  run('c', '200 passed', 0, '\ngit diff --check')
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(observations).toMatchObject([{ verification: 'passed', afterGuidance: true, calls: 1 }])
})

it.each([
  ['env ONE=a TWO="value with spaces" .venv/bin/python3.12 -m pytest tests -q', '2 passed, 1 skipped', 'passed'],
  ['for f in a.py b.py; do PYTHONPATH=. "$PY" -m pytest "$f" -q; done', '1 passed\n1 failed', 'failed'],
  ['set -e\nPYTHONPATH=src "${PYTHON}" -m pytest tests -q', '20 passed\n[exit code: 4]', 'failed'],
  ['PYTHONPATH=src python -m pytest', '1 passed\n[timed out after 1000ms]', 'unconfirmed'],
  ['python - <<\'PY\'\nimport subprocess\nsubprocess.run([sys.executable, "-m", "pytest", "tests"])\nPY', '3 passed', 'passed'],
  ['git push origin x && pytest tests', '1 failed', 'failed'],
  ['echo "pytest smoke; pytest tests" # demo', '2 passed', 'unconfirmed'],
  ['rg "pytest" tests', '2 passed', 'unconfirmed'],
  ['cat <<EOF\npytest hidden.py\nEOF', '2 passed', 'unconfirmed'],
  [`python -c "print('pytest')"`, '2 passed', 'unconfirmed'],
])('classifies wrapped checks without executing or trusting examples: %s', async (command, output, verification) => {
  const { ctx, driver } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics.verification) })
  const d = driver()
  await d.start(); d.edit(); d.tool('bash', { command }, output)
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(outcomes).toEqual([verification])
})

it('ignores runner probes including missing tools without suppressing a later real pass', async () => {
  const { driver, ctx, calls } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics.verification) })
  const d = driver()
  await d.start(); d.edit()
  for (const command of [
    'python -m pytest --version', 'env PYTHONPATH=src "$PY" -m pytest -V', 'pytest -h', 'pytest --help',
    'pytest --co -q', 'pytest tests --collect-only', 'pytest --markers', 'pytest --fixtures',
    'pytest --setup-plan', 'python -m unittest --help', 'vitest list', 'pnpm exec vitest --version',
    'node --test --help', 'jest --listTests', 'command -v pytest', 'which pytest', 'python -c "import pytest"',
    `python - <<'PY'\nsubprocess.run([sys.executable, '-m', 'pytest', '--version'])\nPY`,
  ]) {
    d.tool('bash', { command }, "No module named 'pytest'\n[exit code: 1]", true)
    expect(await d.next()).toBe('')
  }
  d.tool('bash', { command: 'pytest --version && python -m pytest -v tests/test_parse.py' }, 'pytest 9.0\n3 passed')
  await d.next()
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(calls).toHaveLength(0)
  expect(outcomes).toEqual(['passed'])
})

it('requires all failed pytest node IDs on the current revision, even across split reruns', async () => {
  const { driver, ctx, calls } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics.verification) })
  const d = driver()
  await d.start(); d.edit('src/auth/checks.py')
  const run = (args: string, result: string, workdir = '/repo') =>
    d.tool('bash', { workdir, command: `PYTHONPATH=src python -m pytest -q ${args}` }, result)
  const a = 'tests/test_auth.py::TestLogin::test_result[empty]'
  const b = 'tests/test_auth.py::TestLogin::test_result[expired]'
  const c = 'tests/test_session.py::test_age'
  run('tests -k session', `FAILED ${a} - bad input\nFAILED ${b}\nFAILED ${c}\n3 failed, 6 passed, 6 deselected`)
  run(`${a} ${c}`, '2 passed')
  run(b, '1 passed', '/different')
  run('tests/test_other.py::TestLogin::test_result', '3 passed')
  run('tests/test_auth.py -k result', '2 passed, 1 deselected')
  expect(await d.next()).toBe('')
  d.edit('src/auth/checks.py')
  run(b, '1 passed')
  expect(await d.next()).toBe('')
  run(`tests/test_session.py::test_age ${a}`, '2 passed')
  expect(await d.next()).toContain('技术建议')
  expect(calls).toHaveLength(1)
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(outcomes).toEqual(['passed'])
})

it('accepts an unfiltered pytest function rerun covering its failed parameters, not a skip or truncated summary', async () => {
  const { ctx, driver } = await setup()
  const outcomes: string[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { outcomes.push(metrics.verification) })
  for (const scenario of ['complete', 'skipped', 'short', 'partial-list', 'different-case', 'verbose']) {
    const d = driver(scenario)
    await d.start(); d.edit()
    const nodes = ['one', 'two', 'three'].map(param => `tests/test_schema.py::test_rows[${param}]`)
    const failures = nodes.slice(0, scenario === 'partial-list' ? 2 : 3).map(n => `FAILED ${n} - AssertionError`).join('\n')
    d.tool('bash', { command: 'pytest -q tests/test_schema.py -k rows' }, `${failures}\n3 failed, 6 passed, 6 deselected\n[exit code: 1]`)
    if (scenario === 'verbose') {
      d.tool('bash', { command: 'pytest -v tests/test_schema.py -k new_filter' },
        nodes.map(n => `${n} PASSED [100%]`).join('\n') + '\n3 passed, 5 deselected')
    } else {
      const selected = scenario === 'different-case' ? 'test_rows[other]' : 'test_rows'
      let result = '6 passed'
      if (scenario === 'skipped') result = '6 passed, 1 skipped'
      if (scenario === 'short') result = '1 passed'
      d.tool('bash', { command: `pytest -q tests/test_schema.py::${selected} tests/test_schema.py::test_other` }, result)
    }
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  expect(outcomes).toEqual(['passed', 'failed', 'failed', 'failed', 'failed', 'passed'])
})

it('does not clear a failing loop by running a different set of targets or switching workdirs', async () => {
  const { ctx, driver } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics.verification) })
  const loop = (target: string) => `for f in ${target}; do PYTHONPATH=. "$PY" -m pytest "$f"; done`
  for (const id of ['range', 'directory']) {
    const d = driver(id)
    await d.start(); d.edit()
    d.tool('bash', { command: loop('a.py b.py'), workdir: 'src' }, '1 failed')
    d.tool('bash', { command: loop(id === 'range' ? 'a.py' : 'a.py b.py'), workdir: id === 'range' ? 'src' : 'another' }, '1 passed')
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  expect(outcomes).toEqual(['failed', 'failed'])
})

it('confines discovery handoffs when a symlink followed by a parent segment has an in-root lexical twin', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'advisor-boundary-')))
  const cwd = join(base, 'project'), outside = join(base, 'sibling')
  try {
    await mkdir(cwd)
    await mkdir(join(outside, 'subdir'), { recursive: true })
    await symlink(join(outside, 'subdir'), join(cwd, 'link'), 'dir')
    await writeFile(join(cwd, 'example.ts'), 'inside')
    await writeFile(join(outside, 'example.ts'), 'outside')
    const { ctx, driver, onChild, completed } = await setup(takeover, { advisor: expert }, cwd)
    const fs = ctx.get('fs'), signal = new AbortController().signal
    const root = await fs.resolve(cwd, { signal })
    const traversal = 'link/../example.ts'
    if (process.platform !== 'win32') {
      expect(await fs.resolve(traversal, { cwd, signal })).toBe(join(outside, 'example.ts'))
    }
    for (const raw of [traversal, `${cwd}/${traversal}`]) {
      expect(await scopedTarget(fs, root, cwd, raw, signal)).toBeUndefined()
    }
    const allowed: string[] = []
    onChild(async agent => {
      const pipeline = new ToolExecutionPipeline(ctx)
      for (const file of [traversal, 'example.ts']) {
        for (const name of ['read', 'edit']) {
          const prepared = await pipeline.prepare({ name, agent, callId: ToolCallId(`${name}-${file}`), arguments: { file_path: file }, signal })
          const dispatch = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
          const result = await pipeline.complete(prepared.exec, dispatch)
          if (!result.isError) allowed.push(`${name}:${file}`)
        }
      }
      return completed
    })
    const d = driver()
    await d.start()
    await d.ask('先定位再修正')
    expect(allowed).toEqual(['read:example.ts', 'edit:example.ts'])
  } finally { await rm(base, { recursive: true, force: true }) }
})

it.each(['feature', 'group/team/feature'])('tracks evidence and handoff inside a registered checkout at %s', async location => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'advisor-root-')))
  const worktree = join(repo, '.worktrees', location)
  const relative = `.worktrees/${location}/src/parser.ts`
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
    git('init', '-q')
    git('worktree', 'add', '--orphan', '-b', 'feature', worktree)
    await mkdir(join(worktree, 'src'))
    await writeFile(join(repo, relative), 'return x')
    await mkdir(join(worktree, 'foreign', '.git'), { recursive: true })
    await writeFile(join(worktree, 'foreign', 'code.ts'), 'unrelated checkout')
    await writeFile(join(repo, 'private.ts'), 'outside checkout')
    await symlink(join(repo, 'private.ts'), join(worktree, 'link.ts'))
    await mkdir(join(repo, '.worktrees', 'fake'))
    await writeFile(join(repo, '.worktrees', 'fake', '.git'), await readFile(join(worktree, '.git')))
    await writeFile(join(repo, '.worktrees', 'fake', 'parser.ts'), 'fake')
    const { driver, calls, activations, onChild, completed, moveTo, ctx } = await setup([takeover, guide], { advisor: expert }, repo)
    const d = driver()
    await d.start(); d.edit(relative)
    for (const unsafe of ['.worktrees/fake/parser.ts', `.worktrees/${location}/link.ts`, `.worktrees/${location}/foreign/code.ts`, '../private.ts']) {
      await expect(d.ask('核实范围', [unsafe])).rejects.toThrow()
    }
    for (const name of ['.env', '.git', 'secret.yml', 'private-key.pem']) {
      await expect(d.ask('核实范围', [`.worktrees/${location}/${name}`])).rejects.toThrow()
    }
    expect(calls).toHaveLength(0)
    const accepted: string[] = []
    onChild(async agent => {
      const pipeline = new ToolExecutionPipeline(ctx)
      for (const name of ['read', 'edit']) {
        const prepared = await pipeline.prepare({ name, agent, callId: ToolCallId(name),
          arguments: { file_path: relative }, signal: new AbortController().signal })
        const dispatch = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
        const result = await pipeline.complete(prepared.exec, dispatch)
        if (!result.isError) accepted.push(name)
      }
      return completed
    })
    expect(await d.ask('处理已确认的文件', [join(repo, relative)])).toContain('交还')
    expect(accepted).toEqual(['read', 'edit'])
    expect(JSON.stringify(calls[0]!.messages)).toContain('x.trim()')
    expect(JSON.stringify(calls[0]!.messages)).not.toContain(repo)
    expect(JSON.stringify(activations[0]!.prompt)).toContain(relative)
    moveTo(worktree)
    await d.ask('核对修改', ['src/parser.ts'])
    expect(JSON.stringify(calls[1]!.messages)).toContain('x.trim()')
    expect(JSON.stringify(calls[1]!.messages)).not.toContain(repo)
    const automatic = await setup(takeover, { advisor: expert }, repo)
    const other = automatic.driver()
    await other.start()
    other.edit('.worktrees/fake/parser.ts')
    other.check(); other.check()
    await other.next()
    expect(automatic.calls).toHaveLength(1)
    expect(JSON.stringify(automatic.calls[0]!.messages)).not.toMatch(/fake|x\.trim/)
    expect(automatic.activations).toHaveLength(0)
  } finally { await rm(repo, { recursive: true, force: true }) }
})

it('does not turn successful git delivery, environment checks and validation into stalled advice', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start()
  d.tool('bash', { command: 'git -C repo push origin main' }, 'done', false, 182_000)
  await d.next()
  d.tool('remote_ops_resource_sql', { mode: 'read', resource: 'db', sql: 'SELECT 1' },
    '{"ok":true,"mode":"read","committed":false,"rows":[["1"]]}', false, 182_000)
  await d.next()
  d.tool('bash', { command: 'PYTHONPATH=src "$PY" -m pytest tests -q' }, '3 passed', false, 182_000)
  await d.next()
  expect(calls).toHaveLength(0)
  d.tool('bash', { command: 'git status' }, 'unchanged', false, 181_000)
  expect(await d.next()).toContain('先验证空输入')
})

const sqlTool = 'remote_ops_resource_sql'
const mutation = { resource: 'private-id', environment: 'test', mode: 'write', sql: 'UPDATE hidden SET x=1', expectedRows: 1 }
const committed = '{"ok":true,"mode":"write","committed":true,"rowCount":1,"rows":[]}'
const readReceipt = '{"ok":true,"mode":"read","committed":false,"rowCount":1,"rows":[["confidential-row"]]}'
const statementError = { name: 'HarnessError', code: 'database_statement_failed' }

it('diagnoses partial success instead of stalling, without sharing SQL, results or credentials', async () => {
  const { driver, calls, ctx, activations } = await setup(takeover)
  const observed: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { observed.push(metrics) })
  const d = driver('worker-sync')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'one', text: '同步两端的数据库' } }), true)
  d.tool(sqlTool, { ...mutation, verifySql: 'SELECT private-check' }, committed)
  d.tool(sqlTool, { ...mutation, sql: 'INSERT private-statement' }, 'Error: private-error', statementError, 182_000)
  expect((await d.invoke('bash', { command: 'git push' })).error?.info?.code).toBe('ADVISOR_PAUSED')
  const note = await d.next()
  expect(note).toContain('部分')
  expect(note).toContain('修正空输入分支')
  expect(payload(calls[0]!)).toMatchObject({ reason: 'operation', allowHandoff: false,
    incident: { kind: 'database', outcome: 'partial', cause: 'statement', confirmed: 1 } })
  d.tool(sqlTool, { ...mutation, mode: 'read', sql: 'SELECT result' }, readReceipt)
  await d.next()
  d.end()
  expect(calls).toHaveLength(1)
  expect(activations).toEqual([])
  expect(observed).toMatchObject([{ verification: 'unconfirmed', operations: {
    confirmedWrites: 1, failedWrites: 1, partial: true, databaseVerified: 1, databaseReadbacks: 1 } }])
  expect(JSON.stringify([observed, calls[0]!.messages])).not.toMatch(/hidden|confidential-row|private-|UPDATE|INSERT|SELECT/)
})

it.each([
  [sqlTool, mutation, 'Error: connection lost', 'database_commit_unknown'],
  [sqlTool, mutation, 'cancelled while committing', 'ABORTED'],
  [sqlTool, mutation, 'transport interruption', 'TIMEOUT'],
  [sqlTool, mutation, '{"ok":true,"mode":"write"}', ''],
  ['remote_ops_resource_write', { body: 'private-body' }, '{"ok":false,"path":"/private"}', ''],
  ['remote_ops_resource_write', { body: 'private-body' }, '{"ok":false,"status":504}', ''],
  ['remote_ops_resource_exec', { host: 'private-id', command: 'docker exec api custom-change' }, '{"ok":false,"exitCode":null,"timedOut":true}', ''],
  ['remote_ops_resource_ssh_write', { mode: 'execute', host: 'private-id', command: 'custom-change' }, '{"ok":false,"exitCode":null,"timedOut":true}', ''],
  ['bash', { command: 'ssh host custom-change' }, '[timed out after 2s]', ''],
] as const)('treats ambiguous %s writes as unknown and never authorizes a retry: %s %s', async (name, args, text, code) => {
  const { driver, calls, activations, executed } = await setup(takeover)
  const d = driver()
  await d.start()
  d.tool(name, args, text, code ? { name: 'Error', code } : false)
  expect(await d.next()).toContain('结果不明')
  expect(payload(calls[0]!)).toMatchObject({ reason: 'operation', incident: { outcome: 'unknown' }, allowHandoff: false })
  expect((await d.invoke(name, args)).isError).toBe(true)
  expect((await d.invoke(sqlTool, { mode: 'read' })).isError).toBeFalsy()
  expect(executed).toEqual([sqlTool])
  expect(activations).toHaveLength(0)
  expect(JSON.stringify(calls[0]!.messages)).not.toMatch(/private-body|private-id|custom-change|connection lost/)
})

it.each([
  [sqlTool, mutation, 'rejected', statementError, 'database'],
  ['remote_ops_resource_write', { method: 'POST' }, '{"ok":false,"status":409}', false, 'website'],
  ['remote_ops_resource_exec', { host: 'app', command: 'docker compose restart api' }, '{"ok":false,"exitCode":7}', false, 'ssh'],
  ['remote_ops_resource_write', { method: 'POST' }, '{"ok":true,"status":200,"data":{"code":12345}}', false, 'website'],
  ['bash', { command: 'git push origin main' }, 'error: failed to push some refs\n[exit code: 1]', true, 'push'],
] as const)('classifies a definite %s failure without claiming a committed change', async (name, args, text, error, kind) => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start()
  d.tool(name, args, text, error)
  expect(await d.next()).toContain('操作失败')
  expect(payload(calls[0]!)).toMatchObject({ incident: { kind, outcome: 'failed', confirmed: 0 } })
  expect(await d.next()).toBe('')
  expect(calls).toHaveLength(1)
})

it('never escalates policy refusals or counts an approval denial as a failed write', async () => {
  const { driver, calls, ctx } = await setup(takeover)
  const rows: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { rows.push(metrics) })
  const d = driver()
  await d.start()
  for (const code of ['APPROVAL_REJECTED', 'database_write_not_authorized', 'resource_not_allowed', 'ABORTED_BEFORE_DISPATCH']) {
    d.tool(sqlTool, mutation, 'not permitted', { name: 'HarnessError', code })
    expect(await d.next()).not.toContain('技术建议')
  }
  d.end()
  expect(calls).toHaveLength(0)
  expect(JSON.stringify(rows)).not.toMatch(/failedWrites|unknownWrites/)
})

it('does not treat a business error in an HTTP 200 or a truncated service response as health evidence', async () => {
  const { ctx, driver, calls } = await setup()
  const rows: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { rows.push(metrics) })
  const d = driver()
  await d.start()
  d.tool('remote_ops_resource_read', { path: '/health' }, '{"ok":true,"data":{"code":102,"status":"OK"}}')
  d.tool('remote_ops_resource_read', { path: '/health' }, '{"ok":true,"truncated":true,"data":{"status":"UP"}}')
  d.tool('bash', { command: 'systemctl is-active app.service' }, 'inactive\n[exit code: 3]', true)
  expect(await d.next()).toContain('操作失败')
  expect(payload(calls[0]!)).toMatchObject({ incident: { kind: 'health', cause: 'unhealthy' } })
  d.end()
  expect(rows).toMatchObject([{ operations: { healthy: 0, unhealthy: 1, confirmedWrites: 0 } }])
})

it('separates a partial multi-host check from a partially committed write', async () => {
  const { ctx, driver, calls } = await setup()
  const rows: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { rows.push(metrics) })
  const d = driver()
  await d.start()
  d.tool('remote_ops_inspect', { environment: 'test', action: 'status' }, JSON.stringify({
    ok: false, readOnly: true, results: [{ ok: true, stdout: '(healthy)' }, { ok: false, stderr: 'secret-host-diagnostic' }] }))
  expect(await d.next()).toContain('部分')
  expect(payload(calls[0]!).incident).toMatchObject({ kind: 'inspection', outcome: 'partial', confirmed: 0 })
  d.end()
  expect(rows).toMatchObject([{ operations: { partial: false, confirmedWrites: 0, healthy: 0 } }])
  expect(JSON.stringify([calls[0]!.messages, rows])).not.toContain('secret-host-diagnostic')
})

it('waits for final background delivery evidence and diagnoses an ambiguous remote job only once', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start()
  d.emit('tool/call', { turn: 1, step: 1, name: 'bash', callId: 'upload', arguments: '{"command":"scp local host:/remote"}' })
  const job = { owner: d.agent.id, jobId: 'transfer' }
  d.emit('job/registered', { ...job, toolCall: { callId: 'upload' } })
  d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'upload', content: [{ type: 'text', text: 'still running' }] } })
  expect(await d.next()).toBe('')
  d.emit('job/settled', { ...job, status: 'failed', detail: 'exit code: 1' })
  d.emit('job/settled', { ...job, status: 'failed', detail: 'exit code: 1' })
  expect(await d.next()).toContain('结果不明')
  expect(calls).toHaveLength(1)
})

it('reports unknown writes locally when the budget is exhausted and never hides them behind a later read', async () => {
  const { driver, calls, executed } = await setup()
  const d = driver()
  await d.start('@advisor 检查方案')
  await d.ask()
  d.tool(sqlTool, mutation, 'unknown', { name: 'HarnessError', code: 'database_commit_unknown' })
  d.tool(sqlTool, { ...mutation, mode: 'read' }, readReceipt)
  expect(await d.next()).toContain('结果不明')
  expect((await d.invoke('remote_ops_resource_write', {})).isError).toBe(true)
  expect(calls).toHaveLength(2)
  expect(executed).toHaveLength(0)
})

it.each(['steer', 'next', 'interrupted', 'model'] as const)('keeps an unknown database commit scoped across %s without trusting a generic read', async transition => {
  const { driver, executed, calls } = await setup()
  const d = driver()
  await d.start('同步测试数据')
  d.tool(sqlTool, mutation, 'connection lost', { name: 'HarnessError', code: 'database_commit_unknown' })
  if (transition === 'steer') await d.next(d.input('继续'))
  else {
    d.emit('turn/end', { turn: 1, reason: { kind: transition === 'interrupted' ? 'aborted' : 'completed' } })
    if (transition === 'model') d.switchTo(expert)
    await d.start('继续')
  }
  d.tool(sqlTool, { ...mutation, mode: 'read', sql: 'SELECT 1' }, readReceipt)
  const retried = await d.invoke(sqlTool, { ...mutation, sql: mutation.sql + ';', environment: 'renamed', planId: 'new-plan' })
  expect(retried.error?.message).toContain('结果不明')
  expect(executed).toEqual([])
  expect(calls).toHaveLength(0)
  expect((await d.invoke(sqlTool, { ...mutation, resource: 'another' })).isError).toBeFalsy()
  const other = driver('independent')
  await other.start()
  expect((await other.invoke(sqlTool, mutation)).isError).toBeFalsy()
  expect(executed).toEqual([sqlTool, sqlTool])
})

it.each([
  ['remote_ops_resource_write', { resource: 'site', path: '/api/submit', method: 'POST', body: 'private' }],
  ['remote_ops_resource_exec', { host: 'app', command: 'docker exec app private' }],
  ['bash', { command: 'scp file host:/remote/path' }],
] as const)('does not resubmit an ambiguous %s after a Worker follow-up', async (name, args) => {
  const { driver, executed } = await setup()
  const d = driver('worker-ambiguous')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'first', text: '上传' } }), true)
  d.tool(name, args, 'network loss', { name: 'Error', code: 'ABORTED' })
  d.end()
  await d.start(JSON.stringify({ trigger: { trigger_id: 'next', text: '继续' } }), true)
  const retry = await d.invoke(name, args)
  expect(retry.error?.message).toContain('结果不明')
  expect(JSON.stringify(retry)).not.toMatch(/private|remote\/path/)
  expect(executed).toEqual([])
})

it('does not count a website plan as a dispatched or ambiguous write', async () => {
  const { driver, executed, calls } = await setup()
  const d = driver()
  await d.start()
  const target = { resource: 'site', path: '/api/items', method: 'POST', body: '{}' }
  d.tool('remote_ops_resource_write', { ...target, mode: 'plan' }, '{"connected":false,"planId":"W0123456789ab"}')
  expect(await d.next()).toBe('')
  expect((await d.invoke('remote_ops_resource_write', { ...target, mode: 'execute', planId: 'W0123456789ab' })).isError).toBeFalsy()
  expect(executed).toEqual(['remote_ops_resource_write'])
  expect(calls).toHaveLength(0)
})

it('permits production readback during an uncertain write without authorizing an SSH retry', async () => {
  const { driver, executed, calls } = await setup()
  const d = driver()
  await d.start()
  const check = { host: 'app', command: 'docker exec app cat /logs/private | grep ready' }
  d.tool(sqlTool, mutation, 'interrupted', { name: 'HarnessError', code: 'database_commit_unknown' })
  expect((await d.invoke('remote_ops_resource_query', check)).isError).toBeFalsy()
  d.tool('remote_ops_resource_query', check, '{"ok":false,"readOnly":true,"timedOut":true}')
  expect((await d.invoke('remote_ops_resource_exec', check)).isError).toBe(true)
  expect(executed).toEqual(['remote_ops_resource_query'])
  expect(await d.next()).toContain('结果不明')
  expect(JSON.stringify(calls)).not.toContain('/logs/private')
})

it('only diagnoses repeated read errors on the same target, not isolated failed lookups', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start()
  for (const sql of ['SELECT a', 'SELECT b']) {
    d.tool(sqlTool, { mode: 'read', resource: 'db', sql }, 'failed', statementError)
    await d.next()
  }
  expect(calls).toHaveLength(0)
  d.tool(sqlTool, { mode: 'read', resource: 'db', sql: 'SELECT b' }, 'failed', statementError)
  expect(await d.next()).toContain('先验证空输入')
  expect(payload(calls[0]!)).toMatchObject({ reason: 'operation', incident: { kind: 'database', outcome: 'failed' } })
})

it('counts only explicit postconditions and service evidence, not previews, empty replies, or successful shell exits', async () => {
  const { driver, ctx } = await setup()
  const observed: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { observed.push(metrics) })
  const d = driver()
  await d.start()
  const checked = { ...mutation, verifySql: 'SELECT correct' }
  d.tool(sqlTool, { ...checked, mode: 'preview' }, '{"ok":true,"mode":"preview","committed":false}')
  d.tool(sqlTool, mutation, committed)
  d.tool(sqlTool, { mode: 'read', resource: 'other', environment: 'test', sql: 'SELECT 1' }, readReceipt)
  d.tool(sqlTool, checked, 'rolled back', { name: 'HarnessError', code: 'database_postcondition_failed' })
  await d.next()
  d.tool('remote_ops_resource_read', { path: '/health' }, '{"ok":true,"data":{"status":"UP"}}')
  d.tool('remote_ops_resource_read', { path: '/other' }, '{"ok":true,"data":{"status":"UP"}}')
  d.tool('remote_ops_inspect', { action: 'status' }, JSON.stringify({ ok: true, readOnly: true, results: [
    { ok: true, stdout: '{"Status":"Up 2 minutes (healthy)"}' }, { ok: true, stdout: '{"Status":"Up 1 day (unhealthy)"}' }] }))
  d.tool('remote_ops_inspect', { action: 'logs' }, '{"ok":true,"results":[{"stdout":"healthy"}]}')
  d.tool('bash', { command: 'curl -fsS https://site/healthz' }, '{"status":"ok"}')
  d.tool('bash', { command: 'curl -s https://site/health' }, '')
  d.tool('bash', { command: 'echo healthy' }, 'healthy')
  d.end()
  expect(observed).toMatchObject([{ verification: 'unconfirmed', operations: {
    databaseVerified: 0, databaseRejected: 1, databaseReadbacks: 0, healthy: 2, unhealthy: 1 } }])
})

it('gives a scoped plan without treating its file suggestions as permissions', async () => {
  const { driver, calls, activations, onIntent } = await setup(plan)
  onIntent(() => '{"needsPlan":true}')
  const d = driver()
  await d.start('重构解析器')
  const note = await d.next()
  for (const part of ['保留解析行为', 'src/parse.ts', '拆出校验', '复用解析器', '不改变返回值', '空输入仍返回空串'])
    expect(note).toContain(part)
  d.edit(); d.edit('tests/parse.spec.ts'); d.check('1 passed'); await d.next()
  expect(calls).toHaveLength(1)
  expect(activations).toHaveLength(0)
})

it('rejects incomplete or actionable instructions in a planning response', async () => {
  const { driver, activations, onIntent } = await setup(takeover)
  onIntent(() => '{"needsPlan":true}')
  const d = driver()
  await d.start('重构解析器')
  const note = await d.next()
  expect(note).toContain('未提供可用建议')
  expect(note).not.toContain('修正空输入分支')
  expect(activations).toHaveLength(0)
})

it('does not review a routine edit and its tests after local recovery, but reviews sensitive files', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start(); d.edit(); d.edit('tests/parse.spec.ts')
  d.check('1 failed'); await d.next(); d.edit(); d.check('1 passed'); await d.next()
  expect(calls).toHaveLength(0)
  d.edit('src/auth/claims.ts'); d.check('1 passed'); await d.next()
  expect(calls).toHaveLength(1)
  const input = calls[0]!.messages[0]!.content[0]!
  if (input.type !== 'text') throw new Error('Expected advisor evidence')
  expect(JSON.parse(input.text)).toMatchObject({ reason: 'review', allowHandoff: false })
})

it('matches an assertion across tail and filtered output from the same suite, not counts alone', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start()
  const suite = 'python -m unittest discover -s tests -q'
  d.tool('bash', { command: `${suite} 2>&1 | tail -12` },
    'File "checks.py", line 44, in test_entry\nAssertionError: 7 != 9\nRan 43 tests in 0.9s\nFAILED (failures=1)')
  await d.next()
  d.tool('bash', { command: `${suite} 2>&1 | grep -E "FAIL:|AssertionError"` },
    'FAIL: test_entry (checks.Parse.test_entry)\nAssertionError: 7 != 9')
  expect(await d.next()).toContain('先验证空输入')
  expect(payload(calls[0]!)).toMatchObject({ reason: 'failure', failure: expect.stringContaining('test_entry') })
  for (const label of ['one', 'two']) {
    d.tool('bash', { command: suite, workdir: '/baseline' }, `Ran 15 tests in 0.9s\nFAILED (failures=1)\n${label}`)
    await d.next()
  }
  expect(calls).toHaveLength(1)
})

it.each(['test_other (checks.Parse.test_other)\nAssertionError: 7 != 9', 'test_entry (checks.Parse.test_entry)\nAssertionError: 7 != 8',
  'test_entry (checks.Parse.test_entry)\nValueError: 7 != 9'])('does not combine different failure identities: %s', async details => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start()
  d.check('FAIL: test_entry (checks.Parse.test_entry)\nAssertionError: 7 != 9')
  await d.next()
  d.check(`FAIL: ${details}`)
  await d.next()
  expect(calls).toHaveLength(0)
})

it.each([
  ['bash', { command: 'git -C repo push origin main && git diff --check' }, 'push'],
  ['pwsh', { command: 'git push origin main' }, 'push'],
  ['bash', { command: 'ssh user@hidden-host "cat > /srv/private/config" < file' }, 'remote-write'],
  ['bash', { command: "ssh host 'dd if=/dev/zero of=/tmp/file'" }, 'remote-write'],
  ['bash', { command: 'ssh -p 22 host "custom-tool --apply"' }, 'remote-write'],
  ['bash', { command: 'ssh host "cat /tmp/status | unknown-filter"' }, 'remote-write'],
  ['bash', { command: "ssh host cat '>' /tmp/output" }, 'remote-write'],
  ['bash', { command: "ssh host 'cat /tmp/status && unknown-tool' > /tmp/local" }, 'remote-write'],
  ['bash', { command: 'ssh host < local-script' }, 'remote-write'],
  ['pwsh', { command: 'ssh.exe host "opaque-operation"' }, 'remote-write'],
  ['bash', { command: 'scp file user@hidden-host:/srv/private' }, 'remote-write'],
  ['bash', { command: 'curl -X PATCH -d hidden-body https://example.invalid' }, 'remote-write'],
  ['remote_ops_resource_write', { method: 'POST', body: 'hidden-body' }, 'remote-write'],
  ['remote_ops_resource_sql', { mode: 'write', sql: 'UPDATE private SET x=1' }, 'remote-write'],
] as const)('pauses %s %j for an advisory review only once before dispatch', async (name, args, operation) => {
  const { driver, calls, activations, executed } = await setup(takeover)
  const d = driver()
  await d.start()
  d.check('FAIL parse > empty\nAssertionError: 10 != 11')
  d.edit()
  d.tool('bash', { command: 'pnpm test unrelated.spec.ts' }, '1 passed')
  const first = await d.invoke(name, args)
  expect(first.error?.info?.code).toBe('ADVISOR_PAUSED')
  expect(executed).toHaveLength(0)
  expect(payload(calls[0]!)).toMatchObject({ reason: 'review', operation, allowHandoff: false, failure: expect.stringContaining('10 != 11') })
  expect(JSON.stringify(calls[0]!.messages)).not.toMatch(/hidden-host|hidden-body|UPDATE private|\/srv\/private/)
  expect((await d.invoke(name, args)).isError).toBe(true)
  expect(await d.next()).toContain('修正空输入分支')
  expect(activations).toHaveLength(0)
  expect((await d.invoke(name, args)).isError).toBeFalsy()
  expect(executed).toEqual([name])
  expect(calls).toHaveLength(1)
})

it('does not review read-only operations, dry runs, quoted examples or a genuinely green rerun', async () => {
  const { driver, calls, executed } = await setup()
  const d = driver()
  await d.start()
  d.check()
  for (const command of ['git push --dry-run origin main', 'echo "git push"', 'git log --grep="git push"',
    'ssh host "cat /tmp/status | head -2"', 'ssh -p 22 host "cat /etc/config" > /tmp/local-copy',
    'ssh host "cat /tmp/status" >/tmp/copy', 'ssh host "git status --short" 2>/dev/null',
    'scp host:/readme ./local', 'curl -sS https://example.invalid']) {
    expect((await d.invoke('bash', { command })).isError).toBeFalsy()
  }
  await d.invoke('remote_ops_resource_sql', { mode: 'read' })
  d.check('1 passed')
  await d.invoke('bash', { command: 'git push' })
  expect(calls).toHaveLength(0)
  expect(executed).toHaveLength(11)
})

it('keeps baseline counts from clearing a real assertion and reuses the worker budget for preflight', async () => {
  const { driver, calls, onIntent, executed, activations } = await setup([plan, takeover])
  onIntent(() => '{"needsPlan":true}')
  const d = driver('worker-preflight')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'ticket', text: '同步分支' } }), true)
  await d.next()
  const command = 'python -m unittest discover -s tests'
  d.tool('bash', { command }, 'FAIL: test_count (suite.Spec.test_count)\nAssertionError: 7 != 9\nFAILED (failures=1)')
  d.tool('bash', { command, workdir: '/previous' }, 'Ran 15 tests in 0.4s\nFAILED (failures=1)')
  d.tool('bash', { command, workdir: '/previous' }, 'Ran 15 tests in 0.5s\nOK')
  expect(await d.next()).toBe('')
  const push = await d.invoke('bash', { command: 'git push' })
  expect(push.error?.info?.code).toBe('ADVISOR_PAUSED')
  expect(calls).toHaveLength(2)
  expect(payload(calls[1]!)).toMatchObject({ operation: 'push', allowHandoff: false, failure: expect.stringContaining('test_count') })
  expect(await d.next()).toContain('变更前版本')
  expect(activations).toHaveLength(0)
  expect(executed).toHaveLength(0)
})

it('uses a local warning instead of overrunning the two-call budget or silently carrying out a push', async () => {
  const { driver, calls, executed } = await setup()
  const d = driver()
  await d.start('@advisor 检查兼容性')
  await d.ask()
  d.check('FAIL parse > empty\nAssertionError: 4 != 5')
  expect((await d.invoke('bash', { command: 'git push' })).isError).toBe(true)
  expect(await d.next()).toContain('验证失败')
  expect(calls).toHaveLength(2)
  expect(executed).toHaveLength(0)
})

it('does not turn a paused tool into a failed test, file edit or policy rejection', async () => {
  const { ctx, driver, calls, onIntent, executed } = await setup([plan, guide])
  const rows: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', ({ metrics }) => { rows.push(metrics) })
  onIntent(() => '{"needsPlan":true}')
  const d = driver()
  await d.start('先规划再修改')
  await d.invoke('bash', { command: 'pytest tests; git push' })
  await d.invoke('edit', { file_path: 'a.ts' })
  expect(executed).toEqual([])
  expect(await d.next()).toContain('保留解析行为')
  d.check('1 passed')
  expect(JSON.stringify(await d.ask())).toContain('先验证空输入')
  d.end()
  expect(calls).toHaveLength(2)
  expect(rows).toMatchObject([{ verification: 'passed', rejections: {} }])
})

it('keeps distinct failures or test targets local, resets a streak on success, and condenses long output', async () => {
  const { driver, calls, activations } = await setup()
  const d = driver()
  await d.start(); d.edit()
  const log = (name: string, ms: number) => `${'PASS OK\n'.repeat(300)}FAIL parse > ${name} (${ms} ms)\nAssertionError: invalid result\nExpected: 17\nReceived: 42\n  at src/parse.ts:8:2\nAPI_TOKEN=hidden\n1 failed`
  d.check(log('blank', 3)); await d.next()
  d.check(log('tabs', 4)); await d.next()
  d.tool('bash', { command: 'pnpm test other.spec.ts' }, log('tabs', 5)); await d.next()
  d.check(log('tabs', 6)); await d.next()
  d.check('1 passed'); await d.next(); d.check(log('tabs', 7)); await d.next()
  expect(calls).toHaveLength(0)
  d.check(log('tabs', 548)); await d.next()
  expect(calls).toHaveLength(1)
  const input = JSON.stringify(calls[0]!.messages)
  expect(input).toContain('Expected: 17')
  expect(input).toContain('src/parse.ts:8')
  expect(input).not.toMatch(/hidden|PASS OK/)
  expect(activations).toHaveLength(0)
})

it.each(['sh: vitest: command not found', 'spawn pytest ENOENT', "ModuleNotFoundError: No module named 'pytest'",
  'Permission denied', 'approval rejected'])('does not escalate a blocked check: %s', async diagnostic => {
  const { driver, calls, activations } = await setup(takeover)
  const d = driver()
  await d.start(); d.edit()
  for (let retry = 0; retry < 2; retry++) {
    d.tool('bash', { command: 'pnpm test' }, diagnostic, true, 190_000)
    await d.next()
  }
  expect(calls).toHaveLength(0)
  await d.ask()
  expect(activations).toHaveLength(0)
})

it('uses only settled test jobs from this request and does not count a replay twice', async () => {
  const { driver, calls } = await setup()
  const d = driver()
  await d.start(); d.edit()
  function fail(id: string) {
    const data = { owner: d.agent.id, jobId: id }
    d.emit('tool/call', { turn: 1, step: 1, callId: id, name: 'bash', arguments: '{"command":"pnpm test"}' })
    d.emit('job/registered', { ...data, toolCall: { callId: id } })
    d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId: id, content: [{ type: 'text', text: 'still running' }] } })
    const result = { ...data, status: 'failed', detail: 'FAIL parse > slash' }
    d.emit('job/settled', { ...result, owner: 'other' })
    d.emit('job/settled', result); d.emit('job/settled', result)
  }
  fail('one'); await d.next()
  expect(calls).toHaveLength(0)
  fail('two'); await d.next()
  expect(calls).toHaveLength(1)
  expect(JSON.stringify(calls[0]!.messages)).toContain('FAIL parse > slash')
})

it.each(['late failure', 'early failure', 'late pass', 'recheck first', 'recheck last'] as const)(
  'requires a current check after editing during a background test: %s', async order => {
    const { ctx, driver, calls } = await setup()
    const outcomes: unknown[] = []
    ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics) })
    const d = driver()
    await d.start(); d.edit('src/auth/tokenize.ts')
    const job = { owner: d.agent.id, jobId: 'test-in-flight' }
    d.emit('tool/call', { turn: 1, step: 1, callId: 'test', name: 'bash', arguments: '{"command":"pnpm test parse.spec.ts"}' })
    d.emit('job/registered', { ...job, toolCall: { callId: 'test' } })
    d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'test', content: [{ type: 'text', text: 'still running' }] } })
    d.edit('src/auth/claims.ts')
    const settle = () => d.emit('job/settled', { ...job, ...(order === 'late pass'
      ? { status: 'completed', detail: '1 passed' } : { status: 'failed', detail: 'FAIL parse > private message' }) })
    if (order === 'early failure') settle()
    d.tool('bash', { command: 'pnpm test unrelated.spec.ts' }, '1 passed')
    await d.next()
    expect(calls).toHaveLength(0)
    if (order === 'recheck first') d.check('1 passed')
    if (order !== 'early failure') settle()
    const note = await d.next()
    if (order === 'late failure') expect(note).toContain('修改前')
    if (order === 'recheck last') { d.check('1 passed'); await d.next() }
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const rechecked = order.startsWith('recheck')
    expect(outcomes).toMatchObject([{ verification: rechecked ? 'passed' : 'unconfirmed', reviews: rechecked ? 1 : 0 }])
    expect(JSON.stringify(calls)).not.toContain('private message')
  })

it('does not credit a check started before guidance to the advisor', async () => {
  const { ctx, driver } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics) })
  const d = driver()
  await d.start(); d.edit()
  d.emit('tool/call', { turn: 1, step: 1, callId: 'test', name: 'bash', arguments: '{"command":"pnpm test"}' })
  await d.ask()
  d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'test', content: [{ type: 'text', text: '1 passed' }] } })
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(outcomes).toMatchObject([{ verification: 'passed', afterGuidance: false }])
})

it('does not turn a stale retry or a later user steer into a handoff', async () => {
  const { driver, calls, activations } = await setup(takeover)
  const d = driver()
  await d.start(); d.edit(); d.check(); d.check(); d.check('1 passed'); await d.next()
  expect(calls).toHaveLength(0)
  d.check(); d.check(); await d.next()
  await d.next(d.input('现在处理另一个问题'))
  d.check(); await d.next()
  expect(calls).toHaveLength(1)
  expect(activations).toHaveLength(0)
})

it('reviews risky changes after verification, without granting a requested takeover for review or read-only work', async () => {
  const { driver, activations, calls } = await setup(takeover)
  const d = driver()
  await d.start('修正并发事务'); d.edit(); await d.next(); d.check('1 passed')
  expect(await d.next()).toContain('修正空输入分支')
  expect(JSON.stringify(calls.at(-1)?.messages)).toContain('review')
  const ro = driver('read-only'); await ro.start('只读，不要修改'); ro.edit(); await ro.ask()
  expect(activations).toHaveLength(0)
})

it('hands one reproducible blocker to the expert, enforces file scope and returns control to the same executor', async () => {
  const { driver, tools, calls, activations, onChild, completed } = await setup([guide, takeover])
  const d = driver()
  const denied: boolean[] = []
  onChild(async child => {
    for (const [name, file_path] of [['bash', 'src/parse.ts'], ['edit', 'other.ts'], ['read', 'src/parse.ts'], ['edit', 'src/parse.ts']]) {
      denied.push(!!tools.checkGuards({ agent: child, name, arguments: { file_path } } as ToolExecution))
    }
    return completed
  })
  const failure = '1 failed: missing empty case\nSERVICE_TOKEN=private'
  await d.start(); d.edit(); await d.next(); d.check(failure); await d.next()
  expect(calls).toHaveLength(0)
  d.check(failure); expect(await d.next()).toContain('先验证空输入')
  expect(activations).toHaveLength(0)
  d.edit(); d.check(failure); const note = await d.next()
  const brief = JSON.stringify(activations[0]!.prompt)
  expect(brief).toContain('missing empty case')
  expect(brief).toContain('先验证空输入')
  expect(brief).not.toContain('private')
  expect(JSON.stringify(calls[0]!.messages)).toContain('missing empty case')
  expect(JSON.stringify(calls[0]!.messages)).not.toContain('private')
  expect(denied).toEqual([true, true, false, false])
  expect(activations).toHaveLength(1)
  expect(activations[0]).toMatchObject({ agentOptions: expert, delivery: 'caller', maxDepth: 1 })
  expect(activations[0]!.parent).toBe(d.agent)
  expect(note).toContain('已处理边界'); expect(note).toContain('重新验证')
  expect(d.agent.model.current()).toEqual(executor)
  await d.ask(); expect(activations).toHaveLength(1)
})

it.each(['让测试通过', '完成这个需求', 'make tests pass'])('inherits the parent capabilities before any edit: %s', async request => {
  const { driver, onChild, tools, completed } = await setup(takeover)
  const d = driver()
  d.agent.ctx.tools.restrict({ deny: ['write'] })
  d.agent.ctx.tools.guard(exec => exec.name === 'edit' && exec.arguments === deniedArgs ? 'parent denied' : undefined)
  const deniedArgs = { file_path: 'blocked.ts' }
  const decisions: (string | undefined)[] = []
  onChild(async child => {
    for (const [name, args] of [['edit', { file_path: 'code.ts' }], ['write', { file_path: 'new.ts' }], ['edit', deniedArgs]] as const) {
      decisions.push(tools.checkGuards({ agent: child, name, arguments: args } as ToolExecution)?.reason)
    }
    return completed
  })
  await d.start(request); await d.ask()
  expect(decisions).toEqual([undefined, expect.any(String), 'parent denied'])
})

it('requires the parent-only policy as well as the child gate, without replaying shared policies', async () => {
  const { driver, ctx, onChild, completed } = await setup(takeover)
  const parent = driver()
  const results: string[] = [], shared: string[] = [], checked: string[] = []
  ctx.on('tools/pre-execute', (exec, next) => { shared.push(exec.callId); return next() })
  parent.agent.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent !== parent.agent) throw new Error('wrong policy subject')
    checked.push(exec.callId)
    if (exec.callId === 'deny') return { kind: 'deny', reason: 'parent only' }
    if (exec.callId === 'ask') return { kind: 'ask', reason: 'requires permission' }
    if (exec.callId === 'cancel') return { kind: 'cancel' }
    return next()
  })
  onChild(async agent => {
    const pipeline = new ToolExecutionPipeline(ctx)
    for (const id of ['deny', 'ask', 'cancel', 'allow']) {
      const prepared = await pipeline.prepare({ name: 'write', agent, callId: ToolCallId(id),
        arguments: { file_path: `${id}.ts`, content: 'change' }, signal: new AbortController().signal })
      const { result } = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      if (!result.isError) results.push(id)
    }
    return completed
  })
  await parent.start(); await parent.ask()
  expect(results).toEqual(['allow'])
  expect(checked).toEqual(['deny', 'ask', 'cancel', 'allow'])
  expect(shared).toEqual(checked)
})

it.each(['只读，检查哪里失败', '先评估，不写代码', 'review only, no changes'])('does not act on read-only input: %s', async request => {
  const { driver, activations } = await setup(takeover)
  const d = driver()
  await d.start(request); expect(await d.ask()).toContain('修正空输入分支')
  expect(activations).toHaveLength(0)
})

it.each([{ active: true }, { active: false, pending: true }])('respects native plan mode without a read-only keyword: %o', async mode => {
  const { driver, ctx, activations, calls } = await setup(takeover)
  ctx.reflect.provide('planMode', { get: () => mode })
  const d = driver()
  await d.start('让测试通过')
  expect(await d.ask()).toContain('修正空输入分支')
  expect(activations).toHaveLength(0)
  expect(JSON.stringify(calls[0]!.messages)).toContain('allowHandoff')
})

it('persists a non-continuable identity that DSH still recognizes after plugin disposal', async () => {
  const { driver, journals, plugin } = await setup(takeover)
  const d = driver()
  await d.start(); await d.ask()
  await plugin.dispose()
  const child = journals[0]!
  expect(child.header).toMatchObject({ origin: 'subagent', parentSession: d.agent.id })
  expect(foldSubagentDescriptor(child.snapshotEvents())).toMatchObject({ mode: 'one-shot' })
})

it('refuses to revive a finished advisor as an unrestricted child and leaves normal child resumes alone', async () => {
  const { driver, ctx, journals } = await setup(takeover)
  const d = driver()
  await d.start(); await d.ask()
  const id = journals[0]!.id
  const restored = driver(id, expert, d.agent.id)
  await expect(agentEvents(ctx, restored.agent).serial('agent/created', { source: 'resume' })).rejects.toThrow('expired')
  const normal = driver('normal-child', expert, d.agent.id)
  await agentEvents(ctx, normal.agent).serial('agent/created', { source: 'resume' })
  expect(normal.agent.model.current()).toEqual(expert)
})

it('hands off before any parent file operation and binds the child to all requested files', async () => {
  const { driver, activations, onChild, tools, completed } = await setup(takeover)
  const d = driver()
  const denied: boolean[] = []
  onChild(async child => {
    for (const file_path of ['parser.ts', 'tests/parser.spec.ts', 'unrelated.ts', '.env']) {
      denied.push(!!tools.checkGuards({ agent: child, name: 'edit', arguments: { file_path } } as ToolExecution))
    }
    return completed
  })
  await d.start('修复解析器和用例')
  const result = await d.ask('请处理接口与测试之间的阻碍', ['parser.ts', 'tests/parser.spec.ts'],
    { tried: '已验证入口\npassword=do-not-forward', ruledOut: '排除编码问题' })
  const brief = JSON.stringify(activations[0]!.prompt)
  expect(brief).toContain('已验证入口')
  expect(brief).toContain('排除编码问题')
  expect(brief).toContain('请处理接口与测试之间的阻碍')
  expect(brief).not.toContain('do-not-forward')
  expect(result).toContain('交还')
  expect(denied).toEqual([false, false, true, true])
  expect(activations).toHaveLength(1)
  expect(d.agent.model.current()).toEqual(executor)
})

it('can delegate discovery before the first edit and reuse multiple reads on automatic escalation', async () => {
  const { driver, activations } = await setup([takeover, guide, takeover])
  const first = driver()
  await first.start('修复导入错误'); await first.ask()
  expect(activations).toHaveLength(1)
  const second = driver('cross-file')
  await second.start('修正两个模块的参数')
  for (const file_path of ['in.ts', 'out.ts']) {
    second.tool('read', { file_path }); await second.next()
  }
  second.check(); await second.next(); second.check()
  expect(await second.next()).toContain('先验证空输入')
  second.check(); expect(await second.next()).toContain('交还')
  const prompt = JSON.stringify(activations[1]!.prompt)
  expect(prompt).toContain('in.ts'); expect(prompt).toContain('out.ts')
})

it.each(['FS_EDIT_NOT_FOUND', 'FS_AMBIGUOUS_EDIT', 'FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS', 'FS_NOT_FOUND'])(
  'allows a fresh scoped attempt after %s without treating the failed change as applied', async code => {
    const { driver, calls, activations } = await setup(takeover)
    const d = driver()
    await d.start()
    d.tool(code === 'FS_ALREADY_EXISTS' ? 'write' : 'edit', { file_path: 'parser.ts', new_string: 'unused edit' },
      'untrusted diagnostic', { name: 'FsError', code })
    expect(await d.ask()).toContain('交还')
    expect(JSON.stringify(activations[0]!.prompt)).toContain('parser.ts')
    expect(JSON.stringify(calls[0]!.messages)).not.toContain('unused edit')
  })

it.each(['FS_PERMISSION_DENIED', 'FS_SANDBOX_DENIED', 'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE', 'FS_ABORTED'])(
  'never turns a denied write into a handoff after %s, even if a later edit has a text mismatch', async code => {
    const { driver, activations } = await setup(takeover)
    const d = driver()
    await d.start()
    d.tool('write', { file_path: 'parser.ts' }, 'old_string was not found',
      { name: code.startsWith('APPROVAL_') ? 'ApprovalError' : 'FsError', code })
    d.tool('edit', { file_path: 'other.ts' }, '', { name: 'FsError', code: 'FS_EDIT_NOT_FOUND' })
    expect(await d.ask()).toContain('修正空输入分支')
    expect(activations).toHaveLength(0)
  })

it('will not hand off after an unclassified edit error, a read-only steer, or a manual model switch', async () => {
  const { driver, activations } = await setup(takeover)
  const d = driver()
  await d.start(); d.tool('edit', { file_path: 'x.ts' }, 'denied', true); await d.ask()
  d.edit(); await d.next(d.input('只分析之前结果')); await d.ask()
  d.switchTo(expert); expect(await d.ask()).toBeUndefined()
  expect(activations).toHaveLength(0)
})

it.each(['steer', 'model', 'deadline', 'unload'])('drains the outstanding activation and preserves the session on %s', async cause => {
  const deadline = new AbortController()
  if (cause === 'deadline') vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal)
  const { driver, activations, dispose, onChild, plugin } = await setup(takeover)
  const d = driver(); await d.start(); d.edit()
  const started = Promise.withResolvers<void>(), child = Promise.withResolvers<SubagentResult>()
  onChild(() => {
    dispose.mockImplementationOnce(async () => { child.resolve({ output: [], stopReason: 'aborted' }) })
    started.resolve()
    return child.promise
  })
  const result = d.ask(); await started.promise
  if (cause === 'steer') d.input('暂停，换个问题')
  if (cause === 'model') d.switchTo(expert)
  if (cause === 'deadline') deadline.abort()
  if (cause === 'unload') await plugin.dispose()
  expect(JSON.stringify(await result)).not.toContain('修正空输入分支')
  expect(dispose).toHaveBeenCalledOnce(); expect(activations).toHaveLength(1)
  expect(d.agent.model.current()).toEqual(cause === 'model' ? expert : executor)
})

it('records local and policy rejections exactly once, without spending calls or storing the question or a path', async () => {
  const { driver, ctx, calls } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', row => { outcomes.push(row.metrics) })
  const d = driver()
  await d.start()
  await expect(d.ask('private text', ['.env'])).rejects.toThrow()
  await expect(d.ask('private text', ['/outside/private.ts'])).rejects.toThrow()
  await expect(d.ask('')).rejects.toThrow()
  d.tool('ask_advisor', { question: 'hidden' }, 'private error', { name: 'ApprovalError', code: 'APPROVAL_REJECTED' })
  expect(calls).toHaveLength(0)
  expect(await d.ask()).toContain('先验证空输入')
  expect(await d.ask()).toContain('先验证空输入')
  d.tool('ask_advisor', { question: 'hidden' }, 'not available', true)
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(outcomes).toMatchObject([{ calls: 2, guidance: 2, rejections: { scope: 2, arguments: 1, permission: 1, budget: 1 } }])
  expect(JSON.stringify(outcomes)).not.toMatch(/hidden|private|\.env|outside/)
})

it('does not double-count the error result emitted after an advisor scope rejection', async () => {
  const { ctx, driver, calls } = await setup()
  const records: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', turn => { records.push(turn.metrics) })
  const d = driver('worker-rejected')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'r', text: '完成任务' } }), true)
  const args = { question: 'private question', files: ['../hidden.ts'] }
  const callId = ToolCallId('rejected')
  d.emit('tool/call', { turn: 1, step: 1, name: 'ask_advisor', callId, arguments: JSON.stringify(args) })
  const pipeline = new ToolExecutionPipeline(ctx)
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({ agent: d.agent, signal, modelSelection: executor })
  try {
    const prepared = await pipeline.prepare({ agent: d.agent, name: 'ask_advisor', callId, arguments: args, signal, toolSet })
    const dispatch = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
    const result = await pipeline.complete(prepared.exec, dispatch)
    expect(result.isError).toBe(true)
    d.emit('tool/result', { turn: 1, step: 1, message: { toolCallId: callId, isError: true, content: result.content } })
  } finally { toolSet.dispose() }
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(calls).toHaveLength(0)
  expect(records).toMatchObject([{ calls: 0, rejections: { scope: 1 } }])
  expect(JSON.stringify(records)).not.toMatch(/private|hidden|"tool"/)
})

it('counts provider usage, including failed attempts and the one-shot child, only on addressed parent turns', async () => {
  const { ctx, driver } = await setup(takeover)
  const observed: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', turn => { observed.push(turn.metrics) })
  const d = driver('worker-17')
  await d.start(JSON.stringify({ trigger: { trigger_id: 'abc', text: '修正解析器' } }), true)
  d.emit('assistant/message', { turn: 1, step: 1, message: { content: [] }, usage: { inputTokens: 11, outputTokens: 5, cacheReadTokens: 7 } })
  d.emit('assistant/attempt', { turn: 1, step: 2, stream: [{ type: 'chunk', chunk: { type: 'usage',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } } }] })
  d.emit('assistant/message', { turn: 1, step: 3, message: { content: [] } })
  d.edit(); d.check('1 passed'); await d.ask('private task')
  d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(observed).toHaveLength(1)
  expect(observed[0]).toMatchObject({ calls: 1, handoffs: 1, verification: 'unconfirmed',
    executor: { tokens: 26, missing: 1 }, advisor: { tokens: 36, missing: 0 } })
  expect(JSON.stringify(observed)).not.toMatch(/private task|parse.ts|修正解析器|test|small|large/)
})

it('distinguishes post-guidance checks from old successes, unrelated tests and unverified edits', async () => {
  const { ctx, driver } = await setup()
  const outcomes: unknown[] = []
  ctx.on('dsh-superagent/advisor-turn', turn => { outcomes.push(turn.metrics) })
  for (const scenario of ['passed', 'failed', 'stale', 'earlier', 'no-call']) {
    const d = driver(scenario)
    await d.start(); d.edit()
    if (scenario === 'earlier') d.check('1 passed')
    if (scenario !== 'no-call') await d.ask()
    if (scenario === 'failed') {
      d.check(); d.tool('bash', { command: 'pnpm test unrelated.spec.ts' }, '1 passed')
    } else if (scenario !== 'earlier') d.check('1 passed')
    if (scenario === 'stale') d.edit()
    d.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  expect(outcomes).toMatchObject([
    { guidance: 1, verification: 'passed', afterGuidance: true },
    { guidance: 1, verification: 'failed', afterGuidance: true },
    { verification: 'unconfirmed', afterGuidance: false },
    { verification: 'passed', afterGuidance: false },
    { calls: 0, verification: 'passed', afterGuidance: false },
  ])
})

it('treats malformed advice as unavailable and removes scoped tools when disabled', async () => {
  const { driver, plugin, activations } = await setup('{"action":"takeover","command":"unapproved"}')
  const d = driver(); await d.start(); d.edit()
  expect(JSON.stringify(await d.ask())).not.toContain('unapproved')
  await plugin.dispose()
  expect(await d.ask()).toBeUndefined(); expect(activations).toHaveLength(0)
})
