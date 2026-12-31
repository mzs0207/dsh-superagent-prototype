import pg from 'pg'
import type { ClientChannel } from 'ssh2'
import { RemoteManagementError, type DatabaseSqlRequest, type PostgresResource } from './managed-types.ts'
import { RemoteCall, interruption, unknownCommit } from './remote-call.ts'

const MAX_RESULT_ROWS = 100, MAX_RESULT_BYTES = 32_000

export function assertDatabaseStatement(request: DatabaseSqlRequest): void {
  const allowed = request.mode === 'read' ? /^(SELECT|WITH)\b/i : /^(INSERT|UPDATE|DELETE)\b/i
  if (!allowed.test(request.sql) || Buffer.byteLength(request.sql) > 65_536) {
    throw new RemoteManagementError(400, 'database_statement_not_allowed',
      'Use one SQL statement (up to 64 KiB): SELECT or WITH for reads, or INSERT, UPDATE or DELETE for preview/write. Do not include psql commands or transaction boundaries.')
  }
  if (request.mode !== 'read' && request.verifySql && (!/^SELECT\b/i.test(request.verifySql) || Buffer.byteLength(request.verifySql) > 65_536)) {
    throw new RemoteManagementError(400, 'database_statement_not_allowed', 'A post-update check must be one SELECT returning a boolean.')
  }
}

/** The extended protocol rejects multiple statements before PostgreSQL can execute any of them. */
async function runStatement(client: pg.Client, sql: string, password: string) {
  const options = { text: sql, queryMode: 'extended', rowMode: 'array', types: { getTypeParser: () => String } }
  const query = new pg.Query<(string | null)[]>(options)
  const rows: (string | null)[][] = []
  let bytes = 0, truncated = false
  const redact = (value: string) => value.replaceAll(password, '[redacted]')
  const { promise, resolve, reject } = Promise.withResolvers<{
    rowCount: number | null; firstFieldType: number | undefined; columns: string[]; rows: (string | null)[][]; truncated: boolean
  }>()
  query.on('row', row => {
    // Listening for rows stops pg accumulating the complete result in memory.
    if (truncated || rows.length >= MAX_RESULT_ROWS) { truncated = true; return }
    const values = row.map(value => value === null ? null : redact(value))
    bytes += Buffer.byteLength(JSON.stringify(values))
    if (bytes > MAX_RESULT_BYTES) { truncated = true; return }
    rows.push(values)
  })
  query.once('error', reject)
  query.once('end', (result: pg.ResultBuilder<(string | null)[]>) => {
    const columns = result.fields.map(field => redact(field.name))
    const meta = { rowCount: result.rowCount, firstFieldType: result.fields[0]?.dataTypeID }
    if (Buffer.byteLength(JSON.stringify(columns)) + bytes > MAX_RESULT_BYTES) {
      resolve({ ...meta, columns: [], rows: [], truncated: true })
    } else resolve({ ...meta, columns, rows, truncated })
  })
  client.query(query)
  return promise
}

/** Connect pg directly to an already established SSH channel without opening a local TCP listener. */
export async function executeTunneledSql(channel: ClientChannel, resource: PostgresResource, password: string,
  request: DatabaseSqlRequest, signal: AbortSignal, beforeCommit: () => Promise<void>, operation?: RemoteCall) {
  signal.throwIfAborted()
  const call = operation ?? new RemoteCall(signal, 30_000, 'sql')
  const stream = Object.assign(channel, {
    setNoDelay() {},
    connect() { queueMicrotask(() => { if (!channel.destroyed && !call.signal.aborted) channel.emit('connect') }) },
  })
  const client = new pg.Client({ host: resource.host, port: resource.port, database: resource.database, user: resource.username, password,
    stream: () => stream, connectionTimeoutMillis: 12_000, statement_timeout: 8_000, lock_timeout: 2_000,
    ssl: resource.tls ? { rejectUnauthorized: true, ...(resource.ca ? { ca: resource.ca } : {}) } : false })
  client.on('error', () => { /* The awaiting operation reports a sanitized error; idle connection failures close the tunnel. */ })
  let connected = false, completed = false
  let wireBytes = 0, tooLarge = false
  const onData = (chunk: Buffer) => {
    wireBytes += chunk.length
    if (!tooLarge && wireBytes > 4 * 1024 * 1024) { tooLarge = true; channel.destroy() }
  }
  channel.on('data', onData)
  try {
    await call.wait('db-connect', () => client.connect())
    connected = true
    await call.wait('begin', () => client.query(request.mode === 'read' ? 'BEGIN READ ONLY' : 'BEGIN'))
    const { firstFieldType: _, ...result } = await call.wait('statement', () => runStatement(client, request.sql, password))
    if (request.mode !== 'read' && result.rowCount !== request.expectedRows) {
      await call.wait('rollback', () => client.query('ROLLBACK'))
      throw new RemoteManagementError(409, 'database_row_count_mismatch',
        `Expected ${request.expectedRows} affected rows, got ${result.rowCount ?? 'unknown'}; rolled back.`)
    }
    if (request.mode !== 'read' && request.verifySql) {
      const verification = await call.wait('verify', () => runStatement(client, request.verifySql!, password))
      if (verification.truncated || verification.rowCount !== 1 || verification.columns.length !== 1
        || verification.firstFieldType !== pg.types.builtins.BOOL || verification.rows[0]?.[0] !== 't') {
        await call.wait('rollback', () => client.query('ROLLBACK'))
        throw new RemoteManagementError(409, 'database_postcondition_failed', 'The post-update SELECT did not return one true boolean; rolled back.')
      }
    }
    if (request.mode === 'write') {
      await call.wait('authorize', beforeCommit)
      await call.wait('commit', () => client.query('COMMIT'))
      call.phase = 'committed'
    } else await call.wait('rollback', () => client.query('ROLLBACK'))
    completed = true
    return { ok: true, database: resource.database, mode: request.mode, committed: request.mode === 'write', ...result }
  } catch (error) {
    if (call.phase === 'commit') throw unknownCommit()
    if (error instanceof RemoteManagementError) throw error
    if (tooLarge) throw new RemoteManagementError(400, 'database_result_too_large', 'PostgreSQL result exceeded 4 MiB; narrow the query. No commit was sent.')
    if (call.signal.aborted) throw interruption(call.signal)
    const code = (error as { code?: unknown } | null)?.code
    const state = typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code) ? ` (SQLSTATE ${code})` : ''
    throw new RemoteManagementError(400, connected ? 'database_statement_failed' : 'database_login_failed', connected
      ? `PostgreSQL rejected the operation${state}; no commit was sent.`
      : `PostgreSQL sign-in through the configured SSH host failed${state}. Check the database route, TLS and account.`)
  } finally {
    channel.off('data', onData)
    // pg.end() waits for the channel's close event. A half-open peer must not hold a
    // cancellation, rollback or acknowledged COMMIT hostage.
    void client.end().catch(() => undefined)
    channel.destroy()
    if (!operation) call.finish(call.phase === 'commit' ? 'unknown' : completed ? 'ok' : 'failed')
  }
}
