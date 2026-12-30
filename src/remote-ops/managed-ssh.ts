/** Native SSH transport: credentials never enter argv, environment, files or tool arguments. */
import { createHash, timingSafeEqual } from 'node:crypto'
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

/** Performs only the key exchange, rejecting the key before any authentication is sent. */
export async function probeHostKey(address: ProbeAddress, signal: AbortSignal, limits: ProcessLimits): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const client = new Client()
    let fingerprint: string | undefined, timedOut = false, cancelled = false, done = false
    const finish = () => {
      if (done) return
      done = true; clearTimeout(timer); signal.removeEventListener('abort', abort)
      if (cancelled) reject(new RemoteManagementError(400, 'remote/cancelled', 'SSH operation cancelled'))
      else if (timedOut) reject(new RemoteManagementError(400, 'remote/timeout', 'SSH connection timed out'))
      else if (fingerprint) resolve(fingerprint)
      else reject(new RemoteManagementError(400, 'remote/network', 'Could not obtain the SSH host key; check address, port and network access'))
    }
    const abort = () => { cancelled = true; client.destroy() }
    const timer = setTimeout(() => { timedOut = true; client.destroy() }, limits.timeoutMs)
    client.on('error', () => { /* Expected when the verifier rejects; never reflect protocol messages. */ })
    client.on('close', finish)
    client.on('ready', () => { client.destroy() }) // Defensive: the verifier always refuses authentication.
    signal.addEventListener('abort', abort, { once: true })
    try {
      client.connect({ ...baseConfig(address, limits), username: '__dsh_hostkey_probe__', authHandler: [],
        hostVerifier: (key: Buffer) => { fingerprint = hostFingerprint(key); return false } })
      if (signal.aborted) abort()
    } catch { client.destroy(); finish() }
  })
}

/** Run one non-interactive SSH command; undefined means authentication test only. */
export async function runManagedSsh(connection: SshConnection, command: string | undefined,
  signal: AbortSignal, limits: ProcessLimits, beforeCommand?: () => Promise<void>): Promise<ProcessResult> {
  signal.throwIfAborted()
  FingerprintSchema.parse(connection.fingerprint)
  const method = connection.privateKey === undefined ? 'password' : 'publickey'
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const client = new Client()
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let saved = 0, truncated = false, timedOut = false, cancelled = false, authenticated = false, finished = false
    let exitCode: number | null = null, exitSignal: string | null = null, error: string | undefined
    let channel: ClientChannel | undefined
    const finish = () => {
      if (finished) return
      finished = true; clearTimeout(timer); signal.removeEventListener('abort', abort)
      const ok = authenticated && exitCode === 0 && !error && !timedOut && !cancelled
      if (exitCode !== null && exitCode !== 0) error ??= `SSH command exited with status ${exitCode}`
      resolve({ ok, exitCode, signal: exitSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
        truncated, timedOut, cancelled, durationMs: Date.now() - started,
        ...(!ok ? { error: cancelled ? 'SSH operation cancelled' : timedOut ? 'SSH connection timed out' : error ?? 'SSH connection closed before the operation completed' } : {}) })
    }
    const destroy = () => { channel?.destroy(); client.destroy() }
    const abort = () => { cancelled = true; destroy() }
    const timer = setTimeout(() => { timedOut = true; destroy() }, limits.timeoutMs)
    const collect = (into: Buffer[], data: Buffer | string) => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const keep = Math.max(0, Math.min(chunk.length, limits.maxOutputBytes - saved))
      if (keep) { into.push(Buffer.from(chunk.subarray(0, keep))); saved += keep }
      if (keep < chunk.length) truncated = true
    }
    client.on('error', (failure: Error & { level?: string }) => {
      error ??= failure.level === 'client-authentication' ? `SSH ${method === 'password' ? 'password' : 'private key'} authentication failed`
        : 'SSH connection failed; check address, port and network access'
      destroy()
    })
    client.on('close', finish)
    client.on('ready', async () => {
      authenticated = true
      if (signal.aborted || timedOut) { destroy(); return }
      if (command === undefined) { exitCode = 0; client.end(); return }
      if (beforeCommand) {
        try { await beforeCommand() }
        catch (failure) { reject(failure); destroy(); return }
        if (finished || signal.aborted || timedOut || error) { destroy(); return }
      }
      client.exec(command, { pty: false }, (failure, stream) => {
        if (failure) { error = 'SSH server refused the command'; client.end(); return }
        channel = stream
        stream.on('data', (chunk: Buffer) => collect(stdout, chunk))
        stream.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk))
        stream.on('error', () => { error = 'SSH command stream failed'; destroy() })
        stream.on('close', (code: number | undefined, kind: string | undefined) => {
          exitCode = typeof code === 'number' ? code : null; exitSignal = kind ?? null; client.end()
        })
        stream.end() // No interactive input; let commands reading stdin observe EOF.
        if (signal.aborted || timedOut) destroy()
      })
    })
    signal.addEventListener('abort', abort, { once: true })
    try {
      client.connect(authenticatedConfig(connection, limits, () => {
        error = 'SSH host key changed or is not trusted; verify the fingerprint in the management page'
      }))
      if (signal.aborted) abort()
    } catch { error = 'Could not start the SSH connection'; destroy(); finish() }
  })
}

/** Open one direct TCP channel to a catalog destination; no port listener, shell or remote command. */
export async function withManagedSshForward<T>(connection: SshConnection, destination: ProbeAddress, signal: AbortSignal,
  limits: ProcessLimits, use: (channel: ClientChannel) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  FingerprintSchema.parse(connection.fingerprint)
  const client = new Client()
  const ready = Promise.withResolvers<ClientChannel>(), closed = Promise.withResolvers<void>()
  let started = false, changedKey = false, channel: ClientChannel | undefined
  const abort = () => { client.destroy() }
  signal.addEventListener('abort', abort, { once: true })
  client.on('error', () => {
    ready.reject(new RemoteManagementError(400, changedKey ? 'remote/untrusted' : 'ssh_connect_failed', changedKey
      ? 'SSH host key changed; verify the fingerprint in the management page.'
      : 'SSH authentication or connection failed for the saved host.'))
    client.destroy()
  })
  client.once('close', () => {
    ready.reject(new RemoteManagementError(400, 'ssh_connect_failed', 'SSH closed before the database channel opened.'))
    closed.resolve()
  })
  client.once('ready', () => {
    client.forwardOut('127.0.0.1', 0, destination.host, destination.port, (error, stream) => {
      if (error) {
        ready.reject(new RemoteManagementError(400, 'ssh_forward_failed',
          'The saved SSH host could not forward TCP to the saved database. Check forwarding permission and the database route from that host.'))
        return
      }
      channel = stream
      stream.on('error', () => { /* The PostgreSQL client handles and sanitizes channel errors. */ })
      ready.resolve(stream)
    })
  })
  try {
    try { client.connect(authenticatedConfig(connection, limits, () => { changedKey = true })); started = true }
    catch { ready.reject(new RemoteManagementError(400, 'ssh_connect_failed', 'Could not start SSH for the saved host.')) }
    if (signal.aborted) abort()
    const stream = await ready.promise.catch(error => { signal.throwIfAborted(); throw error })
    signal.throwIfAborted()
    return await use(stream)
  } finally {
    signal.removeEventListener('abort', abort)
    channel?.destroy()
    client.destroy()
    if (started) await closed.promise
  }
}
