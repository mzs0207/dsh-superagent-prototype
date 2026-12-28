import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent, type CreateAgentOptions, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, LlmAdapter, LlmRuntime, ToolCallId, type GenerateOptions, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { foldSubagentDescriptor, type SubagentActivationSpec, type SubagentProvider, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, expect, it, vi } from 'vitest'
import * as advisor from '../src/advisor/index.ts'
import { scopedTarget } from '../src/advisor/paths.ts'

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
    async *stream(request: GenerateOptions): AsyncGenerator<StreamChunk> {
      calls.push(request)
      const text = typeof answer === 'string' ? answer : answer[calls.length - 1]!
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
    readBytes: (file: string) => readFile(file),
  } : {
    resolve: async (path: string) => path, contains: (_root: string, path: string) => !path.startsWith('../'),
    processPath: (path: string) => `/workspace/${path}`, stat: async () => undefined,
  })
  for (const name of ['subagent', 'read', 'edit', 'write', 'glob', 'bash']) tools.register({ name, description: name,
    parameters: { type: 'object' }, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'ok' })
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
    const agent = { id: session.id, session, model: { current: () => route }, options: {} } as Agent
    Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
    agents.set(id, agent)
    const events = agentEvents(ctx, agent)
    const signal = new AbortController().signal
    let step = 0, seq = 0, time = 1000
    const emit = (type: string, data: object) => ctx.emit('session/event', session, { type, time, data, seq: ++seq } as never)
    function input(text: string, relay = false) {
      const message = createUserMessage({ content: [{ type: 'text', text }], source: relay
        ? { kind: 'dsh-superagent', form: 'relay' } : { kind: 'user' } })
      events.emit('agent/inbox/inserted', { message })
      events.emit('agent/inbox/claimed', { message, turn: 1 })
      return message
    }
    function start(text = '修正空输入', relay = false) {
      emit('turn/start', { turn: 1 })
      return next(input(text, relay))
    }
    async function next(message?: UserMessage) {
      const messages = message ? [message] : []
      const decision = await events.waterfall('agent/pre-step', { turn: 1, step: ++step, signal, messages, modelSelection: route },
        async () => ({ kind: 'enter' as const, messages }))
      if (decision.kind !== 'enter') throw new Error('unexpected step rejection')
      emit('step/start', { turn: 1, step })
      return decision.messages.filter(item => item !== message).flatMap(item => item.content.map(block => block.type === 'text' ? block.text : '')).join('')
    }
    function tool(name: string, args: object, text = '', failure: boolean | { name: string; code: string } = false, ms = 0) {
      const callId = `call-${seq}`
      emit('tool/call', { turn: 1, step, callId, name, arguments: JSON.stringify(args) })
      time += ms
      emit('tool/result', { turn: 1, step, message: { toolCallId: callId, content: [{ type: 'text', text }], isError: !!failure },
        ...(typeof failure === 'object' ? { error: failure } : {}) })
      emit('step/end', { turn: 1, step })
    }
    async function ask(question = '该如何处理空输入？', files?: string[], brief?: { tried: string; ruledOut: string }) {
      const set = await tools.resolve({ agent, signal, modelSelection: route })
      try {
        return await tools.executable('ask_advisor', agent, set)?.execute({ question, files, ...brief }, { agent, signal, toolSet: set } as ToolRunContext)
      } finally { set.dispose() }
    }
    const edit = (file_path = 'src/parse.ts') => tool('edit', { file_path, old_string: 'return x', new_string: 'return x.trim()' })
    const check = (result = '1 failed') => tool('bash', { command: 'pnpm test parse.spec.ts' }, result)
    return { start, input, next, emit, tool, edit, check, ask, agent, switchTo: (model: ModelSelection) => { route = model; emit('model/selection', model) } }
  }
  return { ctx, tools, calls, activations, journals, plugin, driver, dispose, completed,
    moveTo: (path: string) => { cwd = path },
    onChild: (fn: typeof childRun) => { childRun = fn } }
}

