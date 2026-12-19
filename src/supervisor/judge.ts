/** One-shot assessments only. The supervisor never sees the transcript or supplies free-form instructions. */
import { BlockAssembler, ReasoningEffortId, type LlmRuntime } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { SupervisorConfig } from './index.ts'
import type { RepairTurn } from './repair.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { supervision: true }
}

export type Trigger = 'request' | 'scope-change' | 'repeat' | 'no-edit' | 'stalled' | 'verified' | 'failure'
const Verdict = z.object({
  effort: z.enum(['medium', 'high', 'original']),
  action: z.enum(['continue', 'focus', 'verify', 'finish']),
}).strict()
export type Verdict = z.infer<typeof Verdict>

const SYSTEM = `你是只读任务监督员。只依据给定的枚举、计数和布尔信号判断任务是否偏离原范围，不推测缺失事实。
只返回 JSON {"effort":"medium|high|original","action":"continue|focus|verify|finish"}，每项只选一个值。
对照 goal 中的目标、层级限制、预期行为与 recent 最近的“动作:对象:结果”。跨层读取可以是必要调查，改错层或无依据扩大测试才提示收敛。工具返回不代表验收；acceptance 是已观察的检查状态，不能推断已通过原场景。
局部且根因明确用 medium，仍需定位用 high，风险高、验证失败或证据不足用 original。路由别名本身不是鉴权逻辑变更。
正常工作 continue，重复调查、无进展或超范围 focus，修改后缺原场景证据 verify，已有通过的验证且没有待办风险时 finish。不得跳过要求的全量检查、授权或交付。`

async function decide(llm: LlmRuntime, config: SupervisorConfig, run: RepairTurn, trigger: Trigger, signal: AbortSignal) {
  // Project an allowlist, not a redacted copy of user input: paths, secrets and code cannot reach another provider.
  const input = JSON.stringify({ trigger, ...run.evidence() })
  const assembler = new BlockAssembler()
  let finished = false, size = 0
  for await (const chunk of llm.stream({ provider: config.provider, model: config.model, purpose: 'supervision',
    ...(config.reasoningEffort ? { reasoningEffort: ReasoningEffortId(config.reasoningEffort) } : {}),
    system: SYSTEM, messages: [{ role: 'user', content: [{ type: 'text', text: input }] }], tools: [], maxTokens: 384, signal })) {
    signal.throwIfAborted()
    if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
        (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) throw new Error('Unexpected supervisor tool call')
    if (chunk.type === 'text-delta') size += chunk.text.length
    if (chunk.type === 'block-end' && chunk.block.type === 'text') size += chunk.block.text.length
    if (size > 2048) throw new Error('Supervisor response too large')
    if (chunk.type === 'finish') finished = chunk.reason.kind === 'stop'
    assembler.push(chunk)
  }
  if (!finished) throw new Error('Supervisor request did not complete')
  const raw = assembler.blocks().filter(b => b.type === 'text').map(b => b.text).join('').trim()
  return Verdict.parse(JSON.parse(raw))
}

/** An obsolete verdict cannot cross a user steer, edit, failure, new turn or plugin unload. */
export class Advisor {
  private pending?: AbortController
  private readonly budget = 4

  constructor(private readonly llm: LlmRuntime, private readonly config: SupervisorConfig, private readonly run: RepairTurn) {}

  cancel() {
    this.pending?.abort()
    this.pending = undefined
  }

  request(trigger: Trigger, signal: AbortSignal) {
    const { run, config } = this
    if (!config.useModel || signal.aborted || run.metrics.supervisorCalls >= this.budget) return
    this.cancel()
    const request = this.pending = new AbortController()
    const revision = run.revision
    const timeout = AbortSignal.timeout(8_000)
    const lifetime = AbortSignal.any([signal, timeout, request.signal])
    run.metrics.supervisorCalls++
    void decide(this.llm, config, run, trigger, lifetime).then(verdict => {
      if (!lifetime.aborted && this.pending === request && run.revision === revision) run.advise(verdict)
    }).catch(() => {
      if (!request.signal.aborted && !signal.aborted) run.metrics.supervisorFailures++
    }).finally(() => { if (this.pending === request) this.pending = undefined })
  }
}
