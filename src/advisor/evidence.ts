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
  const stable = summary.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?)\b/gi, '#').replace(/\s+/g, ' ')
  return { summary, signature: stable ? key(target, stable) : undefined }
}
