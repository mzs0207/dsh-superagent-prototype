/** A turn's local display projection. Never persist commands, arguments, responses or prompts. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { countEvent } from '../advisor/usage.ts'
import { key } from '../core/ids.ts'
import { shellSignals, simpleRead } from '../supervisor/commands.ts'
import { operationReceipt, remoteOperation, shellOperation, type Operation } from '../supervisor/operations.ts'
import { checkOutcome, type SupervisorEvent } from '../supervisor/repair.ts'

type Phase = 'preparing' | 'model' | 'retry' | 'approval' | 'question' | 'job' | 'read' | 'edit' | 'test' | 'shell'
  | 'inspect' | 'write' | 'tool' | 'completed' | 'interrupted' | 'failed' | 'blocked'
type Bucket = 'model' | 'tools' | 'waiting' | 'other'
type Status = 'returned' | 'failed' | 'unknown' | 'passed' | 'pending' | 'confirmed'
interface Call { phase: Phase; start: number; operation?: Operation; query?: string; revision: number }
export interface Activity {
  turn: number; start: number; step: number; phase: Phase; phaseMs: number; duration: number; running: boolean
  model?: string; queued: number; consultations: number; retries: number; repeats: number
  tokens: number; missing: number; elapsed: Record<Bucket, number>
  diagnosis?: 'repeat' | 'slowModel' | 'slowTool'
  history: { phase: Phase; duration: number; status: Status }[]
  edits: number; checks?: 'passed' | 'failed' | 'unconfirmed'; writes: number; verifyWrite: boolean
  tasks?: { done: number; total: number }
  background?: number
  recoverable?: boolean
}

type Event = SupervisorEvent | { type: 'llm/retry' | 'llm/retry-started'; time: number }
  | { type: 'todo/write'; time: number; data: { todos: { status: string }[] } }
function classify(name: string, raw: string, start: number, revision: number): Call {
  const call: Call = { phase: 'tool', start, revision }
  if (name === 'ask_user_question') call.phase = 'question'
  else if (name === 'edit' || name === 'write') call.phase = 'edit'
  else if (['read', 'grep', 'glob', 'web_fetch', 'web_search', 'read_image'].includes(name)) {
    call.phase = 'read'; call.query = key(name, raw)
  } else if (name === 'bash' || name === 'pwsh' || name === 'job_output' || name.startsWith('remote_ops_')) {
    let args: Record<string, unknown>
    try { args = JSON.parse(raw) } catch { return call }
    if (!args || typeof args !== 'object') return call
    if (name === 'job_output') call.phase = args.wait === true ? 'job' : 'tool'
    else if (name.startsWith('remote_ops_')) {
      call.operation = remoteOperation(name, args)
      call.phase = call.operation?.write ? 'write' : 'inspect'
    } else if (typeof args.command === 'string') {
      const signals = shellSignals(args.command, '')
      call.operation = shellOperation(args.command, '', signals.delivery)
      call.phase = call.operation?.write ? 'write' : signals.test ? 'test' : simpleRead(args.command, name === 'pwsh') ? 'read' : 'shell'
      if (call.phase === 'read') call.query = key(name, raw)
    }
  }
  return call
}

/** Account for each wall-clock interval once, even during parallel tools and nested approval waits. */
export class TurnActivity {
  private readonly calls = new Map<string, Call>()
  private readonly approvals = new Set<string>()
  private readonly elapsed = { model: 0, tools: 0, waiting: 0, other: 0 }
  private readonly history: Activity['history'] = []
  private readonly usage = { tokens: 0, missing: 0 }
  private base: Phase = 'preparing'
  private phase: Phase = 'preparing'
  private since: number
  private lastQuery?: string
  private identical = 0
  private step = 0
  private repeats = 0
  private retries = 0
  private edits = 0
  private writes = 0
  private uncertain = false
  private checks?: Activity['checks']
  private tasks?: Activity['tasks']
  consultations = 0
  checkpoint = false
  constructor(readonly turn: number, readonly start: number) { this.since = start }

  private bucket(): Bucket {
    if (this.phase === 'question' || this.phase === 'approval' || this.phase === 'job') return 'waiting'
    if (this.phase === 'model' || this.phase === 'retry') return 'model'
    return this.phase === 'preparing' ? 'other' : 'tools'
  }

