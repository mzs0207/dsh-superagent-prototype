import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { DatabaseWriteTarget } from './managed.ts'
import { DatabaseSqlSchema, ProductionSshSchema, RemoteManagementError, type DatabaseSqlMutation } from './managed-types.ts'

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

/** Trust only this session's native results linked to their original call, not quoted history. */
function* history(session: Session, tool: string) {
  for (let offset = session.seq - 1; offset >= 0; offset--) {
    const seq = SessionSeq(offset)
    if (!session.isOwnSeq(seq)) break
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result' || event.surfaceOp !== 'append') continue
    const link = event.sourceEventSeqs?.[0]
    if (link === undefined || !session.isOwnSeq(link) || link >= seq) continue
    const call = session.eventAt(link)
    const { message, error } = event.data
    if (call?.type !== 'tool/call' || call.data.name !== tool || call.data.callId !== message.toolCallId) continue
    const block = message.content[0]
    yield { raw: call.data.arguments, code: error?.code, failed: message.isError === true,
      text: block?.type === 'text' ? block.text : undefined }
  }
}

export function requireSafeSshContinuation(session: Session, target: { host: string; command: string }) {
  for (const { raw, code } of history(session, 'remote_ops_resource_ssh_write')) {
    const exited = code === 'ssh_command_exited' || code === 'ssh_command_exit_zero' || code === 'ssh_command_exit_nonzero'
    if (!exited && code !== 'ssh_command_unknown' && code !== 'ABORTED' && code !== 'TOOL_OUTCOME_UNKNOWN') continue
    let args: unknown
    try { args = JSON.parse(raw) } catch { continue }
    const previous = ProductionSshSchema.safeParse(args)
    if (previous.success && previous.data.mode === 'execute' && previous.data.host === target.host && previous.data.command === target.command) {
      if (exited) throw new RemoteManagementError(409, 'ssh_retry_not_safe',
        'The previous SSH command exited before its output was interrupted. Do not repeat it; verify remote state independently.')
      throw new RemoteManagementError(409, 'ssh_command_unknown', 'Previous SSH outcome unknown. Do not repeat the command; check remote state independently.')
    }
  }
}

/** Refuse duplicate and indeterminate commits independently of any user authorization. */
export function requireSafeDatabaseContinuation(session: Session, target: DatabaseWriteTarget): void {
  const sql = target.request.sql.replace(/\s*;$/u, '')
  for (const { raw, code, failed, text } of history(session, DATABASE_SQL_TOOL)) {
    const unknownCommit = code === 'ABORTED' || code === 'TOOL_OUTCOME_UNKNOWN' ||
      (failed && (code === 'database_commit_unknown' || (!code && text === legacyUnknownCommit)))
    if (!unknownCommit && code !== 'database_commit_confirmed' && (failed || !committedWrite(text))) continue
    let args: unknown
    try { args = JSON.parse(raw) } catch { continue }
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
