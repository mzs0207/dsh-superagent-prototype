import { RemoteManagementError } from './managed-types.ts'

export type RemotePhase = 'prepare' | 'queue' | 'credentials' | 'connect' | 'authenticate' | 'authorize' | 'command' | 'forward'
  | 'db-connect' | 'begin' | 'statement' | 'verify' | 'commit' | 'committed' | 'rollback' | 'drain'
export type RemoteKind = 'ssh' | 'probe' | 'sql' | 'inspect'
export type RemoteLog = (line: string) => void

/** An abort must settle the caller even when the underlying library never acknowledges teardown. */
export async function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const stop = Promise.withResolvers<never>()
  const abort = () => stop.reject(interruption(signal))
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try { return await Promise.race([stop.promise, work]) }
  finally { signal.removeEventListener('abort', abort) }
}

export function interruption(signal: AbortSignal) {
  return signal.reason?.name === 'TimeoutError'
    ? new RemoteManagementError(400, 'remote/timeout', 'Remote operation timed out.')
    : new RemoteManagementError(400, 'remote/cancelled', 'Remote operation cancelled.')
}

export function unknownCommit() {
  return new RemoteManagementError(500, 'database_commit_unknown', 'The COMMIT result is unknown. Read back the data before retrying.')
}

/** One deadline per operation, including slot acquisition. Transport-only callers start it at connect. */
export class RemoteCall {
  readonly started = Date.now()
  readonly signal: AbortSignal
  private current: RemotePhase = 'prepare'
  private readonly times: string[] = []
  get phase() { return this.current }
  set phase(value: RemotePhase) {
    this.current = value
    if (this.log) this.times.push(`${value}:${Date.now() - this.started}`)
  }
  private timer?: NodeJS.Timeout
  private stoppedAt?: number
  private readonly onStop = () => { this.stoppedAt = Date.now() }

  constructor(signal: AbortSignal, timeoutMs: number, private readonly kind: RemoteKind, private readonly log?: RemoteLog) {
    const deadline = new AbortController()
    this.timer = setTimeout(() => deadline.abort(new DOMException('Remote deadline', 'TimeoutError')), timeoutMs)
    this.signal = AbortSignal.any([signal, deadline.signal])
    this.signal.addEventListener('abort', this.onStop, { once: true })
    if (this.signal.aborted) this.onStop()
  }

  async wait<T>(phase: RemotePhase, start: () => Promise<T>): Promise<T> {
    if (this.signal.aborted) throw interruption(this.signal)
    this.phase = phase
    return interruptible(start(), this.signal)
  }

  finish(reason: 'ok' | 'failed' | 'unknown' | 'committed' | 'not_sent' | 'exited') {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.signal.removeEventListener('abort', this.onStop)
    const at = this.stoppedAt
    const cause = at === undefined ? reason : this.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
    const stop = at === undefined ? '' : ` ${cause}At=${new Date(at).toISOString()}`
    this.log?.(`remote=${this.kind} phase=${this.phase} phasesMs=${this.times.join(',')} elapsedMs=${Date.now() - this.started} exit=${reason}${stop} reason=${cause}`)
  }
}
