/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import { z } from 'zod'
import { key, type OutboundMessage, type Outbox as OutboxPort, type ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import { gone } from '../sources/feishu-channel.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { FeishuConfig } from '../sources/feishu.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'

const FeishuSentMessage = z.object({ message_id: z.string().min(1) })

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts' | 'get' | 'set' | 'delete'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'>
  readonly commands: Commands
  paused(): boolean
}

/**
 * Persists outbound channel messages as receipts; configured ZenTao notifications use Feishu, otherwise the Source channel.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }
    if (receipt.channel.source === 'feishu' && receipt.kind === 'notice' && receipt.channel.address.inspection) {
      const recipient = sources.instance<FeishuConfig>('feishu')?.config.notificationOpenId
      const app = commands.deployment.feishu?.appId
      if (!app) throw new Later('Waiting for the Feishu bot')
      if (!recipient || key(app, recipient) !== receipt.channel.address.inspection) {
        store.receipts.settle(receipt, 'channelIgnored'); return
      }
      await commands.lark(['im', '+messages-send', '--user-id', recipient, '--text', receipt.text, '--idempotency-key', receipt.id])
      store.receipts.settle(receipt, 'sent')
      return
    }
    // Choose at delivery time so already queued ZenTao notes also respect the operator's notification setting.
    const feishu = receipt.channel.source === 'zentao' ? sources.instance<FeishuConfig>('feishu') : undefined
    if (feishu?.enabled && feishu.config.notificationOpenId) {
      const appId = commands.deployment.feishu?.appId
      if (!appId) throw new Later('The Feishu bot application is unavailable; notification waits for credentials to recover')
      const { bugId, url } = receipt.channel.address
      // Notices carry the worker's full evidence to the fixed operator; they are not IM replies and keep their text.
      const text = `禅道 Bug #${bugId}\n${url}\n\n${receipt.text}`
      const topicScope = key(receipt.channel.thread, appId, feishu.config.notificationOpenId)
      const topicKey = KV.zentao.feishuTopic(topicScope), startKey = KV.zentao.feishuTopicStart(topicScope)
      let root = store.get(topicKey), start = store.get(startKey)
      if (!root) {
        // Keep one immutable creation request even if its response is lost or its receipt is withdrawn.
        if (!start) { start = { id: receipt.id, text }; store.set(startKey, start) }
        const sent = await commands.lark(['im', '+messages-send', '--user-id', feishu.config.notificationOpenId,
          '--text', start.text, '--idempotency-key', start.id])
        const confirmed = FeishuSentMessage.parse(sent).message_id, first = start.id === receipt.id
        store.atomic(() => {
          store.set(topicKey, confirmed)
          // Reverse the root to its scope so a follow-up reply is one lookup, not a scan of the topic family.
          store.set(KV.zentao.feishuRoot(confirmed), topicScope)
          if (first) store.receipts.settle(receipt, 'sent')
        })
        if (first) return
        root = confirmed
      }
      // The immutable creation request stays recorded: it is what tells this receipt apart from later notices of the topic.
      try {
        if (start?.id !== receipt.id) await commands.lark(['im', '+messages-reply', '--message-id', root, '--text', text,
          '--reply-in-thread', '--idempotency-key', receipt.id])
      } catch (error) {
        // A recalled root never revives: forget it so the next notice opens a fresh topic instead of retrying forever.
        if (!gone(error)) throw error
        store.atomic(() => {
          store.delete(topicKey); store.delete(startKey); store.delete(KV.zentao.feishuRoot(root))
          store.receipts.settle(receipt, 'channelGone')
        })
        return
      }
      store.receipts.settle(receipt, 'sent')
      return
    }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    const result = await sources.send(receipt, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    store.receipts.settle(receipt, result === 'gone' ? 'channelGone' : 'sent')
  }
}
