/** Pause only the uncommitted model attempt. The native loop retains the step, its tool results and permissions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { optimizationFailure } from './optimization.ts'

const SIGN_IN = 'ChatGPT 登录已失效。请在 2 分钟内重新登录 Codex 订阅。凭据变动后仅重试当前模型请求，不重新启动任务。已执行的操作不要重复，写入结果不明时先只读核实。'
const MAX_RECHECKS = 4
const CHECK = '模型认证失败。请检查模型提供方的账号和凭据，解决后再继续。不会自动重试。'
const instruction = ({ source }: UserMessage) => source.kind === 'user' || source.kind === 'retry' ||
  (source.kind === 'dsh-superagent' && source.form === 'relay')

export function installModelSignIn(ctx: Context, lifetime: AbortSignal, allowed: (agent: Agent) => boolean, changed: (count: number) => void) {
  const waiting = new Map<Agent, (ready: boolean) => void>()
  const attempts = new WeakMap<Agent, { turn: number; step: number; model?: string; deadline: number; revision: number; retries: number }>()
  const interrupted = new WeakSet<Agent>()
  let revision = 0, account: CredentialKey | undefined
  // The vault announces account edits as well as sign-ins. Only another model response can confirm recovery.
  async function checkGrant(key: CredentialKey, generation: number, pending: ((ready: boolean) => void)[]) {
    const info = await ctx.get('credentials')?.describeRecord(key).catch(() => {
      ctx.logger.warn('Cannot verify Codex account metadata; sign-in wait remains active')
      return undefined
    })
    if (generation === revision && info?.configured && info.kind === 'grant') {
      for (const resume of pending) resume(true)
    }
  }
  const listeners = [
    ctx.on('credentials/record-updated', key => {
      if (key !== 'codex-subscription/accounts') return
      account = key
      revision++
      if (waiting.size) void checkGrant(key, revision, [...waiting.values()])
    }),
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (instruction(message)) waiting.get(agent)?.(false)
    }),
    ctx.on('agent/disposed', ({ agent }) => { waiting.get(agent)?.(false) }),
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle' || !interrupted.delete(agent) || lifetime.aborted) return
      // A steer received during a live request would otherwise stay parked when that request fails.
      if (agent.inbox.nextStep.some(instruction) || agent.inbox.nextTurn.some(instruction)) {
        agent.steer(createUserMessage({ source: { kind: 'dsh-superagent', form: 'notice', summary: '登录等待已结束' },
          content: [{ type: 'text', text: '收到新指令，已停止旧请求的登录等待。按最新指令处理，不要重复已执行的操作。' }] }))
      }
    }),
    ctx.on('agent/request-error', async ({ agent, provider, turn, step, failure, signal }, next) => {
      if (failure.code === 'CODEX_IP_DENIED' || failure.status === 403 ||
          (failure.code !== 'AUTH' && failure.status !== 401) || signal.aborted || lifetime.aborted) return next()
      const selection = agent.model.current()
      const eligible = provider === 'openai-codex' && selection?.provider === provider &&
        optimizationFailure(failure).reason === 'auth-required' && ctx.get('credentials') && allowed(agent)
      let attempt = attempts.get(agent)
      if (attempt?.turn !== turn) {
        attempt = { turn, step, model: selection?.model, deadline: Date.now() + 120_000, revision, retries: 0 }
        attempts.set(agent, attempt)
        agent.session.append('user/message', createUserMessage({ source: { kind: 'dsh-superagent', form: 'notice',
          summary: eligible ? '模型登录已失效' : '模型认证失败' }, content: [{ type: 'text', text: eligible ? SIGN_IN : CHECK }] }), { surfaceOp: 'append' })
      }
      const remaining = attempt.deadline - Date.now()
      if (!eligible || attempt.step !== step || attempt.model !== selection.model ||
          attempt.retries >= MAX_RECHECKS || remaining <= 0) return next()

      const stop = AbortSignal.any([lifetime, signal])
      const { promise, resolve } = Promise.withResolvers<boolean>()
      const cancel = () => resolve(false)
      const timeout = setTimeout(cancel, remaining)
      timeout.unref()
      stop.addEventListener('abort', cancel, { once: true })
      waiting.set(agent, resolve)
      changed(waiting.size)
      try {
        if (stop.aborted || agent.inbox.nextTurn.some(instruction) || agent.inbox.nextStep.some(instruction)) cancel()
        // The owner may have signed in while the previous, still unauthorized request was in flight.
        else if (account && attempt.revision !== revision) void checkGrant(account, revision, [resolve])
        const ready = await promise
        if (stop.aborted || ctx.agents.get(agent.id) !== agent || agent.status !== 'running' || !allowed(agent)) return
        if (agent.inbox.nextTurn.some(instruction) || agent.inbox.nextStep.some(instruction)) {
          interrupted.add(agent)
          agent.cancel({ kind: 'hook', reason: 'New input superseded the sign-in wait' }, { keepInbox: true })
          return
        }
        const current = agent.model.current()
        if (ready && Date.now() < attempt.deadline && current?.provider === provider && current.model === selection.model) {
          attempt.revision = revision
          attempt.retries++
          return { kind: 'retry' }
        }
      } finally {
        clearTimeout(timeout)
        stop.removeEventListener('abort', cancel)
        waiting.delete(agent)
        changed(waiting.size)
      }
    }),
  ]
  lifetime.addEventListener('abort', () => { for (const off of listeners) off() }, { once: true })
}