  observe(event: Event) {
    this.checkpoint = false
    if ('data' in event && event.data && typeof event.data === 'object' && 'turn' in event.data && event.data.turn !== this.turn) return
    const now = event.time
    switch (event.type) {
      case 'todo/write':
        this.tasks = { done: event.data.todos.filter(item => item.status === 'completed').length, total: event.data.todos.length }
        return
      case 'step/start': this.step = event.data.step; this.base = 'model'; break
      case 'llm/retry': this.retries++; this.base = 'retry'; break
      case 'llm/retry-started': this.base = 'model'; break
      case 'assistant/message': case 'assistant/attempt':
        countEvent(this.usage, event); this.base = 'preparing'; break
      case 'approval/asked': this.approvals.add(event.data.id); break
      case 'approval/decided': this.approvals.delete(event.data.id); break
      case 'tool/call': {
        const { name, arguments: raw, callId } = event.data
        const call = classify(name, raw, now, this.edits)
        this.calls.set(callId, call)
        this.checkpoint = call.phase === 'write' || call.phase === 'shell' || call.phase === 'edit'
        if (call.phase === 'edit') this.checks = undefined
        this.identical = call.query && call.query === this.lastQuery ? this.identical + 1 : 1
        this.lastQuery = call.query
        if (this.identical === 3) this.repeats++
        this.base = 'preparing'
        break
      }
      case 'tool/result': {
        const { message, error } = event.data
        const call = this.calls.get(message.toolCallId)
        if (!call) return
        this.calls.delete(message.toolCallId)
        this.checkpoint = ['test', 'edit', 'write', 'shell'].includes(call.phase)
        let status: Status = message.isError ? 'failed' : 'returned'
        if (call.phase === 'edit' && !message.isError) { this.edits++; this.checks = undefined }
        if (call.phase === 'test' || call.operation?.write) {
          const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
          if (call.operation?.write) {
            const receipt = operationReceipt(call.operation, text, !!message.isError, error?.code)
            if (receipt.state === 'ok') { status = 'confirmed'; this.writes++ }
            else if (receipt.state === 'unknown' || receipt.state === 'unconfirmed') { this.uncertain = true; status = 'unknown' }
            else status = 'failed'
          } else {
            const check = checkOutcome(text, !!message.isError)
            status = check === 'unconfirmed' ? 'unknown' : check
            if (this.edits === call.revision) this.checks = check === 'pending' ? 'unconfirmed' : check
          }
        }
        this.history.push({ phase: call.phase, status, duration: Math.max(0, now - call.start) })
        if (this.history.length > 8) this.history.shift()
        break
      }
      default: return
    }
    // A result may expose a still-running sibling, not a new model call.
    let phase = this.base
    for (const call of this.calls.values()) {
      if (call.phase === 'question') { phase = 'question'; break }
      if (phase !== 'job') phase = call.phase
    }
    if (this.approvals.size) phase = 'approval'
    if (phase !== this.phase) {
      this.elapsed[this.bucket()] += Math.max(0, now - this.since)
      this.phase = phase; this.since = now
    }
  }

  view(agent: Agent | undefined, now: number, end?: SessionEvent<'turn/end'>['data']['reason']['kind']): Activity {
    const elapsed = { ...this.elapsed }, phaseMs = Math.max(0, now - this.since)
    const bucket = this.bucket()
    elapsed[bucket] += phaseMs
    let queued = 0
    if (agent) for (const queue of [agent.inbox.nextStep, agent.inbox.nextTurn]) for (const { source } of queue) {
      if (source.kind === 'user' || source.kind === 'dsh-superagent' && source.form === 'relay') queued++
    }
    const phase = !end ? this.phase : end === 'completed' || end === 'blocked' ? end
      : end === 'error' || end === 'max-tokens' ? 'failed' : 'interrupted'
    const diagnosis = end || bucket === 'waiting' || phase === 'retry' ? undefined : this.identical >= 3 ? 'repeat'
      : phaseMs < 180_000 ? undefined : phase === 'model' ? 'slowModel' : bucket === 'tools' ? 'slowTool' : undefined
    return { turn: this.turn, start: this.start, duration: Math.max(0, now - this.start), running: !end, step: this.step,
      phase, phaseMs, elapsed, diagnosis, history: this.history, model: agent?.model?.current()?.model, ...this.usage,
      queued, tasks: this.tasks, consultations: this.consultations, retries: this.retries, repeats: this.repeats, edits: this.edits,
      checks: this.checks, writes: this.writes, verifyWrite: this.uncertain || [...this.calls.values()].some(call => call.phase === 'write' || call.phase === 'shell') }
  }
}
