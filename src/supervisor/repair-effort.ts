/** DSH freezes each step before pre-step. Use native selection between requests, never rewrite a prepared stream. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { LlmModelReasoningInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { key } from '../core/ids.ts'
import { KV } from '../kv.ts'
import type { Store } from '../app/store.ts'

export interface EffortOverride {
  /** Older recovery markers have no id. Two new turns may choose exactly the same route and level. */
  id?: string
  route: string
  original?: ReasoningEffortId
  applied: ReasoningEffortId
  /** Until the new selection is durable the session log may still end at this temporary level. */
  previous?: ReasoningEffortId
}

/** A manual selection wins, even when it arrives during a capability lookup or after an automatic downshift. */
export class RepairEffort {
  private baseline?: Readonly<ModelSelection>
  private capabilities?: LlmModelReasoningInfo
  private override?: EffortOverride
  private writing = false
  private manual = false
  private readonly name

  constructor(private readonly agent: Agent, private readonly store: Store, private readonly afterFlush: (cleanup: () => void) => void) {
    this.name = KV.sessions.repairEffort(key(agent.id))
  }

  /** Recover an interrupted override only if the very same route and temporary level are still selected. */
  recover() {
    this.override = this.store.get(this.name)
    this.restore()
  }

  get reduced() { return this.override !== undefined }

  selectionChanged() {
    if (this.writing) return
    this.manual = true
    this.retire()
  }

  prepare(ctx: Context, selection: Readonly<ModelSelection>, signal: AbortSignal) {
    if (this.manual || this.baseline) return
    this.baseline = selection
    // Fetch metadata once alongside the first request. An unavailable capability never blocks the original model.
    void ctx.llm.resolveModelInfo(selection.provider, selection.model, signal).then(info => {
      if (!signal.aborted) this.capabilities = info.reasoning
    }, () => { /* Keep the captured selection. The normal request owns provider errors. */ })
  }

  adjust(target: 'medium' | 'high' | undefined) {
    if (!target) return this.restore()
    const base = this.baseline, info = this.capabilities
    if (this.manual || !base || !info) return
    const current = this.agent.model.current()
    if (!current || current.provider !== base.provider || current.model !== base.model ||
      current.reasoningEffort !== (this.override?.applied ?? base.reasoningEffort)) return this.selectionChanged()
    // The adapter guarantees ascending order, but effort ids are not portable to another model.
    const ceiling = info.efforts.findIndex(e => e.id === (base.reasoningEffort ?? info.defaultEffort))
    const lower = info.efforts.find((e, index) => index < ceiling && (e.id === target || e.id === 'high'))
    if (!lower) return this.restore()
    if (this.override?.applied === lower.id) return
    const lease = { id: randomUUID(), route: key(base.provider, base.model), original: base.reasoningEffort, applied: lower.id }
    const previous = this.override?.applied
    this.store.set(this.name, previous ? { ...lease, previous } : lease)
    this.override = lease
    this.select({ ...base, reasoningEffort: lower.id })
    if (previous) this.checkpoint(lease, () => this.store.set(this.name, lease))
  }

  restore() {
    const lease = this.override
    if (!lease) return
    const current = this.agent.model.current()
    if (current?.reasoningEffort !== undefined && key(current.provider, current.model) === lease.route &&
      (current.reasoningEffort === lease.applied || current.reasoningEffort === lease.previous)) {
      this.select({ provider: current.provider, model: current.model, ...(lease.original ? { reasoningEffort: lease.original } : {}) })
    }
    this.retire()
  }

  private retire() {
    const lease = this.override
    if (!lease) return
    this.override = undefined
    this.checkpoint(lease, () => this.store.delete(this.name))
  }

  private checkpoint(lease: EffortOverride, update: () => void) {
    this.afterFlush(() => this.store.atomic(() => {
      const current = this.store.get(this.name)
      if (current && current.id === lease.id) update()
    }))
  }

  private select(selection: ModelSelection) {
    this.writing = true
    try { this.agent.model.select(selection) } finally { this.writing = false }
  }
}
