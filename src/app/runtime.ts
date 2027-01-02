/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, latestAssignment, liveTicket, reasonText, runningAssignment, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy, type RoleModel } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { clearAbandonedPrepareFailures, DshExecutor, sourceTrigger, ticketOfSession, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { preview } from './views/text.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { FeishuPersonal } from './feishu-personal.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { changeEndNotices } from '../sources/change.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { confirmationPreview } from '../sources/feishu-trigger.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { receiveZentaoFollowup } from './zentao-followup.ts'
import { zentaoBlockedNotice } from '../sources/zentao.ts'
import { HindsightMemory } from './memory.ts'
import { OptimizationLedger } from './optimization.ts'

// Sources use SourceHost; environment resources also verify live Worker identity here.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost & Pick<Runtime, 'masterId' | 'reviewModel' | 'allowsWorkerWrite' | 'workerWriteSource' | 'isWorkerContextNote' | 'workerProductionNotice' | 'attachSupervisor' | 'inspectionChannel'> } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly memory: HindsightMemory
  readonly optimization: OptimizationLedger
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly productionThreads = new Map<string, number>()
  private readonly privateReplies = new Map<string, string>()
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void | Promise<void>)[] = []
  private detachSupervisor?: () => Promise<void>
  private readonly personal: FeishuPersonal
  private personalRun?: Promise<void>
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      try { clearAbandonedPrepareFailures(machine.stateDir) }
      catch { ctx.logger.warn('Could not clean up abandoned workspace prepare diagnostics') }
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      this.personal = new FeishuPersonal(store, machine.stateDir, ctx.llm,
        () => store.settings().eval.model ?? ctx.agents.get(masterId as SessionId)?.model.current(), () => this.paused(),
        this.board.claim('feishu-personal'))
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board, undefined, attempt => this.optimization.effect(attempt))
      const memory = this.memory = new HindsightMemory({ store, effects, health: board.claim('memory'), stateDir: machine.stateDir,
        deployment: () => setup.deployment, lifetime: this.lifetime })
      const optimization = this.optimization = new OptimizationLedger(store, board.claim('optimization'), lesson => memory.rememberOptimization(lesson))
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, memory, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, memory, optimization, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          optimization.domain(event)
          if (event.type === 'assignment.reported') {
            const signature = this.notifyIntervention(store.tickets.get(event.data.ticketId)!)
            optimization.intervention(event.data.ticketId, event.at,
              signature === undefined ? undefined : { signature, assignmentId: event.data.assignmentId, reason: event.data.waitReason })
          }
          if (event.type === 'assignment.ended' || event.type === 'ticket.ended' || event.type === 'ticket.human-input') {
            this.withdrawIntervention(event.data.ticketId)
          }
          if (event.type === 'assignment.ended' || event.type === 'ticket.ended') {
            optimization.intervention(event.data.ticketId, event.at, undefined, 'ended')
          }
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            memory.remember(ended)
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of changeEndNotices(ended, request, setup.deployment)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: {
        receive: trigger => receiveZentaoFollowup({ store, sources, engine, outbox,
          appId: setup.configured() ? setup.deployment.feishu?.appId : undefined }, trigger) ?? this.receiveTrigger(trigger), evaluateDue },
        effects, health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get repository() { const kind = setup.deployment.provider; return runtime.context({ kind, health: [kind] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Without a review override, keep the existing executor → current main Session precedence. */
  get reviewModel(): RoleModel | undefined {
    if (this.closing() || this.lifetime.aborted || !this.configured()) return
    const { paused, executor } = this.store.settings()
    if (paused) return
    return executor.reviewModel ?? executor.model ?? this.ctx.agents.get(this.masterId as SessionId)?.model.current()
  }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { provider: resolved.provider, namespace: resolved.namespace, webUrl: resolved.webUrl,
      repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  /** Keep the original only for the live authorization check, never in a ticket, relay or replayed input. */
  private receiveTrigger(trigger: Trigger): ReceiveResult {
    if (trigger.source !== 'feishu' || !trigger.human || trigger.meta.direct !== true) return this.engine.receive(trigger)
    const until = this.productionThreads.get(key(trigger.actor.id, trigger.threads[0]!.id))
    const text = confirmationPreview(trigger.text, until !== undefined && until > Date.now())
    if (!text) return this.engine.receive(trigger)
    const result = this.engine.receive({ ...trigger, text, meta: { ...trigger.meta, productionConfirmation: true } })
    if (result === 'stored' && trigger.meta.livePlainText === true && until !== undefined && until > Date.now()) {
      const { id } = trigger
      this.privateReplies.set(id, trigger.text)
      setTimeout(() => this.privateReplies.delete(id), 30_000).unref()
    }
    return result
  }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  /** Both plugin unload and host shutdown must drain the same checkpoints before SQLite closes. */
  attachSupervisor(install: (host: Pick<Runtime, 'masterId' | 'store' | 'optimization'>) => () => Promise<void>) {
    if (this.closing() || this.detachSupervisor) throw new Error('Supervision is already attached or the host is stopping')
    const stop = install(this)
    let draining: Promise<void> | undefined
    this.detachSupervisor = () => draining ??= stop().finally(() => { this.detachSupervisor = undefined })
    return this.detachSupervisor
  }
  /** A Worker-shaped session ID alone does not authorize website writes. */
  allowsWorkerWrite(agent: Agent): boolean {
    return this.websiteWorkerTicket(agent) !== undefined
  }
  /** Notes share the relay envelope with user input. Only the live ticket's delivery IDs distinguish them. */
  isWorkerContextNote(agent: Agent, messageId: string): boolean {
    const ticket = this.websiteWorkerTicket(agent)
    return !!ticket && !!runningAssignment(ticket) && ticket.inputs.some(input =>
      input.kind === 'note' && this.sessions.promptedId(input.id) === messageId)
  }
  /** Resolve text and time from the same verified trigger, never from the later Worker relay. */
  workerWriteSource(agent: Agent, requestId: string, productionOwner?: string, sameActorAs?: string): { text: string; receivedAt: number } | undefined {
    const result = this.workerWriteTrigger(agent, requestId, productionOwner, sameActorAs)
    if (!result) return undefined
    const { trigger } = result
    const receivedAt = Date.parse(trigger.at)
    if (trigger.meta.productionConfirmation === true) {
      if (!productionOwner || !sameActorAs) return
      // After verification the transport still checks the message identity, not the code.
      return { text: this.privateReplies.get(trigger.id) ?? '', receivedAt }
    }
    if (productionOwner) return { text: trigger.text, receivedAt }
    // The Feishu adapter records this prefix only for a real leading mention of our bot.
    const prefix = trigger.source === 'feishu' ? trigger.meta.leadingBotMention : undefined
    const text = trigger.text.trimStart()
    return { text: typeof prefix === 'string' && text.startsWith(prefix) ? text.slice(prefix.length).trimStart() : text, receivedAt }
  }
  /** Pin an explicitly enabled scheduled alert to the current app and private notification recipient. */
  inspectionChannel() {
    if (this.closingFlag || !this.configured() || !this.sources.instance('feishu')?.enabled) return
    const { notificationOpenId, directMessages } = feishuSettings(this.sources)
    const appId = this.deployment.feishu?.appId
    if (!notificationOpenId || !directMessages || !appId) return
    const binding = key(appId, notificationOpenId)
    return { binding,
      send: (id: string, text: string) => this.outbox.send({ id, kind: 'notice', text,
        channel: { source: 'feishu', thread: `inspection:${binding}`, address: { direct: 'true', inspection: binding } } }),
      withdraw: (id: string) => {
        if (this.store.receipts.get(id)?.channel.address.inspection) this.outbox.withdraw(id)
      } }
  }
  /** Deliver the plugin-generated plan only to the bound owner's verified private thread. */
  workerProductionNotice(agent: Agent, requestId: string, owner: string, planId: string, text: string, expires: number): ((replyTime: number) => boolean) | undefined {
    if (!owner) return
    const result = this.workerWriteTrigger(agent, requestId, owner)
    const channel = result?.trigger.channel
    if (!result || channel?.source !== 'feishu' || channel.address.direct !== 'true') return
    const kind = planId.startsWith('S') ? 'production-ssh-plan' : planId.startsWith('W') ? 'production-website-plan' : 'production-sql-plan'
    const id = key(kind, result.ticket.id, planId)
    this.outbox.send({ id, channel, ticketId: result.ticket.id, kind: 'notice', text })
    // Scope short numeric replies to the verified private owner and thread, not every six-digit business ID.
    const thread = key(owner, result.trigger.threads[0]!.id)
    for (const [id, until] of this.productionThreads) if (until <= Date.now()) this.productionThreads.delete(id)
    this.productionThreads.set(thread, Math.max(expires, this.productionThreads.get(thread) ?? 0))
    // Compare the original Feishu creation time with the send acknowledgement, not Worker delivery time.
    return replyTime => {
      const receipt = this.store.receipts.get(id)
      return receipt?.status === 'sent' && !!receipt.sentAt && replyTime > Date.parse(receipt.sentAt)
    }
  }
  private workerWriteTrigger(agent: Agent, requestId: string, productionOwner?: string, sameActorAs?: string) {
    const ticket = this.websiteWorkerTicket(agent)
    const assignment = ticket && runningAssignment(ticket)
    if (!ticket || !assignment) return undefined
    const resolve = (id: string): Trigger | undefined => {
      if (id === this.sessions.promptedId(`assignment:${ticket.id}`)) {
        return ticket.assignments.length === 1 && ticket.mandate.strength === 'explicit' ? sourceTrigger(this, ticket) : undefined
      }
      const input = ticket.inputs.find(current => current.kind === 'trigger' && current.deliveredTo === assignment.id
        && !current.context && this.sessions.promptedId(current.id) === id)
      return input?.kind === 'trigger' ? this.store.triggers.get(input.triggerId) : undefined
    }
    const trigger = resolve(requestId)
    if (!trigger?.human || !allowedSender(this.store.settings(), trigger.actor)) return undefined
    if (sameActorAs) {
      const previous = resolve(sameActorAs)
      if (!previous || previous.actor.source !== trigger.actor.source || previous.actor.id !== trigger.actor.id
        || (productionOwner && previous.threads[0]?.id !== trigger.threads[0]?.id)) return undefined
    }
    if (productionOwner && !(ticket.mandate.strength === 'explicit' && trigger.source === 'feishu' && trigger.actor.source === 'feishu'
      && trigger.actor.id === productionOwner && trigger.addressed === 'direct' && trigger.meta.direct === true
      && trigger.meta.livePlainText === true)) return undefined
    return { ticket, trigger }
  }
  private websiteWorkerTicket(agent: Agent): Ticket | undefined {
    if (this.closingFlag || agent.session.header.parentSession !== undefined || this.ctx.agents.get(agent.id) !== agent) return undefined
    const id = ticketOfSession(agent.id), ticket = id ? this.store.tickets.get(id) : undefined
    return ticket && liveTicket(ticket) ? ticket : undefined
  }
  /** Withdraw an unsent automatic blocker once work resumes, its assignment ends, or another handoff replaces it. */
  private withdrawIntervention(ticketId: string): void {
    const name = KV.runtime.intervention(ticketId), id = this.store.get(name)
    if (id) {
      this.outbox.withdraw(id)
      this.store.delete(name)
    }
    this.store.delete(KV.runtime.interventionEpisode(ticketId))
  }
  /** Queue handoff notices and return a stable signature for measuring the underlying wait. */
  private notifyIntervention(ticket: Ticket): string | undefined {
    const assignment = latestAssignment(ticket), report = assignment?.report, attention = ticket.attention
    if (!report || (!attention && report.state !== 'blocked' && report.state !== 'failed')) {
      this.withdrawIntervention(ticket.id)
      return
    }
    const action = attention?.question ?? report.summary
    let id: string
    let signature: string
    if (attention) {
      this.withdrawIntervention(ticket.id)
      id = attention.id
      signature = key('attention', id)
    } else {
      // Recovery clears this identity; repeats within the same active blocker keep it, including across restarts.
      const name = KV.runtime.interventionEpisode(ticket.id)
      signature = key(ticket.id, assignment!.id, report.state, report.summary)
      let episode = this.store.get(name)
      if (!episode || episode.signature !== signature) {
        this.withdrawIntervention(ticket.id)
        episode = { id: randomUUID(), signature }
        this.store.set(name, episode)
      }
      id = episode.id
    }
    const receiptId = !attention ? key('human-intervention', id) : undefined
    const summary = `需要你处理：${preview(action, 80)}`
    const text = `需要你处理 · ${ticket.title}\n\n${attention ? `待确认：${attention.question}` : report.summary}`
      + '\n\n请补充所需信息；阻塞或失败的任务也可在 Superagent 工单面板手动重试。此提醒不会自动恢复任务。'
    for (const sessionId of [this.masterId, workerSessionId(ticket.id)]) {
      // A failed preparation/launch may have no worker Session; never create or relaunch it just to show a notice.
      if (sessionId !== this.masterId && !this.ctx.agents.get(sessionId as SessionId)) continue
      this.sessions.notify(key('human-intervention', sessionId, id), text, summary, sessionId)
    }
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    // Retain ZenTao's full-evidence, fixed-recipient route and its existing per-bug topic/deduplication keys.
    if (origin?.source === 'zentao' && (report.state === 'blocked' || report.state === 'failed')) {
      this.outbox.send(zentaoBlockedNotice(ticket, origin, report.summary))
      return signature
    }
    const asker = attention?.triggerId ? this.store.triggers.get(attention.triggerId) : undefined
    const channel = asker?.channel ?? origin?.channel ?? ticket.channels[0]
    // Unreviewed launch/prepare errors stay private: never auto-publish them to repository comments.
    if (!channel || (!attention && channel.source !== 'feishu')) return signature
    const brief = `${summary}\n完整内容见 Superagent 任务会话。`
    if (attention) this.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: attention.question, text: brief })
    else {
      this.outbox.send({ id: receiptId!, channel, ticketId: ticket.id, kind: 'notice', text: brief })
      this.store.set(KV.runtime.intervention(ticket.id), receiptId!)
    }
    return signature
  }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    const stopAdvisorRecords = this.ctx.on('dsh-superagent/advisor-turn', observation => {
      const id = ticketOfSession(observation.sessionId)
      this.optimization.advisorTurn(observation, id && this.store.tickets.get(id) ? id : undefined)
    })
    this.disposers.push(() => { stopAdvisorRecords() })
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    await this.memory.load()
    this.optimization.exportVerified()
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.personalRun = this.personal.run(this.lifetime)
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, optimization, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, optimization, health, machine, masterId, ready, sourceLinks,
      personal: this.personal,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    this.privateReplies.clear()
    this.productionThreads.clear()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), this.personalRun, ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      await this.detachSupervisor?.()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) await dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
