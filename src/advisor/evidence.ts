import { key } from '../core/ids.ts'

export const sensitive = /(?:^|[\\/])(?:\.[^\\/]+|[^\\/]*(?:credential|secret|password|token|private[_-]?key|\.pem|\.p12)[^\\/]*)(?:[\\/]|$)/i

export function excerpt(value: unknown, limit: number) {
  if (typeof value !== 'string') return ''
  if (/-----BEGIN .*PRIVATE KEY-----/i.test(value)) return '[private key omitted]'
  return value.slice(0, limit).replace(/^.*(?:(?:password|passwd|token|secret|api[_-]?key|authorization|cookie|密码|密钥)["']?\s*[:=：]|\bBearer\s+|\bsk-[\w-]{12}|:\/\/[^\s/@]+:[^\s/@]+@).*$/gim, '[redacted]')
}

export interface Question { question: string; tried?: string; ruledOut?: string }
export function brief(input: Question) {
  return { question: excerpt(input.question, 1600), tried: excerpt(input.tried, 400), ruledOut: excerpt(input.ruledOut, 400) }
}

const DENIAL = /permission denied|access denied|not authorized|approval (?:denied|rejected|cancelled)|\b(?:EACCES|EPERM)\b|权限不足|拒绝访问|审批被拒/i
const ENVIRONMENT = /command not found|not recognized as (?:an internal|the name)|(?:spawn|exec).*ENOENT|(?:cannot find (?:module|package)|no module named)\s+['"]?(?![./])\w|(?:exit code|exit status)[: ]+127\b|(?:^|:\s*)[\w./-]+: not found\s*$|缺少依赖|找不到命令/im
const DIAGNOSTIC = /\b(?:FAIL(?:ED)?|\w*Error|exception|expected|received|panicked|traceback|error TS\d+)\b|^\s*(?:×|✗|not ok\b|E  |at |File ")|\.[a-z]+:\d+[:)]/i

export interface FailureSignature { problem: string; test?: string; suite?: string }

/** A short tail can omit the case header. Match a specific assertion, never conflicting named cases. */
export function sameFailure(a?: FailureSignature, b?: FailureSignature) {
  return !!a && !!b && a.problem === b.problem && (!a.test || !b.test || a.test === b.test) &&
    (!a.suite || !b.suite || a.suite === b.suite)
}

function fingerprint(target: string, lines: string[], summary: string): FailureSignature | undefined {
  const exceptions = new Set<string>(), cases = new Set<string>()
  const values: string[] = []
  let suite: string | undefined
  for (const line of lines) {
    const unit = /^(?:FAIL|ERROR):\s*(\S+)\s+\(([^)]+)\)/.exec(line)
    const trace = /^File .+?, line \d+, in (test\w*)$/.exec(line)
    const header = /^(?:FAIL(?:ED)?|ERROR)\s+(?!\(|\d+\b)(.+?)(?:\s+-\s+.*|\s+\(\d+(?:\.\d+)?\s*ms\))?$/.exec(line)
    if (unit) { cases.add(unit[1]!); suite = unit[2] }
    else if (trace) cases.add(trace[1]!)
    else if (header) cases.add(header[1]!)
    const exception = /(?:^|^E\s+|\s+-\s+)((?:[\w.]*Error|[\w.]*Exception):\s*\S.*|assert\s+.+)$/.exec(line)
    if (exception) exceptions.add(exception[1]!.replace(/\s+/g, ' '))
    if (/^(?:Expected|Received|Actual)\s*:/i.test(line)) values.push(line)
  }
  if (exceptions.size === 1 && cases.size <= 1) {
    return { problem: key(target, ...exceptions, ...values), test: cases.values().next().value, suite }
  }
  // Summary-only output from a comparison checkout is not an identified test failure.
  const stable = summary.split('\n').filter(line =>
    !/^(?:FAILED\s*\(.*\)|\d+ failed(?:,\s*\d+ \w+)*(?: in [\d.]+s)?|Ran \d+ tests? in .+|\[exit code: \d+\])$/i.test(line))
    .join(' ').replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?)\b/gi, '#').replace(/\s+/g, ' ').trim()
  return stable ? { problem: key(target, stable) } : undefined
}

/** Preserve assertion values and test identities; strip presentation noise, not every number. */
export function failureEvidence(target: string, output: string) {
  // Bound both the amount scanned and the number of lines sent. Never start a tail mid-credential.
  let text = /-----BEGIN .*PRIVATE KEY-----/i.test(output) ? '[private key omitted]' : output
  if (text.length > 12_000) {
    const tail = text.indexOf('\n', text.length - 10_000)
    text = text.slice(0, 1800) + (tail < 0 ? '' : text.slice(tail))
  }
  text = text.replace(/\x1b\[[0-9;]*m/g, '')
  if (DENIAL.test(text)) return { blocked: 'permission' } as const
  if (ENVIRONMENT.test(text)) return { blocked: 'environment' } as const
  const lines = excerpt(text, 12_000).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const details = lines.filter(line => DIAGNOSTIC.test(line) && !/node_modules|site-packages|^\d+ failed$/i.test(line))
  const summary = (details.length ? details.slice(0, 8) : lines.slice(-4)).map(line => line.slice(0, 240)).join('\n').slice(0, 1000)
  return { summary, signature: fingerprint(target, lines, summary) }
}
