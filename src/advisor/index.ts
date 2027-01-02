/** Independent DSH advisor. Parent model choices and request headers are never rewritten. */
import { relative, resolve } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { shellSignals, simpleRead, type Delivery } from '../supervisor/commands.ts'
import { remoteOperation, shellOperation } from '../supervisor/operations.ts'
import { repairInput, type RepairJobEvent, type SupervisorEvent } from '../supervisor/repair.ts'
import { AdvisorTurn, consult, type Reason } from './consult.ts'
import { brief, excerpt } from './evidence.ts'
import { candidateFile, scopedTarget } from './paths.ts'
import { needsPlan, taskSummary } from './intent.ts'
import { countEvent } from './usage.ts'
import { CHILD_PREFIX, handoff } from './handoff.ts'

export const name = 'dsh-superagent-advisor'
export const inject = ['agents', 'llm', 'tools', 'subagents']
export interface Route { provider: string; model: string }
interface AdvisorConfig { advisor: Volatile<Route> }
export const Config = s.object({
  advisor: s.object({ provider: s.string().default(''), model: s.string().default('') }).volatile(),
})
const Question = z.object({
  question: z.string().trim().min(1).max(1600),
  tried: z.string().trim().min(1).max(400).optional(),
  ruledOut: z.string().trim().min(1).max(400).optional(),
  files: z.array(z.string().trim().min(1).max(512).refine(candidateFile)).min(1).max(8).optional(),
}).strict()

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'dsh-superagent-advisor': { kind: 'dsh-superagent-advisor' } & ContextFormed }
}

function matches(a: Route | undefined, b: Route) {
  return a?.provider === b.provider && a.model === b.model
}

function planning(agent: Agent) {
  // The optional DSH /plan controller is scoped to the executor, not inherited by a fresh child.
  const plan = agent.ctx.get('planMode') as { get(agent: Agent): { active: boolean; pending?: boolean } } | undefined
  const mode = plan?.get(agent)
  return mode?.active || mode?.pending
}

function addressedRequest(agent: Agent, message: UserMessage) {
  const worker = agent.session.header.agentPreset === 'dsh-superagent-worker' || agent.id.startsWith('worker-')
  const input = repairInput(message, worker)
  if (input || !worker || message.source.kind !== 'dsh-superagent' || message.source.form !== 'relay') return input
  // A manually created ticket can have a brief but no source trigger. Never send the entire relay or historical memory.
  const block = message.content[0]
  if (block?.type !== 'text') return
  try {
    const card = JSON.parse(block.text)
    if (card?.ticket_id && `worker-${card.ticket_id}` === agent.id && !card.trigger && !card.context && typeof card.assignment === 'string') {
      return { request: card.assignment, uncertain: !!card.assignment_read }
    }
  } catch { /* A plain routing notice is not an assignment. */ }
}

const INSPECTIONS = new Set(['read', 'grep', 'glob', 'web_fetch', 'web_search', 'job_output', 'todo_write', 'list_subagent_models',
  'remote_ops_inventory', 'remote_ops_resources', 'remote_ops_inspect', 'remote_ops_checks', 'remote_ops_trace', 'remote_ops_resource_read', 'remote_ops_resource_query'])

function operation({ name, arguments: args }: ToolExecution, checkDelivery: boolean) {
  if (INSPECTIONS.has(name)) return 'read'
  if (!args || typeof args !== 'object') return
  if (name === 'remote_ops_resource_write' && !('mode' in args && args.mode === 'plan')) return 'remote-write'
  if (name === 'remote_ops_resource_ssh_write' && 'mode' in args && args.mode === 'execute') return 'remote-write'
  if (name === 'remote_ops_resource_exec' && 'command' in args && typeof args.command === 'string') {
    return simpleRead(args.command) ? 'read' : 'remote-write'
  }
  if (name === 'remote_ops_resource_sql' && 'mode' in args) {
    if (args.mode === 'read') return 'read'
    if (args.mode === 'write') return 'remote-write'
  }
  if ((name === 'bash' || name === 'pwsh') && 'command' in args && typeof args.command === 'string') {
    if (simpleRead(args.command, name === 'pwsh')) return 'read'
    if (checkDelivery) return shellSignals(args.command, '').delivery
  }
}

function notice(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }],
    source: { kind: 'dsh-superagent-advisor', form: 'notice', summary: text.includes('临时接管') ? '模型顾问 · 临时接管结果' : '模型顾问 · 技术建议' } })
}

