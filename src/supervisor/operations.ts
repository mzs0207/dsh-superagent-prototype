/** Interpret bounded tool receipts locally. Neither target fingerprints nor payloads are model evidence. */
import { key } from '../core/ids.ts'
import { simpleRead } from './commands.ts'

export interface Operation {
  kind: 'database' | 'website' | 'inspection' | 'push' | 'remote' | 'ssh' | 'health' | 'backup'
  target: string
  write: boolean
  database?: string
  verify?: boolean
  expected?: number
  health?: 'docker' | 'endpoint' | 'systemd'
}
export interface Receipt {
  state: 'ok' | 'failed' | 'unknown' | 'blocked' | 'unconfirmed'
  cause?: 'statement' | 'row-count' | 'postcondition' | 'transport' | 'rejected' | 'partial' | 'unhealthy'
  health?: boolean
  confirmed?: boolean
  progressKey?: string
}

const HEALTH = /\/(?:healthz?|readyz?|readiness|livez?|liveness)(?:[/?#]|$)/i
const string = (v: unknown) => typeof v === 'string' ? v : ''

export function remoteOperation(name: string, args: Record<string, unknown>): Operation | undefined {
  const resource = string(args.resource), environment = string(args.environment)
  if (name === 'remote_ops_resource_ssh_write' && args.mode === 'execute') {
    return { kind: 'ssh', write: true, target: key(name, string(args.host), string(args.command)) }
  }
  if (name === 'remote_ops_resource_exec' || name === 'remote_ops_resource_query') {
    const command = string(args.command)
    return { kind: 'ssh', write: name === 'remote_ops_resource_exec' && !simpleRead(command), target: key(name, string(args.host), command) }
  }
  if (name === 'remote_ops_resource_sql') {
    if (args.mode !== 'read' && args.mode !== 'write' && args.mode !== 'preview') return
    const database = key(resource || environment, string(args.database))
    return { kind: 'database', database, write: args.mode === 'write', verify: !!args.verifySql,
      expected: typeof args.expectedRows === 'number' ? args.expectedRows : undefined,
      target: key(database, args.mode, string(args.sql).trim().replace(/;$/, '')) }
  }
  if (name === 'remote_ops_resource_write' || name === 'remote_ops_resource_read') {
    const path = string(args.path), write = name === 'remote_ops_resource_write'
    if (write && args.mode === 'plan') return
    return { kind: 'website', write, target: key(name, resource || environment, string(args.method), path, string(args.body)),
      health: !write && HEALTH.test(path.split('?')[0]!) ? 'endpoint' : undefined }
  }
  if (name === 'remote_ops_inspect' || name === 'remote_ops_resource_check') {
    return { kind: 'inspection', write: false,
      target: key(name, environment, resource, string(args.server), string(args.action), string(args.container), string(args.path), string(args.database)),
      health: args.action === 'status' || args.action === 'containers' ? 'docker' : undefined }
  }
}

export function shellOperation(command: string, cwd: string, delivery?: 'push' | 'remote-write'): Operation | undefined {
  if (delivery) return { kind: delivery === 'push' ? 'push' : 'remote', target: key(cwd, command), write: true }
  const health = /^systemctl\s+is-active\s+[\w.@:-]+$/.test(command) ? 'systemd'
    : /^curl\s+(?:-[fsSL]+\s+)*["']?https?:\/\/[^\s;|&`$<>]+["']?$/.test(command) && HEALTH.test(command.split('?')[0]!.replace(/["']$/, ''))
      ? 'endpoint' : undefined
  if (health) return { kind: 'health', health, write: false, target: key(cwd, command) }
  if (/\b(?:pg_dump|mysqldump)\b/.test(command) && /\b(?:sha(?:1|256|512)?sum|md5sum|hashlib|hexdigest|md5|sha256|openssl)\b/i.test(command)) {
    const direct = /(?:^|[;&|\n])\s*(?:docker\s+exec\s+[^;\n]+?\s+)?(?:[\w./-]+\/)?(?:pg_dump|mysqldump)\s/
    // A wrapper can own the SSH connection. Recognize the dump, not mere mentions in comments or logs.
    const wrapped = /^\s*(?!(?:echo|printf|cat|grep|rg)\b)[\w./-]+\s+(?:\S+\s+){0,3}["']?docker\s+exec\s+[^;\n]+?\s+(?:pg_dump|mysqldump)\s+-[^;\n]+>\s*\S+/m
    if (direct.test(command) || wrapped.test(command)) return { kind: 'backup', target: key(cwd, 'backup'), write: false }
  }
}

function parse(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function endpoint(data: unknown) {
  const body = record(data)
  const status = body?.status ?? body?.healthy ?? data
  if (status === false || /^(?:down|unhealthy|failed|error|not_ready)$/i.test(string(status))) return false
  if (body?.ok === false || body?.healthy === false) return false
  if (status === true || /^(?:up|healthy|ok|ready)$/i.test(string(status))) return true
}
function dockerHealth(results: unknown[]) {
  let known = false
  for (const item of results) {
    const host = record(item)
    if (!host?.ok || host.truncated || host.timedOut || host.cancelled) return
    for (const line of string(host.stdout).split('\n')) {
      const status = line.startsWith('{') ? string(record(parse(line))?.Status) : line
      if (/\(unhealthy\)/i.test(status)) return false
      if (/\(healthy\)/i.test(status)) known = true
    }
  }
  if (known) return true
}

const BLOCKED = /^(?:APPROVAL_|AUTO_REVIEW_|ABORTED_BEFORE_DISPATCH|FS_PERMISSION_|FS_SANDBOX_|database_(?:write_not_authorized|retry_not_safe|statement_not_allowed)|resource_not_allowed|website_(?:write_not_authorized|target_not_allowed)|path_not_allowed|login_required|login_expired)/

export function operationReceipt(op: Operation, text: string, error: boolean, code?: string): Receipt {
  if (code && (BLOCKED.test(code) || code === 'ssh_retry_not_safe')) return { state: 'blocked' }
  if (op.write && op.kind === 'database' && code === 'database_commit_confirmed') return { state: 'ok', confirmed: true }
  if (op.write && op.kind === 'ssh') {
    // Exit status is process evidence, not independent confirmation of a business change.
    if (code === 'ssh_command_exit_zero') return { state: 'ok' }
    if (code === 'ssh_command_exit_nonzero') return { state: 'failed', cause: 'rejected' }
    if (code === 'ssh_command_exited') return { state: 'unconfirmed' }
  }
  if (op.write && (code === 'ssh_command_unknown' || code === 'TOOL_OUTCOME_UNKNOWN')) return { state: 'unknown', cause: 'transport' }
  if (op.kind === 'backup') {
    const digest = /\b(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})\b/i.exec(text)
    return digest && !error && !/^(?:error:|fatal:|pg_dump: error|Traceback )|\[exit code: [1-9]|\[timed out/im.test(text)
      ? { state: 'ok', progressKey: key(op.target, digest[0]) } : { state: 'unconfirmed' }
  }
  if (op.write && (code === 'ABORTED' || code === 'database_commit_unknown' || code === 'TIMEOUT' || code === 'TRANSPORT' ||
    /\bCOMMIT result is unknown\b|\[(?:timed out after|stopped:|killed by signal:)/i.test(text))) {
    return { state: 'unknown', cause: 'transport' }
  }
  if (op.kind === 'remote' || op.kind === 'push') {
    if (/\b(?:permission denied|not authorized|access denied)\b/i.test(text)) return { state: 'blocked' }
    if (error || /\[exit code: [1-9]|^fatal:|^error:|\[rejected\]|^Traceback \(most recent call last\)|^ssh: .*failed/im.test(text)) {
      return { state: op.kind === 'push' && /rejected|failed to push/i.test(text) ? 'failed' : 'unknown', cause: 'transport' }
    }
    // A transport exit code alone is not a business write receipt.
    return { state: text.trim() ? 'ok' : 'unconfirmed' }
  }
  if (op.kind === 'health') {
    const value = text.trim()
    const health = op.health === 'systemd' ? value === 'active' ? true : /^(inactive|failed)\b/.test(value) ? false : undefined
      : endpoint(parse(value) ?? value)
    if (health === false) return { state: 'failed', cause: 'unhealthy', health }
    return error ? { state: 'failed', cause: 'transport' } : { state: health ? 'ok' : 'unconfirmed', health }
  }
  if (error) {
    if (code === 'database_postcondition_failed') return { state: 'failed', cause: 'postcondition' }
    if (code === 'database_row_count_mismatch') return { state: 'failed', cause: 'row-count' }
    if (code === 'database_statement_failed') return { state: 'failed', cause: 'statement' }
    const precondition = /^(?:resource_|database_(?:login_failed|result_too_large|not_configured|required)|remote\/|invalid_body)/.test(code ?? '')
    return { state: op.write && !precondition ? 'unknown' : 'failed', cause: 'transport' }
  }
  const body = record(parse(text))
  if (body?.ok === false) {
    if (op.kind === 'ssh' && body.commandState === 'not_sent') return { state: 'failed', cause: 'transport' }
    if (op.kind === 'ssh' && typeof body.exitCode === 'number' && !body.timedOut && !body.cancelled) {
      return { state: 'failed', cause: 'rejected' }
    }
    if (op.write && !(typeof body.status === 'number' && body.status >= 400 && body.status < 500 && body.status !== 408)) {
      return { state: 'unknown', cause: 'transport' }
    }
    const partial = Array.isArray(body.results) && body.results.some(item => record(item)?.ok === true)
    return { state: 'failed', cause: partial ? 'partial' : 'rejected' }
  }
  if (body?.ok !== true) return { state: op.write ? 'unknown' : 'unconfirmed' }
  if (op.kind === 'database') {
    if (op.write) {
      if (body.mode !== 'write' || body.committed !== true || (op.expected !== undefined && op.expected !== body.rowCount)) return { state: 'unknown' }
      return { state: 'ok', confirmed: true }
    }
    return { state: body.mode === 'read' && body.committed === false && Array.isArray(body.rows) ? 'ok' : 'unconfirmed' }
  }
  if (op.kind === 'website') {
    const data = record(body.data)
    if (data?.ok === false || data?.success === false || data?.code !== undefined && data.code !== 0 && data.code !== '0') {
      return { state: 'failed', cause: 'rejected' }
    }
    if (op.write) {
      return !body.truncated && typeof body.status === 'number' && body.status >= 200 && body.status < 300 && body.status !== 202
        ? { state: 'ok', confirmed: true } : { state: 'unknown' }
    }
  }
  if (body.truncated) return { state: 'unconfirmed' }
  const health = op.health === 'endpoint' ? endpoint(body.data)
    : op.health === 'docker' && Array.isArray(body.results) ? dockerHealth(body.results) : undefined
  return health === false ? { state: 'failed', cause: 'unhealthy', health } : { state: 'ok', health }
}
