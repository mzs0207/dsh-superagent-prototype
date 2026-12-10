import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { normalizeName } from './inventory.ts'
import type { DatabaseWriteTarget } from './managed.ts'
import { DatabaseSqlSchema, RemoteManagementError, type DatabaseSqlMutation } from './managed-types.ts'

export const DATABASE_SQL_TOOL = 'remote_ops_resource_sql'
const retryableCodes = { ssh_connect_failed: true, ssh_forward_failed: true, database_login_failed: true }
// Existing versions log sanitized text, not HarnessError codes. Only recognize their exact pre-SQL failures.
const legacySshFailures = {
  'Error: SSH authentication or connection failed for the saved host.': true,
  'Error: SSH closed before the database channel opened.': true,
  'Error: Could not start SSH for the saved host.': true,
  'Error: The saved SSH host could not forward TCP to the saved database. Check forwarding permission and the database route from that host.': true,
}
const legacyAuthorizationDenied = 'Error: The original requester must authorize SQL changes on this test database. If the same backfill was already authorized, continue it in the original conversation.'
const legacyUnknownCommit = 'Error: The COMMIT result is unknown. Read back the data before retrying.'

type Outcome = 'retryable' | 'unknown_commit' | 'previewed' | 'committed' | 'unsafe' | 'denied'

function sqlOutcome(isError: boolean, text: string | undefined, code: string | undefined): Outcome {
  if (isError) {
    if (code === 'database_write_not_authorized' || code === 'database_retry_not_safe' || (!code && text === legacyAuthorizationDenied)) return 'denied'
    if (code === 'database_commit_unknown' || (!code && text === legacyUnknownCommit)) return 'unknown_commit'
    if (code ? Object.hasOwn(retryableCodes, code) : !!text && Object.hasOwn(legacySshFailures, text)) return 'retryable'
    return 'unsafe'
  }
  if (!text) return 'unsafe'
  try {
    const result = JSON.parse(text) as { ok?: boolean; committed?: boolean; mode?: string } | null
    if (result?.ok === true && result.mode === 'preview' && result.committed === false) return 'previewed'
    if (result?.ok === true && result.mode === 'write' && result.committed === true) return 'committed'
  } catch { /* An undecodable result cannot prove a retry is safe. */ }
  return 'unsafe'
}

interface MutationRecord {
  outcome: Exclude<Outcome, 'denied'>
  request: DatabaseSqlMutation
  seq: SessionSeq
}

function* mutationsSince(session: Session, grantSeq: number): Generator<MutationRecord> {
  for (let offset = session.seq - 1; offset > grantSeq; offset--) {
    const seq = SessionSeq(offset)
    if (!session.isOwnSeq(seq)) break
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result' || event.surfaceOp !== 'append') continue
    const link = event.sourceEventSeqs?.[0]
    if (link === undefined || !session.isOwnSeq(link) || link <= grantSeq || link >= seq) continue
    const call = session.eventAt(link)
    const { message, error } = event.data
    if (call?.type !== 'tool/call' || call.data.name !== DATABASE_SQL_TOOL || call.data.callId !== message.toolCallId) continue
    let args: unknown
    try { args = JSON.parse(call.data.arguments) as unknown } catch { continue }
    const parsed = DatabaseSqlSchema.safeParse(args)
    if (!parsed.success || parsed.data.mode === 'read') continue
    const block = message.content[0]
    const outcome = parsed.data.mode === 'write' && error?.code === 'ABORTED' ? 'unknown_commit'
      : sqlOutcome(message.isError === true, block?.type === 'text' ? block.text : undefined, error?.code)
    if (outcome !== 'denied') yield { outcome, request: parsed.data, seq }
  }
}

function sameDatabase(previous: DatabaseSqlMutation, { environment, database, request }: DatabaseWriteTarget): boolean {
  const selector = normalizeName(previous.environment)
  // Older calls did not record the database name; block possible duplicate/unknown writes conservatively.
  return previous.resource === request.resource
    && (previous.database === undefined || previous.database === (request.database ?? database.database))
    && [environment.id, environment.name, ...environment.aliases].some(value => normalizeName(value) === selector)
}

/** Check recorded mutations after the user grant for both direct authorization and later retries. */
export function requireSafeDatabaseContinuation(session: Session, target: DatabaseWriteTarget, grantSeq: number, userSeq: number,
  requiresRetryEvidence: boolean, currentIsRetry: boolean, bindPrevious = false): void {
  const { request } = target
  let previous: MutationRecord | undefined
  for (const attempt of mutationsSince(session, grantSeq)) {
    previous ??= attempt
    if (!sameDatabase(attempt.request, target)) continue
    if (attempt.outcome === 'unknown_commit') {
      throw new RemoteManagementError(409, 'database_commit_unknown', 'The previous COMMIT result is unknown. Read back the data before retrying the SQL.')
    }
    if (attempt.outcome === 'committed'
      && attempt.request.sql.replace(/\s*;$/u, '') === request.sql.replace(/\s*;$/u, '')) {
      throw new RemoteManagementError(409, 'database_retry_not_safe', 'That SQL already committed. Read back the data; do not execute it again.')
    }
  }
  if (!requiresRetryEvidence && (!bindPrevious || !previous)) return
  if (previous && sameDatabase(previous.request, target) && previous.request.host === request.host
    && (previous.request.database !== undefined || target.database.additionalDatabases === undefined)
    && previous.request.sql === request.sql && previous.request.verifySql === request.verifySql && previous.request.expectedRows === request.expectedRows) {
    if (bindPrevious && previous.request.mode === request.mode) return
    if (previous.outcome === 'retryable' && previous.request.mode === request.mode) return
    if (previous.outcome === 'previewed' && previous.request.mode === 'preview' && request.mode === 'write'
      && (!currentIsRetry || previous.seq > userSeq)) return
  }
  throw new RemoteManagementError(409, 'database_retry_not_safe',
    'Retry the same authorized SQL with the same saved host, database, mode, verification and row count. A preview must succeed before committing its retry.')
}
