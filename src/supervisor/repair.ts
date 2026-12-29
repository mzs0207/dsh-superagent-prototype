/** Per-turn supervision can suggest a next action, never grant authority or declare a task complete. */
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { key } from '../core/ids.ts'
import type { SupervisorFailure, Trigger, Verdict } from './judge.ts'
import { actionArea, summarizeGoal } from './summary.ts'
import { shellSignals } from './commands.ts'
import { operationReceipt, remoteOperation, shellOperation, type Operation, type Receipt } from './operations.ts'
import { Verification, type PytestRun } from './verification.ts'

const FULL_SUITE = /(?:全量|全部|完整|整套|全服务)(?:回归|单元)?测试|(?:全部|全量)回归|\b(?:full (?:test )?suite|all tests)\b/i
// Route literals such as /api/auth/login are not themselves a request to change authentication.
const HTTP_PATH = /(?:https?:\/\/[^\s/]+)?\/[a-zA-Z0-9_./:{}%~-]+/g
// Negate the action, not a symptom such as “不生效，请修复”.
const READ_ONLY = /只(?:需|要)?(?:查|看|分析|排查|定位|读)|(?:不(?:要|用|必|许|准|允许|需要|得|想)?|别|禁止|无需)(?:\s*(?:现在|此时|此刻|暂时|马上|立即|立刻|急着|就|再|去|帮我|实际|直接|自动|擅自|尝试|进行|做|作|任何|对代码)){0,3}\s*(?:修改|改代码|改动|修复|动代码|兼容|适配|(?:新增|增加|添加|加)别名)|\b(?:read[ -]only|diagnose only|(?:do not|don't) (?:fix|edit|modify|adapt|add))\b/i
// A complex design can warrant a plan without making every later edit a sensitive change.
const REVIEW_RISK = /生产(?:库|环境|数据|上)|上线|发布到|部署|权限|授权|鉴权|认证|支付|结算|资金|并发|事务|迁移|跨库|安全|表结构|数据修复|\b(?:prod(?:uction)?|deploy|migrat\w*|schema|auth\w*(?!\s*:)|security|permissions?|payments?|transactions?|concurren\w*)\b/i
const COMPLEX = /跨(?:服务|模块)|重构|架构|批量|\b(?:refactor\w*|cross.service|architecture)\b/i
const FOLLOW_UP = /这个|该问题|此问题|上面|上述|\b(?:it|this|that)\b|^(?:请|帮我)?修复(?:一下)?[。！!]?$/i
const LOCAL = /(?:[一1]行|只改|仅改|局部|单个函数|就改|\bone.line\b|\btypo\b|\b\w+\(\))/i
const DIAGNOSIS = /根因(?:是|在|已|：|:)|已(?:经)?定位|原因是|建议修复|(?:缺少|漏了|少了|未过滤|没有过滤|没把).{0,16}(?:`|条件|字段|校验)|root cause (?:is|was|confirmed)|root cause:/i
const SHELL_RISK = /(?:^|[\n;&|])\s*(?:(?:sudo|uv run|python[\d.]* -m)\s+)?(?:[\w./-]+\/)?(?:alembic|deploy(?:\.\w+)?|kubectl|terraform|psql|git (?:push|merge|rebase|reset))(?=\s|$|[;&|])/i
const RUNNING = /still running|moved to background/i
const INTERRUPTED = /\[(?:timed out after|stopped:|killed by signal:)/i
// Recognize both count-first summaries and line-leading test statuses. A zero count proves neither failure nor success.
const FAILED = /\b[1-9]\d* (?:failed|failures?|errors?)\b|(?:exit code|exit status)[: ]+[1-9]|^[^\w\r\n]*(?:not ok\b|fail(?:ed)?\b(?![ \t:=]*0\b))/im
const PASSED = /\b[1-9]\d* (?:passed|tests? successful)\b|^ok\s+\S+|^[^\w\r\n]*pass(?:ed)?\b(?![ \t:=]*0\b)/im

export function checkOutcome(output: string, error: boolean) {
  if (RUNNING.test(output)) return 'pending'
  if (INTERRUPTED.test(output)) return 'unconfirmed'
  if (error || FAILED.test(output)) return 'failed'
  return PASSED.test(output) || /^Ran [1-9]\d* tests? in [\d.]+s\s+OK[ \t]*\r?$/m.test(output) ? 'passed' : 'unconfirmed'
}

export interface RepairMetrics {
  steps: number
  investigationSteps: number
  firstEditMs?: number
  checks: number
  verificationMs: number
  reminders: number
  reducedSteps: number
  compactionFailures: number
  skippedCompactions: number
  supervisorCalls: number
  supervisorFailures: number
  supervisorErrors?: SupervisorFailure[]
  supervisorAdvice: number
  approvalWaitMs?: number
  questionWaitMs?: number
  jobOutputWaitMs?: number
  stalledStreams: number
  streamRetries: number
  queuedHandoffs: number
}

function text(content: readonly ContentBlock[]) {
  return content.filter(b => b.type === 'text').map(b => b.text).join('\n')
}
function object(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* Plain routing notices and malformed tool arguments are not evidence. */ }
}

/** Use the addressed request, not historical memory, tool output, a quoted parent or an orchestrator note. */
export function repairInput(message: UserMessage, worker: boolean) {
  if (message.source.kind === 'user') return { request: text(message.content), uncertain: message.content.some(b => b.type !== 'text') }
  if (!worker || message.source.kind !== 'dsh-superagent' || message.source.form !== 'relay') return
  const card = object(text(message.content))
  if (!card || card.context) return
  const trigger = (card.trigger ?? card) as Record<string, unknown>
  if (trigger.context || typeof trigger.text !== 'string' || (!card.trigger && !trigger.trigger_id)) return
  // A clipped trigger cannot establish a low-risk scope.
  return { request: trigger.text, uncertain: !!(trigger.read || card.batch || card.assignment_read) }
}

interface Action {
  start: number
  activity: string
  edit?: string
  query?: string
  test?: string
  pytest?: PytestRun
  milestone?: string
  operation?: Operation
  settled?: 'failed' | 'completed'
  promoted?: boolean
  jobWait?: boolean
  diagnosis?: boolean
  risk?: boolean
}

function action(name: string, raw: string, start: number, cwd?: string): Action | undefined {
  const args = object(raw)
  if (!args) return
  if (name === 'orchestrator_report') return { start, activity: '汇报:工单', diagnosis: DIAGNOSIS.test(String(args.summary ?? '')) }
  if (name === 'edit' || name === 'write') {
    const file = String(args.file_path ?? '')
    return { start, activity: `修改:${actionArea(file)}`, edit: key(file),
      risk: /(?:^|[\\/])(?:alembic|migrations?|security|auth|permissions?|payments?|billing|transactions?)(?:[\\/._-]|$)/i.test(file) || file.endsWith('.sql') }
  }
  if (name.startsWith('remote_ops_')) {
    const operation = remoteOperation(name, args)
    if (operation) {
      const area = operation.kind === 'database' ? '数据库' : '运行环境'
      return { start, operation, activity: `${operation.write ? '远程写入' : '核对'}:${area}`,
        query: operation.write ? undefined : operation.target, risk: operation.write }
    }
  }
  if (name === 'subagent' || name === 'subagent_fork') return { start, activity: '委派:子任务' }
  if (name === 'job_output') return { start, activity: '收集:后台任务', jobWait: args.wait === true }
  if (name === 'bash' || name === 'pwsh') {
    const command = String(args.command ?? '').trim()
    const area = actionArea(command)
    const directory = String(args.workdir ?? cwd ?? '')
    const { test, pytest, milestone, risk, delivery } = shellSignals(command, directory)
    const operation = shellOperation(command, directory, delivery)
    const sensitive = risk || operation?.write || SHELL_RISK.test(command)
    if (test) {
      const targeted = /(?:\.[cm]?[jt]sx?|\.(?:py|go)|::\w+|\s-k\s|--filter\b|--test-name-pattern\b)/i.test(command)
      let category = '测试范围未定'
      if (targeted) category = '定向测试'
      else if (/(?:^|\s)(?:\S+\/)?tests?\/?(?=\s|$)|\b(?:npm|pnpm|yarn) test\s*$/.test(command)) category = '整目录测试'
      return { start, activity: `${category}:${area}`, test, pytest, risk: sensitive, operation }
    }
    if (operation) return { start, activity: `${operation.write ? '变更操作' : '核对'}:${area}`, operation, risk: sensitive }
    if (sensitive) return { start, activity: `变更操作:${area}`, risk: true, milestone }
    if (milestone) return { start, activity: `执行命令:${area}`, milestone }
    if (/(?:^|[;&|\n])\s*(?:rg|grep|cat|head|tail|find|ls|sed -n|git (?:show|diff|log|status|merge-base))(?=\s|$)/.test(command))
      return { start, activity: `检索:${area}`, query: key(name, command) }
    return { start, activity: `执行命令:${area}` }
  }
  if (['read', 'grep', 'glob', 'remote_ops_resources'].includes(name)) {
    const { description: _, ...query } = args
    const area = actionArea(String(args.file_path ?? args.path ?? args.pattern ?? ''))
    const target = key(name, JSON.stringify(query))
    return { start, activity: `${name === 'grep' || name === 'glob' ? '检索' : '读取'}:${area}`, query: target,
      milestone: name === 'remote_ops_resources' ? target : undefined }
  }
}

export type RepairContext = 'risk' | 'diagnosed' | 'failed-test'
type WaitMetric = 'approvalWaitMs' | 'questionWaitMs' | 'jobOutputWaitMs'
// Optional plugins emit paired approval and programmatic tool events within the turn.
export type SupervisorEvent = SessionEvent
  | { type: 'approval/asked' | 'approval/decided'; time: number; data: { id: string } }
  | { type: 'tool/ptc-dispatch-start' | 'tool/ptc-dispatch'; time: number; data: { name: string; subCallId: string; arguments?: unknown } }
export type RepairJobEvent = { time: number } & (
  | { type: 'job/registered'; data: { owner: string; jobId: string; toolCall?: { callId: string } } }
  | { type: 'job/settled'; data: { owner: string; jobId: string; status: string; detail?: string } })
export type RepairJobs = Map<string, { callId: string; item: Action }>

export class RepairTurn {
  readonly verification = new Verification()
  readonly metrics: RepairMetrics = { steps: 0, investigationSteps: 0, checks: 0, verificationMs: 0, reminders: 0,
    reducedSteps: 0, compactionFailures: 0, skippedCompactions: 0, supervisorCalls: 0, supervisorFailures: 0,
    supervisorAdvice: 0, stalledStreams: 0, streamRetries: 0, queuedHandoffs: 0 }
  private readOnly = false
  private diagnosed = false
  private local = false
  private localSteps = 0
  private risk = false
  reviewRisk = false
  private lastProgress: number
  private operationFailed = false
  private waiting?: { since: number } & Partial<Record<WaitMetric, { since: number; ids: Set<string> }>>
  private lastCheckEnd = 0
  private checked = false
  private firstFile?: string
  private readonly pending = new Map<string, Action>()
  private readonly queries = new Set<string>()
  private readonly milestones = new Set<string>()
  private readonly sent = new Set<string>()
  private notes: string[] = []
  private goal = ''
  private readonly recent: string[] = []
  private acceptance = '尚未修改'
  private fullSuite = false
  private repeated = 0
  private advisedEffort?: Verdict['effort']
  // Timers, the router and background continuations can start without a direct user message.
  private trigger: Trigger | undefined = 'request'
  private inputs = 0
  private reads = 0
  private edits = 0
  revision = 0

  constructor(readonly start: number, readonly turn: number, private readonly prior?: RepairContext,
    private readonly onOperation?: (op: Operation, receipt: Receipt) => void) {
    this.lastProgress = start
  }

  continuation(completed: boolean): RepairContext | undefined {
    if (this.risk) return 'risk'
    if (completed && this.diagnosed) return 'diagnosed'
  }

  input({ request, uncertain }: { request: string; uncertain: boolean }) {
    const prior = FOLLOW_UP.test(request) ? this.prior : undefined
    this.revision++
    this.advisedEffort = undefined
    this.notes = []
    this.queries.clear()
    this.operationFailed = false
    this.trigger = this.inputs++ ? 'scope-change' : 'request'
    this.verification.reset()

    // Constraints affect what we can recommend, never admission to supervision.
    const prose = request.replace(HTTP_PATH, ' ')
    this.readOnly ||= READ_ONLY.test(request)
    this.fullSuite ||= FULL_SUITE.test(prose)
    this.reviewRisk = REVIEW_RISK.test(prose)
    const complex = this.reviewRisk || COMPLEX.test(prose)
    this.risk ||= uncertain || complex || prior === 'risk' || prior === 'failed-test'
    this.local = LOCAL.test(prose) || DIAGNOSIS.test(prose) || prior === 'diagnosed'
    const goal = summarizeGoal(prose)
    if (this.checked || (this.inputs > 1 && goal && goal !== this.goal)) {
      this.checked = false
      this.acceptance = '新范围尚未验证'
    }
    if (goal) this.goal = goal
  }

  /** Keep the original effort when only internal context or an explicit restriction is available. */
  get canAdjust() {
    return this.inputs > 0 && !this.readOnly && !this.risk
  }

  /** Only fixed labels, booleans and counts cross the model boundary. */
  evidence() {
    return { goal: this.goal, recent: this.recent, acceptance: this.acceptance,
      local: this.local, risk: this.risk, readOnly: this.readOnly, fullSuite: this.fullSuite,
      diagnosed: this.diagnosed, prior: this.prior, edits: this.edits, checked: this.checked, repeated: this.repeated,
      steps: this.metrics.steps, checks: this.metrics.checks, reads: this.reads, distinctReadsSinceEdit: this.queries.size }
  }

  takeTrigger(inputOnly = false) {
    const trigger = this.trigger
    if (inputOnly && trigger !== 'request' && trigger !== 'scope-change') return
    this.trigger = undefined
    return trigger
  }

  advise({ action, effort }: Verdict) {
    this.metrics.supervisorAdvice++
    this.advisedEffort = effort
    // A judgment is never new task scope, a tool permission or a claim of successful verification.
    if (action === 'focus') this.remind('focus', '监督建议：回到当前问题，只补缺少的证据。证据足够就按原要求交付，不要重复调查。')
    if (action === 'verify' && this.firstFile && !this.readOnly)
      this.remind('verify', '监督建议：优先用原始场景验证当前修改，避免检查无关模块。')
    if (action === 'finish' && !this.risk && !this.fullSuite &&
        (this.checked || (!this.firstFile && !this.metrics.checks && this.metrics.steps > 0)))
      this.remind('finish', '监督建议：核对用户要求和必要门禁，若已满足就交付，说明剩余限制，不再扩大范围。')
  }

  get target(): 'medium' | 'high' | undefined {
    if (!this.canAdjust || this.advisedEffort === 'original') return
    if (this.advisedEffort) return this.advisedEffort
    if (this.local || this.diagnosed || this.firstFile) return 'medium'
    if (this.queries.size) return 'high'
  }

  private remind(id: string, note: string) {
    if (this.sent.has(id)) return
    this.sent.add(id)
    this.notes.push(note)
    this.metrics.reminders++
  }

  takeNotes() {
    if (!this.notes.length) return ''
    const note = this.notes.join('\n')
    this.notes = []
    return note
  }

  get progress() {
    return `已完成 ${this.metrics.steps} 轮，${this.firstFile ? '已编辑' : '未观察到文件编辑'}，${this.checked ? '已观察到通过的测试' : '未确认验证通过'}。`
  }

  private diagnosis(now: number) {
    if (!this.diagnosed) this.lastProgress = now
    this.diagnosed = true
  }

  testTarget(callId: string) { return this.pending.get(callId)?.test }

  private progressAt(milestone: string, time: number) {
    // Polling an unchanged probe must not keep the stall clock alive indefinitely.
    if (this.milestones.has(milestone) || this.milestones.size >= 256) return
    this.milestones.add(milestone)
    this.lastProgress = time
  }

  private recordOperation(op: Operation, output: string, error: boolean, time: number, code?: string) {
    const receipt = operationReceipt(op, output, error, code)
    if (receipt.state === 'ok') this.progressAt(receipt.progressKey ?? op.target, time)
    if (receipt.state === 'unknown' || receipt.state === 'failed') {
      this.risk = true
      this.advisedEffort = undefined
      if (op.write || receipt.health === false || receipt.cause === 'partial') {
        this.operationFailed = true
        this.trigger = 'failure'
        this.acceptance = receipt.state === 'unknown' ? '写入结果不明' : '业务操作失败'
        this.checked = false
        this.revision++
      }
    } else if (receipt.state === 'ok') this.operationFailed = false
    this.onOperation?.(op, receipt)
    return receipt.state
  }

  /** DSH registers foreground shells too. Their exit marker precedes the actual diagnostic by a few ms. */
  static observeJob(jobs: RepairJobs, event: RepairJobEvent, run?: RepairTurn) {
    const { jobId } = event.data
    if (event.type === 'job/registered') {
      const callId = event.data.toolCall?.callId
      const item = callId && run?.pending.get(callId)
      if (callId && item && (item.test || item.milestone || item.operation)) jobs.set(jobId, { callId, item })
      return
    }
    const entry = jobs.get(jobId)
    if (!entry) return
    jobs.delete(jobId)
    const { item, callId } = entry
    const { status, detail = '' } = event.data
    const failed = status !== 'completed' || FAILED.test(detail)
    if (run?.pending.get(callId) === item) {
      item.settled = failed ? 'failed' : 'completed'
      return
    }
    if (!item.promoted) return
    if (item.operation) run?.recordOperation(item.operation, detail, failed, event.time)
    if (!failed && item.milestone) run?.progressAt(item.milestone, event.time)
    if (!item.test) return
    if (!failed) run?.progressAt(item.test, event.time)
    const outcome = checkOutcome(detail, failed)
    run?.verification.settle(callId, outcome, detail)
    return { callId, outcome, output: detail } as const
  }

  failedCheck() {
    this.risk = true
    this.acceptance = '验证失败'
    this.checked = false
    this.revision++
    this.trigger = 'failure'
    this.notes = []
  }

  private startWait(metric: WaitMetric, id: string, time: number) {
    this.waiting ??= { since: time }
    const group = this.waiting[metric] ??= { since: time, ids: new Set<string>() }
    group.ids.add(id)
  }

  private endWait(metric: WaitMetric, id: string, time: number) {
    const wait = this.waiting
    if (!wait) return
    const group = wait[metric]
    if (!group?.ids.delete(id) || group.ids.size) return
    this.metrics[metric] = (this.metrics[metric] ?? 0) + Math.max(0, time - group.since)
    wait[metric] = undefined
    // Report each kind separately, but pause the stall clock only once across overlapping waits.
    if (wait.approvalWaitMs || wait.questionWaitMs || wait.jobOutputWaitMs) return
    this.lastProgress += Math.max(0, time - Math.max(wait.since, this.lastProgress))
    this.waiting = undefined
  }

  observe(event: SupervisorEvent, cwd?: string) {
    const { time } = event
    if (event.type === 'approval/asked') return this.startWait('approvalWaitMs', event.data.id, time)
    if (event.type === 'approval/decided') return this.endWait('approvalWaitMs', event.data.id, time)
    if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      const { name, subCallId, arguments: args } = event.data
      if (name !== 'ask_user_question' && name !== 'job_output') return
      const metric = name === 'job_output' ? 'jobOutputWaitMs' : 'questionWaitMs'
      if (event.type === 'tool/ptc-dispatch') return this.endWait(metric, subCallId, time)
      if (name === 'job_output' && !(args && typeof args === 'object' && 'wait' in args && args.wait === true)) return
      return this.startWait(metric, subCallId, time)
    }
    if (event.type === 'assistant/message' && !event.data.interrupted && !this.diagnosed) {
      if (event.data.message.content.some(b => b.type === 'text' && DIAGNOSIS.test(b.text))) this.diagnosis(time)
    }
    if (event.type === 'tool/call') {
      if (event.data.name === 'ask_user_question') return this.startWait('questionWaitMs', event.data.callId, time)
      const item = action(event.data.name, event.data.arguments, time, cwd)
      if (item?.test) this.verification.start(event.data.callId, item.test, item.pytest)
      if (item?.jobWait) this.startWait('jobOutputWaitMs', event.data.callId, time)
      if (item) this.pending.set(event.data.callId, item)
    }
    if (event.type === 'tool/result' && event.data.turn === this.turn) {
      const { message } = event.data
      // A timed question can remain answerable after its result, but no longer blocks execution.
      if (this.waiting?.questionWaitMs) this.endWait('questionWaitMs', message.toolCallId, time)
      const item = this.pending.get(message.toolCallId)
      if (!item) return
      this.pending.delete(message.toolCallId) // Compaction can replay a shorter result with the same id.
      if (event.data.error?.code === 'ADVISOR_PAUSED') {
        this.verification.cancel(message.toolCallId)
        return
      }
      // A wait can time out or be interrupted before the job itself settles.
      if (item.jobWait) this.endWait('jobOutputWaitMs', message.toolCallId, time)
      const result = item.test || item.milestone || item.operation ? text(message.content) : ''
      const failedExit = !!message.isError || item.settled === 'failed'
      const pending = !item.settled && !failedExit && RUNNING.test(result) &&
        (!item.operation || ['remote', 'push', 'health', 'backup'].includes(item.operation.kind))
      item.promoted = pending
      const operation = item.operation && !pending
        ? this.recordOperation(item.operation, result, failedExit, time, event.data.error?.code) : undefined
      let check: ReturnType<typeof checkOutcome> | undefined = item.test ? checkOutcome(result, failedExit) : undefined
      if (check === 'pending' && item.settled) check = failedExit ? 'failed' : 'unconfirmed'
      const failed = failedExit || operation === 'failed' || operation === 'unknown' || check === 'failed' || (!!item.milestone && FAILED.test(result))
      const passed = check === 'passed'
      let outcome = '成功'
      if (operation === 'unknown') outcome = '结果不明'
      else if (operation === 'unconfirmed') outcome = '结果未确认'
      else if (failed) outcome = '失败'
      else if (pending) outcome = '后台执行'
      else if (passed) outcome = '通过'
      else if (item.test) outcome = '结果未确认'
      else if (item.activity.startsWith('执行命令:') || item.activity.startsWith('变更操作:') ||
        item.activity.startsWith('委派:') || item.activity.startsWith('收集:')) outcome = '工具返回'
      if (this.recent.length === 6) this.recent.shift()
      this.recent.push(`${item.activity}:${outcome}`)
      if (item.diagnosis && !message.isError) this.diagnosis(time)
      if (item.query && !failed && (!operation || operation === 'ok')) {
        this.reads++
        if (this.queries.has(item.query)) {
          if (++this.repeated === 1) this.trigger = 'repeat'
          this.remind('repeat', '检测到重复查询。若输入和目标版本未变，复用已有结果；只有新证据才重查。')
        }
        if (this.queries.size < 128) this.queries.add(item.query)
      }
      if (item.risk || message.isError) this.risk = true
      if (item.risk && !failed) this.reviewRisk = true
      if (item.milestone && !failed && !pending && !INTERRUPTED.test(result) && result.trim() &&
        !/^\s*\{[\s\S]*?"ok"\s*:\s*false/.test(result) && !/^(?:ERROR:|fatal:|Traceback \(most recent call last\))/im.test(result)) {
        this.progressAt(item.milestone, time)
      }
      if (item.test && check) {
        this.metrics.checks++
        this.metrics.verificationMs += Math.max(0, time - Math.max(item.start, this.lastCheckEnd))
        this.lastCheckEnd = time
        this.verification.settle(message.toolCallId, check, result)
        if (passed) this.progressAt(item.test, time)
        if (check === 'failed') {
          this.failedCheck()
        } else if (pending || !passed || !this.verification.complete) {
          this.checked = false
          this.acceptance = pending ? '验证进行中' : '验证结果未确认'
          this.revision++
        } else if (this.firstFile && !this.readOnly) {
          this.acceptance = '修改后测试通过，原场景未确认'
          if (!this.checked) {
            this.checked = true
            this.revision++
            this.trigger = 'verified'
          }
        }
        return { target: item.test, outcome: check, output: result } as const
      }
      if (message.isError) return
      if (item.edit) {
        this.verification.edited()
        this.metrics.firstEditMs ??= Math.max(0, time - this.start)
        this.edits++
        this.acceptance = '修改后尚未验证'
        this.firstFile ??= item.edit
        if (this.firstFile !== item.edit) this.risk = true
        this.lastProgress = time
        this.checked = false
        this.queries.clear()
        this.milestones.clear()
        this.revision++
        if (this.advisedEffort !== 'original') this.advisedEffort = undefined
        this.trigger = undefined
        return 'edited' as const
      }
    }
    if (event.type !== 'step/end') return
    this.metrics.steps++
    if (!this.waiting && !this.operationFailed && time - this.lastProgress >= 180_000 && !this.sent.has('stall')) {
      this.trigger ??= 'stalled'
      this.remind('stall', '近 3 分钟未检测到明确进展信号。若仍有阻碍，说明缺口并调整方法；正在执行的任务等完成通知。')
    }
    if (this.metrics.steps === 10 && !this.checked) {
      this.trigger ??= 'checkpoint'
      this.remind('checkpoint', '本轮已执行 10 步。对照原始要求和已有证据，只继续必要步骤，避免重复或扩大范围。')
    }
    if (this.checked) this.remind('pass', '定向验证已通过的部分无需重复；核实原始用户可见症状和直接调用方。未实际验证的部分明确说明，不以单测替代验收。' +
      (this.fullSuite ? '继续完成要求的验证。' : '没有明确要求、关联影响或失败证据，不扩到整套测试或额外建库。'))
    if (!this.firstFile) {
      this.metrics.investigationSteps++
      if (this.target === 'medium' && ++this.localSteps === 3)
        this.remind('local', '补充核对已达 3 步。复用已有证据，只查能改变结论的缺口。')
    }
  }
}
