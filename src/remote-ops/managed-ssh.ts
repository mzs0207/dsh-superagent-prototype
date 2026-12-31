/** Native SSH transport: credentials never enter argv, environment, files or tool arguments. */
import { createHash, timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import { RemoteCall, interruptible, interruption, unknownCommit } from './remote-call.ts'
import { Client, type ConnectConfig, type ClientChannel } from 'ssh2'
import type { ProcessLimits, ProcessResult } from './runner.ts'
import { FingerprintSchema, RemoteManagementError, type SshSecret } from './managed-types.ts'

export type SshConnection = ProbeAddress & { username: string; fingerprint: string } & SshSecret
export interface ProbeAddress { host: string; port: number }
export const hostFingerprint = (key: Buffer): string => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
const sameFingerprint = (a: string, b: string): boolean => {
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
const baseConfig = (address: ProbeAddress, limits: ProcessLimits): ConnectConfig => ({ host: address.host, port: address.port,
  readyTimeout: Math.min(15000, limits.timeoutMs), keepaliveInterval: 5000, keepaliveCountMax: 2, tryKeyboard: false })

function authenticatedConfig(connection: SshConnection, limits: ProcessLimits, onMismatch: () => void): ConnectConfig {
  return { ...baseConfig(connection, limits), username: connection.username,
    password: connection.password, privateKey: connection.privateKey, passphrase: connection.passphrase || undefined,
    authHandler: [connection.privateKey === undefined ? 'password' : 'publickey'], hostVerifier: (key: Buffer) => {
      const matches = sameFingerprint(hostFingerprint(key), connection.fingerprint)
      if (!matches) onMismatch()
      return matches
    } }
}

// ssh2.Client.destroy() skips half-closed sockets. Own the socket so releasing a slot never
// relies on the peer sending FIN or ssh2 emitting another close event.
function connect(client: Client, address: ProbeAddress, config: ConnectConfig, call: RemoteCall) {
  call.phase = 'connect'
  const socket = net.createConnection({ host: address.host, port: address.port })
  socket.once('connect', () => { call.phase = 'authenticate' })
  try { client.connect({ ...config, sock: socket }) }
  catch (error) { socket.destroy(); throw error }
  return socket
}

/** Performs only the key exchange, rejecting the key before any authentication is sent. */
export async function probeHostKey(address: ProbeAddress, signal: AbortSignal, limits: ProcessLimits,
  operation?: RemoteCall): Promise<string> {
  const call = operation ?? new RemoteCall(signal, limits.timeoutMs, 'probe')
  const client = new Client(), result = Promise.withResolvers<string>()
  const fail = () => result.reject(new RemoteManagementError(400, 'remote/network',
    'Could not obtain the SSH host key; check address, port and network access'))
  let socket: net.Socket | undefined, received = false
  client.on('error', fail)
  client.once('close', fail)
  try {
    signal.throwIfAborted()
    try {
      socket = connect(client, address, { ...baseConfig(address, limits), username: '__dsh_hostkey_probe__', authHandler: [],
        hostVerifier: (key: Buffer) => { result.resolve(hostFingerprint(key)); return false } }, call)
    } catch { fail() }
    const fingerprint = await interruptible(result.promise, call.signal)
    received = true
    return fingerprint
  } finally {
    socket?.destroy()
    if (!operation) call.finish(received ? 'ok' : 'failed')
  }
}

/** Run one non-interactive SSH command; undefined means authentication test only. */
export async function runManagedSsh(connection: SshConnection, command: string | undefined,
  signal: AbortSignal, limits: ProcessLimits, beforeCommand?: () => Promise<void>,
  call = new RemoteCall(signal, limits.timeoutMs, 'ssh')): Promise<ProcessResult> {
  const client = new Client(), done = Promise.withResolvers<void>()
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  let saved = 0, truncated = false, sent = false, finished = false
  let exitCode: number | null = null, exitSignal: string | null = null, error: string | undefined
  let channel: ClientChannel | undefined, socket: net.Socket | undefined
  const active = call.signal
  const collect = (into: Buffer[], data: Buffer | string) => {
    if (finished) return
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const keep = Math.min(chunk.length, limits.maxOutputBytes - saved)
    if (keep) { into.push(Buffer.from(chunk.subarray(0, keep))); saved += keep }
    if (keep < chunk.length) truncated = true
  }
  const failed = (message: string) => {
    error ??= message
    done.resolve()
  }
  const exited = (code: number | null, kind?: string) => {
    if (typeof code === 'number') exitCode = code
    if (typeof kind === 'string') exitSignal = kind
    call.phase = 'drain'
  }
  client.on('error', (failure: Error & { level?: string }) => {
    const method = connection.privateKey === undefined ? 'password' : 'private key'
    failed(failure.level === 'client-authentication' ? `SSH ${method} authentication failed`
      : 'SSH connection failed; check address, port and network access')
  })
  client.once('close', () => done.resolve())
  client.once('ready', async () => {
    if (finished || active.aborted || error) return
    if (command === undefined) { exitCode = 0; done.resolve(); return }
    if (beforeCommand) {
      call.phase = 'authorize'
      try { await beforeCommand() } catch (failure) { done.reject(failure); return }
      if (finished || active.aborted || error) return
    }
    call.phase = 'command'
    try {
      client.exec(command, { pty: false }, (failure, stream) => {
        if (finished || active.aborted) { stream?.destroy(); return }
        if (failure) { failed('SSH server refused the command'); return }
        channel = stream
        stream.on('data', (chunk: Buffer) => collect(stdout, chunk))
        stream.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk))
        stream.on('error', () => failed('SSH command stream failed'))
        stream.once('exit', exited)
        stream.once('close', (code: number | null, kind?: string) => { exited(code, kind); done.resolve() })
        stream.end()
      })
      sent = true
    } catch { failed('Could not start the SSH command') }
  })
  try {
    signal.throwIfAborted()
    FingerprintSchema.parse(connection.fingerprint)
    try {
      socket = connect(client, connection, authenticatedConfig(connection, limits, () => {
        error = 'SSH host key changed or is not trusted; verify the fingerprint in the management page'
      }), call)
    } catch { failed('Could not start the SSH connection') }
    try { await interruptible(done.promise, active) }
    catch (failure) { if (!active.aborted) throw failure }
    const timedOut = active.aborted && active.reason?.name === 'TimeoutError'
    const cancelled = active.aborted && !timedOut
    const ok = exitCode === 0 && !error && !active.aborted
    if (exitCode !== null && exitCode !== 0) error ??= `SSH command exited with status ${exitCode}`
    const commandState = !sent ? 'not_sent' : exitCode !== null || exitSignal !== null ? 'exited' : 'unknown'
    const reason = cancelled ? 'SSH operation cancelled' : timedOut ? 'SSH connection timed out'
      : error ?? 'SSH connection closed before the operation completed'
    call.finish(ok ? 'ok' : command === undefined ? 'failed' : commandState)
    return { ok, exitCode, signal: exitSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
      truncated, timedOut, cancelled, durationMs: Date.now() - call.started, ...(command !== undefined ? { commandState } : {}),
      ...(!ok ? { error: commandState === 'unknown' ? `${reason}. Remote outcome unknown; verify state before retrying.` : reason } : {}) }
  } finally {
    finished = true
    socket?.destroy()
    channel?.destroy()
    call.finish('failed')
  }
}

