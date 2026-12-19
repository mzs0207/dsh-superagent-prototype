/** Optional Cordis entry. The host owns durable state, this plugin owns all intervention hooks. */
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { installConvergence } from './convergence.ts'
import type {} from '../app/runtime.ts'

export const name = 'dsh-superagent-supervisor'
export const inject = ['orchestrator', 'agents', 'sessions', 'llm']
export interface SupervisorConfig {
  useModel: boolean
  provider: string
  model: string
  reasoningEffort: string
}
export const Config = s.object({
  useModel: s.boolean().default(true).description('Ask a tool-free model about bounded task signals. Off keeps local supervision only.'),
  provider: s.string().min(1).default('openai-codex').description('Provider for supervision, not the conversation model.'),
  model: s.string().min(1).default('gpt-6-luna').description('Lightweight supervision model.'),
  reasoningEffort: s.string().default('low').description('Effort for the supervision call. Empty follows the provider default.'),
})

export function apply(ctx: Context, config: SupervisorConfig) {
  ctx.effect(() => ctx.orchestrator.attachSupervisor(({ masterId, store, optimization }) =>
    installConvergence(ctx, masterId, store, optimization, config)), 'supervisor: conversation and worker oversight')
}
