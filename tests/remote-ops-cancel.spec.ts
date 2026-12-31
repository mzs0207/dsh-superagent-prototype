import { EventEmitter } from 'node:events'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import { Client, type ClientChannel } from 'ssh2'
import pg from 'pg'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { executeTunneledSql } from '../src/remote-ops/database-sql.ts'
import { RemoteCall } from '../src/remote-ops/remote-call.ts'
import { operationReceipt, remoteOperation } from '../src/supervisor/operations.ts'
import { probeHostKey, runManagedSsh, withManagedSshForward } from '../src/remote-ops/managed-ssh.ts'
import { PostgresResourceSchema } from '../src/remote-ops/managed-types.ts'

const login = { host: 'fixture.invalid', port: 22, username: 'fixture-account', password: 'fixture-password',
  fingerprint: `SHA256:${'A'.repeat(43)}` }
const db = PostgresResourceSchema.parse({ name: 'fixture-db', type: 'postgresql', database: 'db', username: 'fixture-account', host: 'fixture.invalid' })
const limits = { timeoutMs: 100, maxOutputBytes: 128 }
const write = { environment: 'private-env', resource: 'private-resource', host: 'private-host', mode: 'write' as const,
  sql: 'UPDATE sensitive_table SET count=count+1', expectedRows: 1 }

// A transport that never emits close, including after the caller destroys it.
function stalled() {
  const socket = new net.Socket()
  vi.spyOn(net, 'createConnection').mockReturnValue(socket)
  let ssh!: Client
  vi.spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client) { ssh = this; return this })
  const exec = vi.spyOn(Client.prototype, 'exec').mockReturnThis()
  const forward = vi.spyOn(Client.prototype, 'forwardOut').mockReturnThis()
  // ssh2 channels use emitClose:false. Ending stdin is not a remote close acknowledgement.
  const channel = Object.assign(new PassThrough({ emitClose: false }), { stderr: new PassThrough() })
  const ready = () => { ssh.emit('ready') }
  return { ready, socket, exec, forward, channel }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

it.each(['cancel', 'timeout'])('settles SSH without a close event during a stalled handshake: %s', async reason => {
  const f = stalled(), ctl = new AbortController()
  const work = runManagedSsh(login, 'private-command', ctl.signal, limits)
  if (reason === 'cancel') ctl.abort()
  await vi.advanceTimersByTimeAsync(reason === 'cancel' ? 0 : limits.timeoutMs)
  expect(await work).toMatchObject({ ok: false, cancelled: reason === 'cancel', timedOut: reason === 'timeout', commandState: 'not_sent' })
  f.ready()
  expect(f.exec).not.toHaveBeenCalled()
  expect(f.socket.destroyed).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not dispatch after cancellation while checking the original approval', async () => {
  const f = stalled(), ctl = new AbortController(), gate = Promise.withResolvers<void>()
  const work = runManagedSsh(login, 'private-command', ctl.signal, limits, () => gate.promise)
  f.ready(); await vi.advanceTimersByTimeAsync(0); ctl.abort()
  expect(await work).toMatchObject({ cancelled: true, commandState: 'not_sent' })
  gate.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(f.exec).not.toHaveBeenCalled()
})

it.each(['cancel', 'timeout'])('preserves uncertainty after dispatch and discards a late SSH stream: %s', async reason => {
  const f = stalled(), ctl = new AbortController()
  const work = runManagedSsh(login, 'private-command', ctl.signal, limits)
  f.ready(); await vi.advanceTimersByTimeAsync(0)
  expect(f.exec).toHaveBeenCalledOnce()
  if (reason === 'cancel') ctl.abort()
  await vi.advanceTimersByTimeAsync(reason === 'cancel' ? 0 : limits.timeoutMs)
  const result = await work
  expect(result).toMatchObject({ ok: false, commandState: 'unknown', exitCode: null })
  const callback = f.exec.mock.calls[0]!.at(-1) as Function
  callback(undefined, f.channel)
  expect(f.channel.destroyed).toBe(true)
  expect(result.stdout).toBe('')
})

it('logs only phase, cancellation clock and exit status, never target, output, or abort reason', async () => {
  const f = stalled(), ctl = new AbortController(), records: string[] = []
  const call = new RemoteCall(ctl.signal, 100, 'ssh', line => records.push(line))
  const work = runManagedSsh(login, 'private-command', ctl.signal, limits, undefined, call)
  f.ready(); await vi.advanceTimersByTimeAsync(10)
  const callback = f.exec.mock.calls[0]!.at(-1) as Function
  callback(undefined, f.channel)
  f.channel.emit('data', 'private-output')
  ctl.abort(new Error('private-caller'))
  expect(await work).toMatchObject({ commandState: 'unknown', cancelled: true })
  expect(records).toHaveLength(1)
  expect(records[0]).toMatch(/phase=command .*elapsedMs=10 exit=unknown cancelledAt=/)
  expect(records[0]).not.toMatch(/private|fixture|password|sensitive/)
})