/** One direct TCP channel. Closing the SSH connection must never mask a completed COMMIT. */
export async function withManagedSshForward<T>(connection: SshConnection, destination: ProbeAddress, signal: AbortSignal,
  limits: ProcessLimits, use: (channel: ClientChannel, call: RemoteCall) => Promise<T>,
  call = new RemoteCall(signal, limits.timeoutMs, 'sql')): Promise<T> {
  const client = new Client(), ready = Promise.withResolvers<ClientChannel>()
  let changedKey = false, finished = false, channel: ClientChannel | undefined, socket: net.Socket | undefined
  const fail = () => ready.reject(new RemoteManagementError(400, changedKey ? 'remote/untrusted' : 'ssh_connect_failed', changedKey
    ? 'SSH host key changed; verify the fingerprint in the management page.'
    : 'SSH authentication or connection failed for the saved host.'))
  client.on('error', fail)
  client.once('close', fail)
  client.once('ready', () => {
    if (finished || call.signal.aborted) return
    call.phase = 'forward'
    const refused = () => ready.reject(new RemoteManagementError(400, 'ssh_forward_failed',
      'The saved SSH host could not forward TCP to the saved database. Check forwarding permission and the database route from that host.'))
    try {
      client.forwardOut('127.0.0.1', 0, destination.host, destination.port, (error, stream) => {
        if (error) { refused(); return }
        if (finished || call.signal.aborted) { stream.destroy(); return }
        channel = stream
        stream.on('error', () => { /* pg reports sanitized channel errors. */ })
        ready.resolve(stream)
      })
    } catch { refused() }
  })
  try {
    signal.throwIfAborted()
    FingerprintSchema.parse(connection.fingerprint)
    try { socket = connect(client, connection, authenticatedConfig(connection, limits, () => { changedKey = true }), call) }
    catch { fail() }
    const stream = await interruptible(ready.promise, call.signal)
    if (call.signal.aborted) throw interruption(call.signal)
    const value = await interruptible(use(stream, call), call.signal)
    call.finish(call.phase === 'committed' ? 'committed' : 'ok')
    return value
  } catch (error) {
    if (call.phase === 'commit') throw unknownCommit()
    if (call.phase === 'committed') {
      call.finish('committed')
      throw new RemoteManagementError(409, 'database_commit_confirmed', 'COMMIT was acknowledged before interruption. Do not execute it again.')
    }
    throw error
  } finally {
    finished = true
    socket?.destroy()
    channel?.destroy()
    call.finish(call.phase === 'commit' ? 'unknown' : 'failed')
  }
}
