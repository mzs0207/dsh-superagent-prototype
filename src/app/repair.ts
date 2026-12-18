/** Per-turn repair heuristics. They can suggest a next action, never grant authority or declare a task complete. */
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { key } from '../core/ids.ts'

const REPAIR = /修复|修好|修一下|只改|解决这个问题|(?:修改|改一下|改成|改为|补上).{0,50}(?:函数|接口|代码|条件|过滤|逻辑|[一1]行|\w+\(\))|\b(?:fix|patch|repair)\b/i
// Negate the action, not a symptom such as “不生效，请修复”.
const READ_ONLY = /只(?:需|要)?(?:查|看|分析|排查|定位|读)|(?:不(?:要|用|必|许|准|允许|需要|得|想)?|别|禁止|无需)(?:\s*(?:现在|此时|此刻|暂时|马上|立即|立刻|急着|就|再|去|帮我|实际|直接|自动|擅自|尝试|进行|做|作|任何|对代码)){0,3}\s*(?:修改|改代码|改动|修复|动代码)|\b(?:read[ -]only|diagnose only|(?:do not|don't) (?:fix|edit|modify))\b/i
const COMPLEX = /生产(?:库|环境|数据|上)|上线|发布到|部署|权限|授权|鉴权|认证|支付|结算|并发|事务|迁移|跨(?:库|服务|模块)|重构|架构|安全|表结构|数据修复|批量|\b(?:prod(?:uction)?|deploy|migrat\w*|schema|auth\w*(?!\s*:)|security|payment|concurren\w*|refactor\w*|cross.service)\b/i
const FOLLOW_UP = /这个|该问题|此问题|上面|上述|\b(?:it|this|that)\b|^(?:请|帮我)?修复(?:一下)?[。！!]?$/i
const LOCAL = /(?:[一1]行|只改|仅改|局部|单个函数|就改|\bone.line\b|\btypo\b|\b\w+\(\))/i
const DIAGNOSIS = /根因(?:是|在|已|：|:)|已(?:经)?定位|原因是|建议修复|(?:缺少|漏了|少了|未过滤|没有过滤|没把).{0,16}(?:`|条件|字段|校验)|root cause (?:is|was|confirmed)|root cause:/i
const SHELL_RISK = /(?:^|[\n;&|])\s*(?:(?:sudo|uv run|python[\d.]* -m)\s+)?(?:[\w./-]+\/)?(?:alembic|deploy(?:\.\w+)?|kubectl|terraform|psql|git (?:push|merge|rebase|reset))(?=\s|$|[;&|])/i
const CHECK = /(?:^|[\n;&|])\s*(?:(?:uv run|poetry run|pnpm exec|npx)\s+)?(?:[\w./-]+\/)?(?:python[\d.]*\s+-m\s+)?(?:pytest|vitest|unittest|jest|go test|cargo test|node --test|(?:npm|pnpm|yarn|bun) (?:run )?test)\b/i
// Recognize both count-first summaries and line-leading test statuses. A zero count proves neither failure nor success.
const FAILED = /\b[1-9]\d* (?:failed|failures?|errors?)\b|(?:exit code|exit status)[: ]+[1-9]|^[^\w\r\n]*(?:not ok\b|fail(?:ed)?\b(?![ \t:=]*0\b))/im
const PASSED = /\b[1-9]\d* (?:passed|tests? successful)\b|^ok\s+\S+|^[^\w\r\n]*pass(?:ed)?\b(?![ \t:=]*0\b)/im
const GUIDANCE = '仅在已获授权的修复范围内，复用已证实的根因，核对目标版本、直接调用方和原始症状（含已有数据的读取路径）。局部明确时争取 3 轮内完成核对并做最小修改；有反证才扩大调查。先跑相关回归并复验原场景。除明确要求、受影响范围或失败证据需要外，不跑整套测试。长任务后台等待通知，不反复阻塞查询。保留所有授权、仓库和交付要求。'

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
  edit?: string
  query?: string
  test?: boolean
  diagnosis?: boolean
  risk?: boolean
}

function action(name: string, raw: string, start: number): Action | undefined {
  const args = object(raw)
  if (!args) return
  if (name === 'orchestrator_report') return { start, diagnosis: DIAGNOSIS.test(String(args.summary ?? '')) }
  if (name === 'edit' || name === 'write') {
    const file = String(args.file_path ?? '')
    return { start, edit: key(file), risk: /(?:^|\/)(?:alembic|migrations?|security|auth)(?:\/|\.)/i.test(file) || file.endsWith('.sql') }
  }
  if (name === 'remote_ops_resource_write' || (name === 'remote_ops_resource_sql' && args.mode !== 'read')) return { start, risk: true }
  if (name === 'bash' || name === 'pwsh') {
    const command = String(args.command ?? '').trim()
    if (SHELL_RISK.test(command)) return { start, risk: true }
    if (CHECK.test(command)) return { start, test: true }
    if (/(?:^|[;&|\n])\s*(?:rg|grep|cat|head|tail|find|ls|sed -n|git (?:show|diff|log|status|merge-base))(?=\s|$)/.test(command)) return { start, query: key(name, command) }
  }
  if (['read', 'grep', 'glob', 'remote_ops_resource_sql', 'remote_ops_resource_read', 'remote_ops_resources'].includes(name)) {
    const { description: _, ...query } = args
    return { start, query: key(name, JSON.stringify(query)) }
  }
}

export type RepairContext = 'risk' | 'diagnosed' | 'failed-test'
export type RepairJobEvent =
  | { type: 'job/registered'; data: { owner: string; jobId: string; toolCall?: { callId: string } } }
  | { type: 'job/settled'; data: { owner: string; jobId: string; status: string; detail?: string } }

export class RepairTurn {
  readonly metrics: RepairMetrics = { steps: 0, investigationSteps: 0, checks: 0, verificationMs: 0, reminders: 0,
    reducedSteps: 0, compactionFailures: 0, skippedCompactions: 0 }
  active = false
  enteredRepair = false
  private diagnosed = false
  private local = false
  private localSteps = 0
  private risk = false
  private lastProgress: number
  private lastCheckEnd = 0
  private checked = false
  private firstFile?: string
  private readonly pending = new Map<string, Action>()
  private readonly queries = new Set<string>()
  private readonly sent = new Set<string>()
  private notes: string[] = []

  constructor(readonly start: number, readonly turn: number, private readonly prior?: RepairContext) {
    this.lastProgress = start
  }

  continuation(completed: boolean): RepairContext | undefined {
    if (this.risk) return 'risk'
    if (completed && this.diagnosed) return 'diagnosed'
  }

  input({ request, uncertain }: { request: string; uncertain: boolean }) {
    // Read-only diagnosis can establish risk for a later “fix this” without authorizing an edit.
    const prior = FOLLOW_UP.test(request) ? this.prior : undefined
    if (uncertain || COMPLEX.test(request) || prior === 'risk' || prior === 'failed-test') this.risk = true
    if (READ_ONLY.test(request)) { this.active = false; this.notes = []; return }
    if (!REPAIR.test(request)) return
    if (!this.active) this.notes.push(GUIDANCE)
    this.enteredRepair = true
    this.active = true
    this.local ||= LOCAL.test(request) || DIAGNOSIS.test(request) || prior === 'diagnosed'
  }

  get target(): 'medium' | 'high' | undefined {
    if (!this.active || this.risk) return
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

  /** Registration belongs to a tool call; settlement can occur with no open turn. */
  static failedJob(jobs: Set<string>, event: RepairJobEvent, run?: RepairTurn): boolean {
    if (event.type === 'job/registered') {
      if (event.data.toolCall && run?.pending.get(event.data.toolCall.callId)?.test) jobs.add(event.data.jobId)
      return false
    }
    const { jobId, status, detail } = event.data
    return jobs.delete(jobId) && (status !== 'completed' || FAILED.test(detail ?? ''))
  }

  failedCheck() {
    this.risk = true
    this.checked = false
  }

  observe(event: SessionEvent) {
    const { time } = event
    if (event.type === 'assistant/message' && !event.data.interrupted && !this.diagnosed) {
      if (event.data.message.content.some(b => b.type === 'text' && DIAGNOSIS.test(b.text))) this.diagnosis(time)
    }
    if (event.type === 'tool/call' && (this.active || event.data.name === 'orchestrator_report')) {
      const item = action(event.data.name, event.data.arguments, time)
      if (item) this.pending.set(event.data.callId, item)
    }
    if (event.type === 'tool/result' && event.data.turn === this.turn) {
      const { message } = event.data
      const item = this.pending.get(message.toolCallId)
      if (!item) return
      this.pending.delete(message.toolCallId) // Compaction can replay a shorter result with the same id.
      if (item.diagnosis && !message.isError) this.diagnosis(time)
      if (!this.active) return
      if (item.risk || message.isError) this.risk = true
      if (item.test) {
        this.metrics.checks++
        this.metrics.verificationMs += Math.max(0, time - Math.max(item.start, this.lastCheckEnd))
        this.lastCheckEnd = time
        const result = text(message.content)
        if (message.isError || FAILED.test(result)) {
          this.failedCheck()
        } else if (this.firstFile && PASSED.test(result) && !/still running|moved to background/i.test(result)) {
          this.lastProgress = time
          this.checked = true
        }
      }
      if (message.isError) return
      if (item.edit) {
        this.metrics.firstEditMs ??= Math.max(0, time - this.start)
        this.firstFile ??= item.edit
        if (this.firstFile !== item.edit) this.risk = true
        this.lastProgress = time
        this.checked = false
        this.queries.clear()
      }
      if (item.query) {
        if (this.queries.has(item.query)) this.remind('repeat', '检测到重复查询。若输入和目标版本未变，复用已有结果；只有新证据才重查。')
        if (this.queries.size < 128) this.queries.add(item.query)
      }
    }
    if (event.type !== 'step/end') return
    this.metrics.steps++
    if (!this.active) return
    if (this.checked) this.remind('pass', '定向验证已通过的部分无需重复；核实原始用户可见症状和直接调用方。未实际验证的部分明确说明，不以单测替代验收。')
    if (!this.firstFile) {
      this.metrics.investigationSteps++
      if (this.target === 'medium' && ++this.localSteps === 3) this.remind('local', '局部修复的补充核对已达 3 轮。证据充分就修改，否则只查能改变结论的缺口。')
      if (this.metrics.investigationSteps >= 10) this.remind('edit', '已调查 10 轮仍未观察到文件编辑。收敛到可验证的改动，若不能改，指出具体缺口；不要为满足计数强行写入。')
    }
    if (time - this.lastProgress >= 180_000) this.remind('stall', '已 3 分钟未观察到新诊断、编辑或通过的测试。说明阻碍，换一种验证方法；正在执行的任务等完成通知。')
  }
}
