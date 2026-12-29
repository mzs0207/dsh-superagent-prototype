/** One-shot assessments only. The supervisor never sees the transcript or supplies free-form instructions. */
import { BlockAssembler, LLM_FAILURE_CODES, LlmError, ReasoningEffortId, type LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { optimizationFailure, type FailureDiagnostic } from '../app/optimization.ts'
import type { SupervisorConfig } from './index.ts'
import type { RepairTurn } from './repair.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { supervision: true }
}

export type Trigger = 'request' | 'scope-change' | 'repeat' | 'checkpoint' | 'stalled' | 'verified' | 'failure'
export type SupervisorFailure = FailureDiagnostic & { trigger: Trigger }
const Verdict = z.object({
  effort: z.enum(['medium', 'high', 'original']),
  action: z.enum(['continue', 'focus', 'verify', 'finish']),
}).strict()
export type Verdict = z.infer<typeof Verdict>

const RULES = `只依据给定的枚举、计数和布尔信号判断任务是否偏离原范围，不推测缺失事实。
对照 goal 中可识别的约束与 recent 最近的“动作:对象:结果”。目标为空、没有编辑或测试、步骤较多都不代表偏离。不要假设任务需要写入。工具返回不代表验收，不能推断已通过原场景。
局部且根因明确用 medium，仍需定位用 high，风险高、验证失败或证据不足用 original。
正常工作 continue，重复调查、无进展或超范围 focus，修改后缺原场景证据 verify，证据充分且没有待办风险时 finish。不得跳过要求的全量检查、授权或交付。`
const FORMAT = '{"effort":"medium|high|original","action":"continue|focus|verify|finish"}'
const SYSTEM = `你是只读任务监督员。${RULES}\n只返回 JSON ${FORMAT}，每项只选一个值。`

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Offer only bounded supervision signals to a matching advisor-owned call. Never carry task text on the bus. */
    'dsh-superagent/intent-supervision'(agent: Agent, provider: string, model: string, signal: AbortSignal): ReturnType<Advisor['share']>
  }
}

/** Preserve only recognized codes and HTTP statuses, never raw provider or validation errors. */
function providerFailure(error: unknown): FailureDiagnostic {
  const value = error instanceof LlmError ? error.failure : error
  const { reason, errors } = optimizationFailure(value)
  const fact = errors.find(e => e.reason === reason)
  const raw = value && typeof value === 'object' && 'code' in value ? value.code : undefined
  const code = typeof raw === 'string' && (Object.hasOwn(LLM_FAILURE_CODES, raw) || /^HTTP_[45]\d\d$/.test(raw)) ? raw : fact?.code
  let cause = reason
  if (cause === 'unknown') {
    if (code === 'TRANSPORT') cause = 'network'
    else if (code === 'TIMEOUT') cause = 'timeout'
    else if (code === 'RATE_LIMIT') cause = 'rate-limited'
    else cause = 'provider-error'
  }
  return { reason: cause, code, status: fact?.status }
}

async function decide(llm: LlmRuntime, config: SupervisorConfig, run: RepairTurn, trigger: Trigger, signal: AbortSignal): Promise<Verdict | FailureDiagnostic> {
  // Project an allowlist, not a redacted copy of user input: paths, secrets and code cannot reach another provider.
  const input = JSON.stringify({ trigger, ...run.evidence() })
  const assembler = new BlockAssembler()
  let finished = false, size = 0
  for await (const chunk of llm.stream({ provider: config.provider, model: config.model, purpose: 'supervision',
    ...(config.reasoningEffort ? { reasoningEffort: ReasoningEffortId(config.reasoningEffort) } : {}),
    system: SYSTEM, messages: [{ role: 'user', content: [{ type: 'text', text: input }] }], tools: [], maxTokens: 384, signal })) {
    signal.throwIfAborted()
    if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
        (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) return { reason: 'unexpected-tool-call' }
    if (chunk.type === 'text-delta') size += chunk.text.length
    if (chunk.type === 'block-end' && chunk.block.type === 'text') size += chunk.block.text.length
    if (size > 2048) return { reason: 'response-too-large' }
    if (chunk.type === 'finish') {
      const { reason } = chunk
      if (reason.kind === 'error' || reason.kind === 'aborted') return providerFailure(reason.failure)
      if (reason.kind === 'max-tokens') return { reason: 'max-tokens' }
      if (reason.kind === 'tool-calls') return { reason: 'unexpected-tool-call' }
      finished = reason.kind === 'stop'
    }
    assembler.push(chunk)
  }
  if (!finished) return { reason: 'incomplete-stream' }
  const raw = assembler.blocks().filter(b => b.type === 'text').map(b => b.text).join('').trim()
  if (!raw) return { reason: 'empty-response' }
  let json: unknown
  try { json = JSON.parse(raw) } catch { return { reason: 'invalid-json' } }
  const parsed = Verdict.safeParse(json)
  return parsed.success ? parsed.data : { reason: 'invalid-verdict' }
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

  private begin(trigger: Trigger, signal: AbortSignal) {
    const { run, config } = this
    if (!config.useModel || signal.aborted || run.metrics.supervisorCalls >= this.budget) return
    this.cancel()
    const request = this.pending = new AbortController()
    const revision = run.revision
    const timeout = AbortSignal.timeout(8_000)
    const lifetime = AbortSignal.any([signal, timeout, request.signal])
    run.metrics.supervisorCalls++
    const settle = (result: Verdict | FailureDiagnostic) => {
      if (this.pending !== request) return
      this.pending = undefined
      if (request.signal.aborted || signal.aborted) return
      if ('reason' in result) {
        const errors = run.metrics.supervisorErrors ??= []
        errors.push({ trigger, ...result })
        run.metrics.supervisorFailures = errors.length
      } else if (!timeout.aborted && run.revision === revision) {
        run.advise(result)
        return true
      }
    }
    // Account for the deadline even if the adapter ignores abort until after turn/end.
    const expired = () => settle({ reason: 'timeout' })
    timeout.addEventListener('abort', expired, { once: true })
    return { lifetime, settle, dispose: () => timeout.removeEventListener('abort', expired) }
  }

  request(trigger: Trigger, signal: AbortSignal) {
    const call = this.begin(trigger, signal)
    if (!call) return
    void decide(this.llm, this.config, this.run, trigger, call.lifetime)
      .then(call.settle, error => call.settle(providerFailure(error)))
      .finally(call.dispose)
  }

  share(provider: string, model: string, signal: AbortSignal) {
    const { config, run } = this
    if (!config.useModel || provider !== config.provider || model !== config.model || config.reasoningEffort !== 'low') return
    const trigger = run.takeTrigger(true)
    if (!trigger) return
    const call = this.begin(trigger, signal)
    if (!call) return
    return {
      signal: call.lifetime,
      evidence: { trigger, ...run.evidence() },
      instructions: `格式：{"needsPlan":false,"supervision":${FORMAT}}。每项只选一个值。只用 supervision 输入进行监督判断。${RULES}`,
      finish(value: unknown, failure?: unknown) {
        call.dispose()
        if (failure) {
          call.settle(providerFailure(failure))
          return false
        }
        const verdict = Verdict.safeParse(value)
        return call.settle(verdict.success ? verdict.data : { reason: 'invalid-verdict' }) === true
      },
    }
  }
}