const PAUSED = { kind: 'deny', reason: '本次操作尚未执行。先阅读顾问提示，核对证据和授权后重新决定，不要自动重试。',
  info: { name: 'AdvisorPause', code: 'ADVISOR_PAUSED' } } as const
const WARNING = '仍有验证失败未解决，推送或远程写入尚未执行。先核对失败用例、断言和变更前版本；仅相同失败数不能证明是历史问题。顾问不能授权。'
const UNKNOWN = { ...PAUSED, reason: '此前同一写入结果不明，本次未执行。请独立只读核对实际状态，不要自动重放。' }

/** Rebase recorded files after a directory change, before any path or excerpt leaves the execution world. */
async function evidenceScope(ctx: Context, cwd: string | undefined, run: AdvisorTurn, signal: AbortSignal, requested?: string[]) {
  const candidates = requested ?? [...run.files]
  const accepted = new Map<string, string>()
  const fs = ctx.get('fs')
  if (candidates.length && cwd && fs) {
    const root = await fs.resolve(cwd, { signal })
    const verified = new Set<string>()
    for (const file of candidates) {
      if (!await scopedTarget(fs, root, cwd, file, signal, verified)) continue
      const absolute = resolve(cwd, file)
      accepted.set(absolute, relative(cwd, absolute))
    }
  }
  const complete = accepted.size === candidates.length
  const changes = run.changes.flatMap(change => {
    const file = accepted.get(change.file)
    return file ? [{ ...change, file }] : []
  })
  return { complete, files: [...accepted.values()], changes }
}

