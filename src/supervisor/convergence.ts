/** Supervise every agent turn. Only retained user input warrants a wake. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, isAgentLoopRequest, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { ticketOfSession } from '../executor/dsh.ts'
import type { OptimizationLedger } from '../app/optimization.ts'
import { Advisor } from './judge.ts'
import { StreamWatch, STALLED } from './stream.ts'
import type { SupervisorConfig } from './index.ts'
import { RepairTurn, repairInput, type RepairContext, type RepairJobEvent, type RepairJobs, type SupervisorEvent } from './repair.ts'
import { RepairEffort } from './repair-effort.ts'
import type { Store } from '../app/store.ts'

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
  jobs: RepairJobs
  guard: SummaryGuard
  run?: RepairTurn
  effort?: RepairEffort
  advisor?: Advisor
  watch?: StreamWatch
}

function notice(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }],
    source: { kind: 'dsh-superagent', form: 'notice', summary: '任务监督与验证提醒' } })
}

export function installConvergence(ctx: Context, store: Store, ledger: OptimizationLedger, config: SupervisorConfig) {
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
  function observe(session: Session, event: SupervisorEvent | SummaryEvent | RepairJobEvent) {
    const agent = ctx.agents.get(session.id)
    if (!agent || agent.session !== session) return
    let state = states.get(agent)
    if (event.type === 'turn/start') {
      if (!state) {
        // Ticket membership controls relay attribution, not whether this session is supervised.
        const ticket = ticketOfSession(agent.id)
        const worker = ticket && store.tickets.get(ticket) ? ticket : undefined
        state = { worker, jobs: new Map(), guard: new SummaryGuard() }
        states.set(agent, state)
      }
      state.run = new RepairTurn(event.time, event.data.turn, state.prior)
      state.effort = effortFor(agent)
      state.advisor = new Advisor(ctx.llm, config, state.run)
      state.watch = new StreamWatch(agent, state.run)
      return
    }
    if (!state) return
    const { run, effort } = state
    if (event.type === 'compaction/start' || event.type === 'compaction/end') return state.guard.observe(event, run)
    if (event.type === 'job/registered' || event.type === 'job/settled') {
      if (event.data.owner !== session.id || RepairTurn.observeJob(state.jobs, event, run)?.outcome !== 'failed') return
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
        state.advisor?.cancel()
        state.advisor = undefined
        if (state.watch) state.watch.disabled = true
        if (run.metrics.steps || run.metrics.compactionFailures || run.metrics.skippedCompactions ||
            run.metrics.supervisorCalls || run.metrics.stalledStreams || run.metrics.reminders) {
          ledger.repairTurn(agent.id, state.worker, run.turn, run.start, event.time, event.data.reason.kind, run.metrics)
        }
      } else {
        run.observe(event, event.type === 'tool/call' ? ctx.get('workingDirectory')?.get(session) : undefined)
        if (event.type === 'step/start' && effort.reduced) run.metrics.reducedSteps++
        if (event.type !== 'tool/result') return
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
    ctx.on('dsh-superagent/intent-supervision', (agent, provider, model, signal) =>
      states.get(agent)?.advisor?.share(provider, model, signal)),
    ctx.on('agent/created', ({ agent }) => {
      effortFor(agent).recover()
      return undefined
    }),
    ctx.on('agent/disposed', ({ agent }) => {
      const state = states.get(agent)
      state?.advisor?.cancel()
      if (state?.watch) state.watch.disabled = true
      states.delete(agent)
    }),
    ctx.on('session/event', observe),
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const state = states.get(agent)
      if (!state?.run) return
      if (state.prior === 'failed-test' && message.source.kind === 'tool-jobs') state.run.failedCheck()
      const input = repairInput(message, !!state.worker)
      if (input === undefined) return
      state.advisor?.cancel()
      state.run.input(input)
      if (!state.run.target) state.effort?.restore()
    }),
    ctx.on('agent/pre-step', async ({ agent, signal, step, messages, modelSelection }, next) => {
      const decision = await next()
      const state = states.get(agent)
      if (!state?.run || signal.aborted || decision.kind !== 'enter') return decision
      // Match DSH's empty-step rule: a reminder must never create a request by itself.
      if (!decision.messages.length && (step === 1 || messages.length)) return decision
      if (state.run.canAdjust) state.effort?.prepare(ctx, modelSelection, signal)
      const trigger = state.run.takeTrigger()
      if (trigger) state.advisor?.request(trigger, signal)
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
      const watch = state.watch
      state.watch = undefined
      if (watch?.interrupted) {
        const info = notice('异常空流已中断。优先处理新输入，保留原权限和已完成的操作，先核实现状，不要重复执行工具。')
        if (watch.waiting) agent.steer(info)
        else agent.session.append('user/message', info, { surfaceOp: 'append' })
      }
    }),
    ctx.on('llm/stream', (options, next) => {
      if (!options.sessionId) return next()
      const agent = ctx.agents.get(options.sessionId), state = agent && states.get(agent)
      if (!state?.run) return next()
      if (options.purpose === 'compaction') state.guard.admit(options.provider, options.model, state.run)
      if (options.purpose !== undefined || !state.watch || !isAgentLoopRequest(options)) return next()
      return state.watch.observe(next(), options.signal)
    }),
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (failure.code !== STALLED) return next()
      return states.get(agent)?.watch?.retry(signal) ? { kind: 'retry' } : undefined
    }, { prepend: true }),
  ]
  return async () => {
    for (const stop of dispose) stop()
    for (const state of states.values()) {
      state.advisor?.cancel()
      if (state.watch) state.watch.disabled = true
      state.effort?.restore()
    }
    states.clear()
    await Promise.all(checkpoints)
  }
}