it('classifies interrupted writes without turning a confirmed commit into an unknown operation', () => {
  const sql = remoteOperation('remote_ops_resource_sql', write)!
  const ssh = remoteOperation('remote_ops_resource_ssh_write', { mode: 'execute', host: 'private', command: 'private' })!
  expect(operationReceipt(sql, '', true, 'database_commit_confirmed')).toMatchObject({ state: 'ok', confirmed: true })
  expect(operationReceipt(sql, '', true, 'database_commit_unknown').state).toBe('unknown')
  expect(operationReceipt(ssh, '', true, 'ssh_command_unknown').state).toBe('unknown')
  expect(operationReceipt(ssh, '', true, 'ssh_command_exited').state).toBe('unconfirmed')
  expect(operationReceipt(ssh, '', true, 'ssh_command_exit_zero')).toEqual({ state: 'ok' })
  expect(operationReceipt(ssh, '', true, 'ssh_command_exit_nonzero')).toEqual({ state: 'failed', cause: 'rejected' })
  expect(operationReceipt(ssh, '', true, 'ssh_retry_not_safe')).toEqual({ state: 'blocked' })
  expect(operationReceipt(ssh, '{\"ok\":false,\"commandState\":\"not_sent\"}', false).state).toBe('failed')
})

it.each([[0, 'timeout'], [0, 'cancel'], [7, 'cancel']] as const)('keeps exit %i while draining output on %s', async (code, reason) => {
  const f = stalled(), ctl = new AbortController()
  const work = runManagedSsh(login, 'private-command', ctl.signal, limits)
  f.ready(); await vi.advanceTimersByTimeAsync(0)
  const callback = f.exec.mock.calls[0]!.at(-1) as Function
  callback(undefined, f.channel)
  f.channel.emit('exit', code)
  if (reason === 'cancel') ctl.abort()
  else await vi.advanceTimersByTimeAsync(100)
  expect(await work).toMatchObject({ ok: false, commandState: 'exited', exitCode: code,
    timedOut: reason === 'timeout', cancelled: reason === 'cancel' })
})

it('settles a cancelled host-key probe without waiting for socket close', async () => {
  const f = stalled(), ctl = new AbortController()
  const probe = probeHostKey(login, ctl.signal, limits)
  ctl.abort()
  await expect(probe).rejects.toMatchObject({ code: 'remote/cancelled' })
  expect(f.socket.destroyed).toBe(true)
})

it('disposes a late forward callback without starting PostgreSQL after the deadline', async () => {
  const f = stalled(), use = vi.fn(async () => 'unexpected')
  const work = withManagedSshForward(login, db, new AbortController().signal, limits, use)
  const rejection = expect(work).rejects.toMatchObject({ code: 'remote/timeout' })
  f.ready(); await vi.advanceTimersByTimeAsync(100); await rejection
  const callback = f.forward.mock.calls[0]!.at(-1) as Function
  callback(undefined, f.channel)
  expect(f.channel.destroyed).toBe(true)
  expect(use).not.toHaveBeenCalled()
  expect(f.socket.destroyed).toBe(true)
})

it('does not wait on a lost SSH close event after a successful tunnel operation', async () => {
  const f = stalled(), work = withManagedSshForward(login, db, new AbortController().signal, limits, async () => 'receipt')
  f.ready(); await vi.advanceTimersByTimeAsync(0)
  const callback = f.forward.mock.calls[0]!.at(-1) as Function
  callback(undefined, f.channel)
  await expect(work).resolves.toBe('receipt')
  expect(f.socket.destroyed).toBe(true)
  expect(f.channel.destroyed).toBe(true)
})

it('bounds the use of an open tunnel even when its consumer never settles', async () => {
  const f = stalled()
  const work = withManagedSshForward(login, db, new AbortController().signal, limits, () => Promise.withResolvers<void>().promise)
  const rejection = expect(work).rejects.toMatchObject({ code: 'remote/timeout' })
  f.ready(); await vi.advanceTimersByTimeAsync(0)
  const callback = f.forward.mock.calls[0]!.at(-1) as Function
  callback(undefined, f.channel)
  await vi.advanceTimersByTimeAsync(100); await rejection
  expect(f.socket.destroyed).toBe(true)
  expect(f.channel.destroyed).toBe(true)
})

