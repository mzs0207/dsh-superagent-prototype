import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { DatabaseWriteTarget } from './managed.ts'
import { DatabaseSqlSchema, RemoteManagementError, type DatabaseSqlMutation } from './managed-types.ts'

export const DATABASE_SQL_TOOL = 'remote_ops_resource_sql'
const legacyUnknownCommit = 'Error: The COMMIT result is unknown. Read back the data before retrying.'

function committedWrite(text: string | undefined): boolean {
  if (!text) return false
  try {
    const result = JSON.parse(text) as { ok?: boolean; committed?: boolean; mode?: string } | null
    return result?.ok === true && result.mode === 'write' && result.committed === true
  } catch { return false }
}

function sameDatabase(previous: DatabaseSqlMutation, { database, request }: DatabaseWriteTarget): boolean {
  // Resource IDs are unique across environments; names and aliases can change after a write.
  // Older calls without a database name conservatively match any database on that resource.
  return previous.resource === database.id
    && (previous.database === undefined || previous.database === (request.database ?? database.database))
}

/** Refuse duplicate and indeterminate commits independently of any user authorization. */
export function requireSafeDatabaseContinuation(session: Session, target: DatabaseWriteTarget): void {
  const sql = target.request.sql.replace(/\s*;$/u, '')
  for (let offset = session.seq - 1; offset >= 0; offset--) {
    const seq = SessionSeq(offset)
    if (!session.isOwnSeq(seq)) break
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result' || event.surfaceOp !== 'append') continue
    const link = event.sourceEventSeqs?.[0]
    if (link === undefined || !session.isOwnSeq(link) || link >= seq) continue
    const call = session.eventAt(link)
    const { message, error } = event.data
    if (call?.type !== 'tool/call' || call.data.name !== DATABASE_SQL_TOOL || call.data.callId !== message.toolCallId) continue
    const block = message.content[0]
    const text = block?.type === 'text' ? block.text : undefined
    const code = error?.code
    const unknownCommit = code === 'ABORTED' || (message.isError === true
      && (code === 'database_commit_unknown' || (!code && text === legacyUnknownCommit)))
    if (!unknownCommit && (message.isError === true || !committedWrite(text))) continue
    let args: unknown
    try { args = JSON.parse(call.data.arguments) as unknown } catch { continue }
    const previous = DatabaseSqlSchema.safeParse(args)
    if (!previous.success || previous.data.mode !== 'write' || !sameDatabase(previous.data, target)) continue
    if (unknownCommit) {
      throw new RemoteManagementError(409, 'database_commit_unknown', 'The previous COMMIT result is unknown. Read back the data before retrying the SQL.')
    }
    if (previous.data.sql.replace(/\s*;$/u, '') === sql) {
      throw new RemoteManagementError(409, 'database_retry_not_safe', 'That SQL already committed. Read back the data; do not execute it again.')
    }
  }
}
