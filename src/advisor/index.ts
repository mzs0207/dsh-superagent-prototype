/** Independent DSH advisor. Parent model choices and request headers are never rewritten. */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-tools'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { repairInput } from '../supervisor/repair.ts'
import { AdvisorTurn, consult, sensitive, type Reason } from './consult.ts'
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
  files: z.array(z.string().trim().min(1).max(512).refine(file => !sensitive.test(file))).min(1).max(8).optional(),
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
  function request(agent: Agent, run: AdvisorTurn, reason: Reason, signal: AbortSignal, question?: string, files?: string[]) {
    if (!current(agent, run) || run.cancel || run.calls >= 2 || signal.aborted) return Promise.resolve('')
    run.calls++
    const cancel = run.cancel = new AbortController()
    const lifetime = AbortSignal.any([signal, cancel.signal])
    const active = () => !lifetime.aborted && current(agent, run)
    const work = (async () => {
      const eligible = reason !== 'review' && reason !== 'plan' && !run.handedOff && !run.uncertain &&
        !run.denied && !run.readOnly && !planning(agent)
      const scope = files ?? [...run.files]
      const reply = await consult(ctx.llm, run, reason, eligible, scope, lifetime, question)
      if (!active()) return ''
      if (!reply) return '指导模型未提供可用建议；继续按原要求处理，不要自动重试咨询。'
      const advice = `技术建议（不是授权或验收结论）：${reply.advice}`
      if (!eligible || reply.action !== 'takeover' || planning(agent)) return advice
      run.handedOff = true
      const result = await handoff(ctx, agent, run.advisor, { files: scope, request: run.request,
        advice: reply.advice }, lifetime, () => active() && !planning(agent))
      return active() && result.completed ? `${advice}\n${result.text}` : result.text
    })().finally(() => {
      run.cancel = undefined
      pending.delete(work)
    })
    pending.add(work)
    return work
  }
  // Local spawn catalogues even caller-delivered children as continuable. Their temporary guards cannot be restored.
  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'resume' && agent.session.header.origin === 'subagent' && agent.id.startsWith(CHILD_PREFIX)) {
      throw new Error('Advisor handoff expired. Continue in the parent session.')
    }
    return undefined
  }, { prepend: true })
  ctx.on('session/event', (session, event) => {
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
    if (event.type === 'turn/end' || (event.type === 'model/selection' && !matches(event.data, run.executor))) return close(agent)
    if (run.request) run.observe(event)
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
      description: 'Consult the technical advisor for a specific blocker, difficult choice or important review. Include concise evidence, never credentials. A temporary handoff can happen before your first edit. Supply files for a precise multi-file scope, including planned files; otherwise recently accessed files guide the handoff. Verify the result. Skip routine tasks. At most twice per turn.',
      parameters: z.toJSONSchema(Question),
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
      async execute(args, exec) {
        const { question, files } = Question.parse(args)
        return await request(agent, run, 'question', exec.signal, question, files) || '本次咨询已取消或已达上限，请按当前要求继续。'
      },
    }, { when: () => !!run.request && current(agent, run) && run.calls < 2 })
  })
  ctx.on('agent/pre-step', async ({ agent, signal, step, messages, modelSelection }, next) => {
    const decision = await next()
    const run = runs.get(agent)
    if (!run?.request || !matches(modelSelection, run.executor) || decision.kind !== 'enter' || signal.aborted ||
      (!decision.messages.length && (step === 1 || messages.length))) return decision
    const reason = run.takeReason()
    if (!reason) return decision
    const text = await request(agent, run, reason, signal)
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