function stalledPg(stage: string) {
  const gate = Promise.withResolvers<void>()
  const statements: string[] = []
  const channel = new PassThrough() as unknown as ClientChannel
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation((() => stage === 'connect' ? gate.promise : Promise.resolve()) as never)
  const end = vi.spyOn(pg.Client.prototype, 'end').mockImplementation((() => Promise.withResolvers<void>().promise) as never)
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(((input: string | (EventEmitter & { text: string })) => {
    const text = typeof input === 'string' ? input : input.text
    statements.push(text)
    if (typeof input === 'string') return text === stage ? gate.promise : Promise.resolve()
    const finish = () => input.emit('end', { fields: [], rowCount: 1 })
    if (stage === 'statement') void gate.promise.then(finish)
    else finish()
  }) as never)
  const before = vi.fn(async () => { if (stage === 'authorize') await gate.promise })
  return { gate, statements, channel, end, before }
}

it.each(['connect', 'BEGIN', 'statement', 'authorize', 'COMMIT'])('settles during %s even if PostgreSQL never ends', async stage => {
  const f = stalledPg(stage), ctl = new AbortController()
  const work = executeTunneledSql(f.channel, db, login.password, write, ctl.signal, f.before)
  await vi.advanceTimersByTimeAsync(0)
  ctl.abort()
  await expect(work).rejects.toMatchObject({ code: stage === 'COMMIT' ? 'database_commit_unknown' : 'remote/cancelled' })
  expect(f.end).toHaveBeenCalledOnce()
  expect(f.channel.destroyed).toBe(true)
  const sent = [...f.statements]
  f.gate.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(f.statements).toEqual(sent)
  expect(f.statements.filter(s => s === 'COMMIT')).toHaveLength(stage === 'COMMIT' ? 1 : 0)
  if (stage === 'BEGIN') expect(f.statements).toEqual(['BEGIN'])
})

it('bounds a lost COMMIT reply with the same tunnel deadline and reports unknown exactly once', async () => {
  const f = stalled(), pgRun = stalledPg('COMMIT'), records: string[] = []
  const ctl = new AbortController(), call = new RemoteCall(ctl.signal, 100, 'sql', line => records.push(line))
  const work = withManagedSshForward(login, db, ctl.signal, limits,
    (channel, op) => executeTunneledSql(channel, db, login.password, write, op.signal, pgRun.before, op), call)
  const rejection = expect(work).rejects.toMatchObject({ code: 'database_commit_unknown' })
  f.ready(); await vi.advanceTimersByTimeAsync(90)
  const callback = f.forward.mock.calls[0]!.at(-1) as Function
  callback(undefined, pgRun.channel)
  await vi.advanceTimersByTimeAsync(10); await rejection
  expect(pgRun.statements).toEqual(['BEGIN', write.sql, 'COMMIT'])
  expect(records).toHaveLength(1)
  expect(records[0]).toMatch(/phase=commit .*elapsedMs=100 exit=unknown timeoutAt=/)
  expect(records[0]).not.toMatch(/fixture|sensitive|private|UPDATE/)
})

it('does not lose a known COMMIT when cancellation arrives during cleanup', async () => {
  const f = stalled(), pgRun = stalledPg('end'), ctl = new AbortController()
  pgRun.end.mockImplementationOnce((() => { ctl.abort(); return Promise.resolve() }) as never)
  const work = withManagedSshForward(login, db, ctl.signal, limits,
    (channel, op) => executeTunneledSql(channel, db, login.password, write, op.signal, pgRun.before, op))
  const rejected = expect(work).rejects.toMatchObject({ code: 'database_commit_confirmed' })
  f.ready(); await vi.advanceTimersByTimeAsync(0)
  const callback = f.forward.mock.calls[0]!.at(-1) as Function
  callback(undefined, pgRun.channel)
  await rejected
  expect(pgRun.statements).toEqual(['BEGIN', write.sql, 'COMMIT'])
})

it('preserves acknowledged COMMIT even if client.end never resolves', async () => {
  const f = stalledPg('end')
  await expect(executeTunneledSql(f.channel, db, login.password, write, new AbortController().signal, f.before))
    .resolves.toMatchObject({ ok: true, committed: true, rowCount: 1 })
  expect(f.statements).toEqual(['BEGIN', write.sql, 'COMMIT'])
  expect(f.end).toHaveBeenCalledOnce()
  expect(f.channel.destroyed).toBe(true)
})
