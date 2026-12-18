/** Shared repair policy for native conversations and ticket workers. Never wake an agent to deliver a reminder. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ticketOfSession } from '../executor/dsh.ts'
import type { OptimizationLedger } from './optimization.ts'
import { RepairTurn, repairInput, type RepairContext, type RepairJobEvent } from './repair.ts'
import { RepairEffort } from './repair-effort.ts'
import type { Store } from './store.ts'

// The preset supplies dsh-tool-jobs; its notification is not an instruction from a person.
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'tool-jobs': { kind: 'tool-jobs' } & ContextFormed }
}

// The compaction plugin is optional and supplies these journal events at runtime.
type SummaryEvent = { type: 'compaction/start'; data: { turn: number | null } } |
  { type: 'compaction/end'; data: { turn: number | null; error?: string } }
const PAUSE = '连续压缩失败，已暂停同一模型的自动摘要 5 分钟。保留原会话与工作区，不要重做已完成的操作。先保存关键结论、改动和未完成验证；可手动压缩或换用容量合适的摘要模型。'

class SummaryGuard {
  private route?: string
  private failures = 0
  private until = 0
  private manual = false
  private skipped = false
  notice?: string
  pendingId?: string

  admit(provider: string, model: string, run: RepairTurn) {
    const route = JSON.stringify([provider, model])
    if (this.manual) return
    if (this.route !== route || this.until && Date.now() >= this.until) {
      this.route = route
      this.failures = this.until = 0
    }
    if (this.until) {
      run.metrics.skippedCompactions++
      this.skipped = true
      // Pressure compaction can continue the turn; model switches must fail closed, not accept a fake summary.
      throw new Error(PAUSE)
    }
  }

  observe(event: SummaryEvent, run?: RepairTurn) {
    this.manual = event.data.turn === null
    if (event.type === 'compaction/start') { this.skipped = false; return }
    if (event.data.error === undefined) {
      this.failures = this.until = 0
      this.notice = undefined
    } else if (!this.manual && run && !this.skipped && !/abort|cancel|"kind":"user"/i.test(event.data.error)) {
      run.metrics.compactionFailures++
      if (++this.failures === 2) {
        this.until = Date.now() + 300_000
        this.notice = `${PAUSE} ${run.progress}`
      }
    }
  }
}

interface State {
  worker?: string
  prior?: RepairContext
  testJobs: Set<string>
  guard: SummaryGuard
  run?: RepairTurn
  effort?: RepairEffort
}

function notice(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }],
    source: { kind: 'dsh-superagent', form: 'notice', summary: '修复范围与验证提醒' } })
}

export function installConvergence(ctx: Context, masterId: string, store: Store, ledger: OptimizationLedger) {
  const states = new Map<Agent, State>()
  const checkpoints = new Set<Promise<void>>()
  function effortFor(agent: Agent) {
    return new RepairEffort(agent, store, cleanup => {
      // Manual selections are observed during publication. Let all persistence listeners enqueue the event first.
      const checkpoint = Promise.resolve().then(async () => {
        if (!await ctx.sessions.flush(agent.session)) throw new Error('No session durability listener')
        cleanup()
      }).catch(() => {
        ctx.logger.warn('Unable to checkpoint restored reasoning effort; retaining the recovery marker')
      }).finally(() => checkpoints.delete(checkpoint))
      checkpoints.add(checkpoint)
    })
  }
  function eligible(agent: Agent) {
    const { origin, agentPreset } = agent.session.header
    return agent.id !== masterId && agentPreset !== 'dsh-superagent-router' && origin !== 'subagent'
  }
  function observe(session: Session, event: SessionEvent | SummaryEvent | RepairJobEvent) {
    const agent = ctx.agents.get(session.id)
    if (!agent || agent.session !== session) return
    let state = states.get(agent)
    if (event.type === 'turn/start') {
      if (!state) {
        if (!eligible(agent)) return
        const worker = ticketOfSession(agent.id)
        if (worker && !store.tickets.get(worker)) return
        state = { worker, testJobs: new Set(), guard: new SummaryGuard() }
        states.set(agent, state)
      }
      state.run = new RepairTurn(event.time, event.data.turn, state.prior)
      state.effort = effortFor(agent)
      return
    }
    if (!state) return
    const { run, effort } = state
    if (event.type === 'compaction/start' || event.type === 'compaction/end') return state.guard.observe(event, run)
    if (event.type === 'job/registered' || event.type === 'job/settled') {
      if (event.data.owner !== session.id || !RepairTurn.failedJob(state.testJobs, event, run)) return
      // DSH records settlement before publishing the notice that wakes an idle owner.
      if (!run) { state.prior = 'failed-test'; return }
      run.failedCheck()
    } else {
      if (!run || !effort) return
      if (event.type === 'user/message' && event.data.id === state.guard.pendingId) {
        state.guard.notice = state.guard.pendingId = undefined
      }
      if (event.type === 'model/selection') { effort.selectionChanged(); return }
      if (event.type === 'turn/end') {
        state.prior = run.continuation(event.data.reason.kind === 'completed')
        state.run = undefined
        if (run.enteredRepair || run.metrics.compactionFailures || run.metrics.skippedCompactions) {
          ledger.repairTurn(agent.id, state.worker, run.turn, run.start, event.time, event.data.reason.kind, run.metrics)
        }
      } else {
        run.observe(event)
        if (event.type === 'step/start' && effort.reduced) run.metrics.reducedSteps++
        if (event.type !== 'tool/result' || (!run.active && !effort.reduced)) return
      }
    }
    if (!effort) return
    // Session publication rejects nested appends. The driver awaits tool settlement/turn completion before capturing the next selection.
    queueMicrotask(() => {
      if (states.get(agent)?.effort !== effort) return
      try { effort.adjust(state.run === run ? run.target : undefined) }
      catch { ctx.logger.warn('Automatic reasoning adjustment unavailable; retaining the current model') }
    })
  }

  const dispose = [
    ctx.on('agent/created', ({ agent }) => {
      if (eligible(agent)) effortFor(agent).recover()
      return undefined
    }),
    ctx.on('agent/disposed', ({ agent }) => { states.delete(agent) }),
    ctx.on('session/event', observe),
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const state = states.get(agent)
      if (!state?.run) return
      if (state.prior === 'failed-test' && message.source.kind === 'tool-jobs') state.run.failedCheck()
      const input = repairInput(message, !!state.worker)
      if (input === undefined) return
      state.run.input(input)
      if (!state.run.target) state.effort?.restore()
    }),
    ctx.on('agent/pre-step', async ({ agent, signal, step, modelSelection }, next) => {
      const decision = await next()
      const state = states.get(agent)
      if (!state?.run || signal.aborted || decision.kind !== 'enter' || (step === 1 && !decision.messages.length)) return decision
      if (state.run.active) state.effort?.prepare(ctx, modelSelection, signal)
      const notes = [state.guard.notice, state.run.takeNotes()].filter(Boolean).join('\n')
      if (!notes) return decision
      const message = notice(notes)
      if (state.guard.notice) state.guard.pendingId = message.id
      return { ...decision, messages: [...decision.messages, message] }
    }, { prepend: true }),
    ctx.on('agent/status', ({ agent, status }) => {
      const state = states.get(agent)
      if (status !== 'idle' || !state) return
      state.effort?.restore()
      if (state.guard.notice) {
        // A failed model switch can prevent the whole accepted batch from reaching history.
        agent.session.append('user/message', notice(state.guard.notice), { surfaceOp: 'append' })
        state.guard.notice = undefined
      }
    }),
    ctx.on('llm/stream', (options, next) => {
      if (options.purpose === 'compaction' && options.sessionId) {
        const agent = ctx.agents.get(options.sessionId), state = agent && states.get(agent)
        if (state?.run) state.guard.admit(options.provider, options.model, state.run)
      }
      return next()
    }),
  ]
  return async () => {
    for (const stop of dispose) stop()
    for (const state of states.values()) state.effort?.restore()
    states.clear()
    await Promise.all(checkpoints)
  }
}
