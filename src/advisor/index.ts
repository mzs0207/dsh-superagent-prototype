/** Independent DSH advisor. Parent model choices and request headers are never rewritten. */
import { relative, resolve } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-tools'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { repairInput, type RepairJobEvent, type SupervisorEvent } from '../supervisor/repair.ts'
import { AdvisorTurn, consult, type Reason } from './consult.ts'
import { brief, excerpt } from './evidence.ts'
import { candidateFile, scopedTarget } from './paths.ts'
import { needsPlan } from './intent.ts'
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
  function request(agent: Agent, run: AdvisorTurn, trigger: Reason | 'intent', signal: AbortSignal, input?: z.infer<typeof Question>) {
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
        scope = await evidenceScope(ctx, cwd, run, lifetime, input?.files)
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
      const reply = await consult(ctx.llm, run, reason, eligible, scope, lifetime, question)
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
      run.cancel = undefined
      pending.delete(work)
    })
    pending.add(work)
    return work
  }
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
      const executor = agent.model.current(), advisor = config.advisor.get()
      if (!executor || !advisor.provider || !advisor.model || matches(executor, advisor) ||
        session.header.origin === 'subagent' || session.header.delegationDepth ||
        session.header.agentPreset === 'dsh-superagent-router' || agent.id.startsWith('orchestrator-')) return
      runs.set(agent, new AdvisorTurn(event.time, event.data.turn, executor, advisor))
      return
    }
    const run = runs.get(agent)
    if (!run) return
    if (event.type === 'model/selection' && !matches(event.data, run.executor)) return close(agent)
    if (event.type === 'turn/end') {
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
      runs.get(agent)?.cancel?.abort()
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
    const reason = run.takeReason()
    const text = reason ? await request(agent, run, reason, signal) : run.takeNotice()
    if (!text || signal.aborted || !current(agent, run)) return decision
    const note = createUserMessage({ content: [{ type: 'text', text }],
      source: { kind: 'dsh-superagent-advisor', form: 'notice', summary: text.includes('临时接管') ? '模型顾问 · 临时接管结果' : '模型顾问 · 技术建议' } })
    return { ...decision, messages: [...decision.messages, note] }
  })
  ctx.on('agent/disposed', ({ agent }) => close(agent))
  ctx.effect(() => async () => {
    for (const agent of runs.keys()) close(agent)
    await Promise.allSettled(pending)
  })
}