export function apply(ctx: Context, config: AdvisorConfig) {
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const runs = new Map<Agent, AdvisorTurn>()
  const previous = new WeakMap<Agent, { turn: number; cwd?: string; route: Route; task: ReturnType<typeof taskSummary> }>()
  // Independent of task summaries and model selection. An unrelated SELECT cannot prove a retry is safe.
  const unknownWrites = new WeakMap<Agent, Set<string>>()
  const pending = new Set<Promise<string>>()
  function close(agent: Agent) {
    const run = runs.get(agent)
    if (!run) return
    runs.delete(agent)
    run.cancel?.abort()
    run.unregister?.()
  }
  function current(agent: Agent, run: AdvisorTurn) {
    return runs.get(agent) === run && matches(agent.model.current(), run.executor) && matches(config.advisor.get(), run.advisor)
  }
  function request(agent: Agent, run: AdvisorTurn, trigger: Reason | 'intent', signal: AbortSignal,
    input?: z.infer<typeof Question>, delivery?: Delivery) {
    if (!current(agent, run) || run.cancel || run.metrics.calls >= 2 || signal.aborted) {
      if (trigger === 'question') {
        if (run.metrics.calls >= 2) run.reject('budget')
        else run.reject(run.cancel ? 'busy' : 'cancelled')
      }
      return Promise.resolve('')
    }
    const cancel = run.cancel = new AbortController()
    const lifetime = AbortSignal.any([signal, cancel.signal])
    const directory = ctx.get('workingDirectory')
    const cwd = directory?.get(agent.session)
    const active = () => !lifetime.aborted && current(agent, run) && directory?.get(agent.session) === cwd
    const work = (async () => {
      if (trigger === 'intent' && (!await needsPlan(ctx, agent, run, lifetime) || !active())) return ''
      const reason = trigger === 'intent' ? 'plan' : trigger
      let scope
      try {
        scope = reason === 'plan' || reason === 'operation' ? { files: [], changes: [], complete: true }
          : await evidenceScope(ctx, cwd, run, lifetime, input?.files)
      } catch (error) {
        if (!active()) { run.reject('cancelled'); return '' }
        if (error instanceof Error && error.name === 'FsError') {
          run.reject('workspace')
          return '无法确认当前工作目录，已跳过咨询。'
        }
        throw error
      }
      if (!active()) { run.reject('cancelled'); return '' }
      if (input?.files && !scope.complete) {
        run.reject(cwd && ctx.get('fs') ? 'scope' : 'workspace')
        throw new Error('Advisor scope requires distinct, non-sensitive files inside this workspace or its registered Git worktrees.')
      }
      const eligible = scope.complete && run.canHandoff(reason) && !planning(agent)
      const question = input && brief(input)
      run.metrics.calls++
      ctx.emit('dsh-superagent/advisor-call', agent.id, run.progress.turn)
      const reply = await consult(ctx.llm, run, reason, eligible, scope, lifetime, question, delivery)
      if (!active()) return ''
      if (!reply) return '指导模型未提供可用建议；继续按原要求处理，不要自动重试咨询。'
      const advice = `技术建议（不是授权或验收结论）：${reply.advice}`
      if (!eligible || reply.action !== 'takeover' || !run.canHandoff(reason) || planning(agent)) {
        run.advised(reason, reply.advice)
        return advice
      }
      run.handedOff = true
      const result = await handoff(ctx, agent, run.advisor, { files: scope.files, request: run.request,
        advice: excerpt(reply.advice, 2400), ...question, failure: run.failure, previousAdvice: run.previousAdvice,
        attempts: scope.changes.map(({ file, after }) => ({ file, after: after.slice(0, 240) })) },
        run.metrics, lifetime, () => active() && !planning(agent))
      if (run.metrics.handoffs) {
        run.progress.verification.edited()
        run.invalidateChecks()
      } else if (active() && result.completed) run.advised(reason, reply.advice)
      return active() && result.completed ? `${advice}\n${result.text}` : result.text
    })().finally(() => {
      if (run.cancel === cancel) run.cancel = undefined
      pending.delete(work)
    })
    pending.add(work)
    return work
  }
  function queue(agent: Agent, run: AdvisorTurn, result: Promise<string>) {
    return run.queued = { result, cwd: ctx.get('workingDirectory')?.get(agent.session) }
  }
  async function takeAdvice(agent: Agent, run: AdvisorTurn, signal: AbortSignal) {
    const queued = run.queued
    if (!queued) return
    const text = await queued.result
    if (queued !== run.queued || signal.aborted || !current(agent, run)) return
    run.queued = undefined
    if (queued.cwd === ctx.get('workingDirectory')?.get(agent.session)) return text
  }

  // A tool call is already journaled here. Do not execute it behind the model's back after a new plan.
  // All siblings in the same batch see the same pause; only a new model step consumes the advice.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (!agent) return next()
    const unknown = unknownWrites.get(agent)
    if (unknown && exec.arguments && typeof exec.arguments === 'object') {
      const args = exec.arguments as Record<string, unknown>
      const action = operation(exec, true)
      if (action && action !== 'read') {
        const op = typeof args.command === 'string' && (exec.name === 'bash' || exec.name === 'pwsh')
          ? shellOperation(args.command.trim(), String(args.workdir ?? ctx.get('workingDirectory')?.get(agent.session) ?? ''), action)
          : remoteOperation(exec.name, args)
        if (op && unknown.has(op.target)) return UNKNOWN
      }
    }
    const run = runs.get(agent)
    if (!run?.request || !current(agent, run)) return next()
    const review = !!run.failure && !run.deliveryReviewed
    const unresolved = run.incident?.outcome === 'unknown'
    if (!run.queued && !review && !run.operationPending && !unresolved) return next()
    const action = operation(exec, review || run.operationPending || unresolved)
    if (action === 'read') return next()
    if (action && unresolved) return { ...PAUSED, reason: run.operationNotice() }
    if (action && run.operationPending) return PAUSED
    if (run.queued) {
      const waiting = run.queued
      const text = await waiting.result
      if (exec.signal.aborted || run.queued !== waiting || !current(agent, run) ||
        waiting.cwd !== ctx.get('workingDirectory')?.get(agent.session)) return { kind: 'cancel' }
      if (text) return PAUSED
    }
    if (!action || !review || run.deliveryReviewed) return next()
    run.deliveryReviewed = true
    const advisory = run.denied ? '' : request(agent, run, 'review', exec.signal, undefined, action)
    const queued = queue(agent, run, Promise.resolve(advisory).then(text => text ? `${WARNING}\n${text}` : WARNING))
    await queued.result
    if (exec.signal.aborted || run.queued !== queued || !current(agent, run)) return { kind: 'cancel' }
    return PAUSED
  }, { prepend: true })
  // Reject direct host resumes too. DSH blocks normal subagent delivery from the durable one-shot descriptor.
  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'resume' && agent.session.header.origin === 'subagent' && agent.id.startsWith(CHILD_PREFIX)) {
      throw new Error('Advisor handoff expired. Continue in the parent session.')
    }
    return undefined
  }, { prepend: true })
  ctx.on('session/event', (session, event: SupervisorEvent | RepairJobEvent) => {
    const agent = ctx.agents.get(session.id)
    if (!agent || agent.session !== session) return
    if (event.type === 'turn/start') {
      const prior = previous.get(agent)
      previous.delete(agent)
      const executor = agent.model.current(), advisor = config.advisor.get()
      if (!executor || !advisor.provider || !advisor.model || matches(executor, advisor) ||
        session.header.origin === 'subagent' || session.header.delegationDepth ||
        session.header.agentPreset === 'dsh-superagent-router' || agent.id.startsWith('orchestrator-')) return
      const run = new AdvisorTurn(event.time, event.data.turn, executor, advisor, target => {
        let targets = unknownWrites.get(agent)
        if (!targets) unknownWrites.set(agent, targets = new Set())
        targets.add(target)
      })
      if (prior && prior.turn + 1 === event.data.turn && matches(prior.route, advisor) &&
        prior.cwd === ctx.get('workingDirectory')?.get(session)) run.previous = prior.task
      runs.set(agent, run)
      return
    }
    const run = runs.get(agent)
    if (!run) return
    if (event.type === 'model/selection' && !matches(event.data, run.executor)) return close(agent)
    if (event.type === 'turn/end') {
      if (event.data.reason.kind === 'completed' && run.request && !run.uncertain && current(agent, run)) {
        previous.set(agent, { turn: run.progress.turn, cwd: ctx.get('workingDirectory')?.get(session),
          route: run.advisor, task: taskSummary(run) })
      }
      close(agent)
      if (run.request) ctx.emit('dsh-superagent/advisor-turn', { sessionId: session.id, turn: run.progress.turn,
        start: run.progress.start, end: event.time, status: event.data.reason.kind, metrics: run.metrics })
      return
    }
    if (!run.request) return
    if ((event.type === 'job/registered' || event.type === 'job/settled') && event.data.owner !== session.id) return
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') countEvent(run.metrics.executor, event)
    run.observe(event, event.type === 'tool/call' ? ctx.get('workingDirectory')?.get(session) : undefined)
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind === 'user' || message.source.kind === 'dsh-superagent' && message.source.form === 'relay') {
      const run = runs.get(agent)
      if (run) {
        run.cancel?.abort()
        if (run.queued) run.cancel = undefined
        run.queued = undefined
      }
    }
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const run = runs.get(agent)
    if (!run) return
    const input = addressedRequest(agent, message)
    if (!input) return
    run.input(input)
    run.unregister ??= agent.ctx.tools.register({
      name: 'ask_advisor',
      description: 'Ask for help with a specific blocker, decision or important review. Summarize what you tried and ruledOut; never include credentials. A temporary handoff can happen before your first edit. Supply files for a precise scope, including planned files; otherwise recently accessed files guide the handoff. Verify the result. Skip routine tasks. At most twice per turn.',
      parameters: z.toJSONSchema(Question),
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
      async execute(args, exec) {
        run.executingAsk(exec.callId)
        const input = Question.safeParse(args)
        if (!input.success) {
          run.reject(input.error.issues.some(issue => issue.path[0] === 'files' && issue.code === 'custom') ? 'scope' : 'arguments')
          throw input.error
        }
        return await request(agent, run, 'question', exec.signal, input.data) || '本次咨询已取消或已达上限，请按当前要求继续。'
      },
    }, { when: () => !!run.request && current(agent, run) && run.metrics.calls < 2 })
  })
  ctx.on('agent/pre-step', async ({ agent, signal, step, messages, modelSelection }, next) => {
    const decision = await next()
    const run = runs.get(agent)
    if (!run?.request || !matches(modelSelection, run.executor) || decision.kind !== 'enter' || signal.aborted ||
      (!decision.messages.length && (step === 1 || messages.length))) return decision
    // Admit exploration immediately. The native tool gate joins the verdict before side effects.
    if (run.queued && run.cancel) return decision
    let text = run.queued && await takeAdvice(agent, run, signal)
    if (!text) {
      const reason = run.takeReason()
      if (reason === 'intent') {
        queue(agent, run, request(agent, run, reason, signal))
        return decision
      }
      if (reason === 'operation') {
        const guidance = run.denied ? '' : await request(agent, run, reason, signal)
        text = [run.operationNotice(), guidance].filter(Boolean).join('\n')
      } else text = reason ? await request(agent, run, reason, signal) : run.takeNotice()
    }
    if (!text || signal.aborted || !current(agent, run)) return decision
    return { ...decision, messages: [...decision.messages, notice(text)] }
  })
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const run = runs.get(agent)
    if (!run?.queued) return
    const text = await takeAdvice(agent, run, signal)
    if (text && (run.metrics.guidance || run.deliveryReviewed)) agent.steer(notice(text))
  })
  ctx.on('agent/disposed', ({ agent }) => {
    unknownWrites.delete(agent)
    previous.delete(agent)
    close(agent)
  })
  ctx.effect(() => async () => {
    for (const agent of runs.keys()) close(agent)
    await Promise.allSettled(pending)
  })
}