it('spends no advisor calls on simple work, unconfigured advisors, router, subagents or the advisor itself', async () => {
  const { driver, calls } = await setup()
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

it('keeps simple deployment and access lookups local, not design or implementation requests', async () => {
  const { driver, calls } = await setup(plan)
  for (const task of ['帮我查一下服务部署在哪，给个文档链接', '为什么这个接口没有权限？', '查看生产环境的部署地址',
    '只读，排查鉴权失败的原因', '只查权限，不要修改', '查询迁移状态', 'Where is the production deployment?', 'Check the current auth configuration']) {
    const d = driver(task)
    await d.start(task)
  }
  const worker = driver('worker-lookup')
  await worker.start(JSON.stringify({ trigger: { trigger_id: 'r', text: '查询生产环境配置' } }), true)
  expect(calls).toHaveLength(0)
  for (const task of ['修复鉴权失败的问题', '先查权限再修改校验', '如何设计权限迁移方案？', '请部署到生产环境', '重构登录模块']) {
    expect(await driver(task).start(task)).toContain('保留解析行为')
  }
  const explicit = await setup()
  expect(await explicit.driver().start('@advisor 为什么授权失败？')).toContain('先验证空输入')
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

it('tracks evidence, manual scope and handoff only in a linked checkout, including a change of cwd', async () => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'advisor-root-')))
  const worktree = join(repo, '.worktrees', 'feature')
  const relative = '.worktrees/feature/parser.ts'
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
    git('init', '-q')
    git('worktree', 'add', '--orphan', '-b', 'feature', worktree)
    await writeFile(join(repo, relative), 'return x')
    await writeFile(join(repo, 'private.ts'), 'outside checkout')
    await symlink(join(repo, 'private.ts'), join(worktree, 'link.ts'))
    await mkdir(join(repo, '.worktrees', 'fake'))
    await writeFile(join(repo, '.worktrees', 'fake', '.git'), await readFile(join(worktree, '.git')))
    await writeFile(join(repo, '.worktrees', 'fake', 'parser.ts'), 'fake')
    const { driver, calls, activations, onChild, completed, moveTo, ctx } = await setup([takeover, guide], { advisor: expert }, repo)
    const d = driver()
    await d.start(); d.edit(relative)
    for (const unsafe of ['.worktrees/fake/parser.ts', '.worktrees/feature/link.ts', '../private.ts']) {
      await expect(d.ask('核实范围', [unsafe])).rejects.toThrow()
    }
    for (const name of ['.env', '.git', 'secret.yml', 'private-key.pem']) {
      await expect(d.ask('核实范围', [`.worktrees/feature/${name}`])).rejects.toThrow()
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
    await d.ask('核对修改', ['parser.ts'])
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
  d.tool('remote_ops_resource_sql', { mode: 'read', resource: 'db' }, 'result', false, 182_000)
  await d.next()
  d.tool('bash', { command: 'PYTHONPATH=src "$PY" -m pytest tests -q' }, '3 passed', false, 182_000)
  await d.next()
  expect(calls).toHaveLength(0)
  d.tool('bash', { command: 'git status' }, 'unchanged', false, 181_000)
  expect(await d.next()).toContain('先验证空输入')
})

it('gives a scoped plan without treating its file suggestions as permissions', async () => {
  const { driver, calls, activations } = await setup(plan)
  const d = driver()
  const note = await d.start('重构解析器')
  for (const part of ['保留解析行为', 'src/parse.ts', '拆出校验', '复用解析器', '不改变返回值', '空输入仍返回空串'])
    expect(note).toContain(part)
  d.edit(); d.edit('tests/parse.spec.ts'); d.check('1 passed'); await d.next()
  expect(calls).toHaveLength(1)
  expect(activations).toHaveLength(0)
})

it('rejects incomplete or actionable instructions in a planning response', async () => {
  const { driver, activations } = await setup(takeover)
  const note = await driver().start('重构解析器')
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
