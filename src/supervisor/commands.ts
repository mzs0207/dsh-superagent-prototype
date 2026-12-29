import { key } from '../core/ids.ts'
import { pytestRun, type PytestRun } from './verification.ts'

// Inspect only command positions. Do not expand variables, evaluate shell code, or expose the command to a model.
const WORD = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s;&|"'\\])+|[;&|\n]/g
const PYTHON = /^(?:python[\d.]*|py|\$\{?(?:py|python[\d]*|py_?bin|python_?(?:bin|exe)|venv_python)\}?)$/i
const RUNNER = /^(?:pytest|unittest|vitest|jest)(?:\.exe)?$/i
const GIT_CHANGE = /^(?:commit|merge|push|pull|rebase|cherry-pick)$/
const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n[\t ]*\1(?=\s|$)/g
const PYTEST_CHILD = /^[ \t]*(?:\w+\s*=\s*)?subprocess\.(?:run|Popen|call|check_call|check_output)\(\s*\[\s*(?:[^\],\n]+,\s*['"]-m['"]\s*,\s*)?['"]pytest['"]([^\]\n]*)/gm
const PROBE = /^(?:--version|-V+|--help|-h|--listTests|--showConfig|--list|-list)$/
const PYTEST_PROBE = /^--(?:collect-only|co|fixtures(?:-per-test)?|markers|setup-plan)$/

function probe(argv: string[]) {
  const runner = argv[0]!
  return (runner === 'vitest' && argv[1] === 'list') ||
    argv.some(arg => PROBE.test(arg) || (/^pytest(?:\.exe)?$/i.test(runner) && PYTEST_PROBE.test(arg)))
}

function runner(words: string[]) {
  const program = words[0]!.split(/[\\/]/).at(-1)!
  if (RUNNER.test(program)) return [program, ...words.slice(1)]
  if (PYTHON.test(program) && words[1] === '-m' && RUNNER.test(words[2] ?? '')) return words.slice(2)
  if ((program === 'node' && words[1] === '--test') || (['go', 'cargo'].includes(program) && words[1] === 'test')) return words
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(program) && words[words[1] === 'run' ? 2 : 1] === 'test') return words
}

export type Delivery = 'push' | 'remote-write'

const LOOKUP = /^(?:which|command\s+-[vV]|type(?:\s+-[apP]+)?|whereis)(?:\s+[\w.][\w.-]*)+$/
const VERSION = /^(?:git|node|python[\d.]*|psql|pg_dump|pg_restore|docker|curl|ssh|rg|go|cargo|rustc|bun)\s+(?:--version|-V)$/

function inspection(command: string) {
  return /^(?:cat|head|tail|pwd|ls|wc|grep|rg|stat|uptime|whoami|git\s+(?:status|diff|log|show|rev-parse))(?=\s|$)[\w\s./:@=,+-]*$/.test(command) &&
    !/--(?:pre|ext-diff|textconv|output|exec|open-files-in-pager)|\s-O/.test(command)
}

/** Admit only literal lookups and inspections. No expansions, script interpreters, file output or arbitrary flags. */
export function simpleRead(command: string, powershell = false) {
  if (powershell) return /^Get-Command(?:\s+[\w.][\w.-]*)+$/i.test(command.trim())
  if (/[\r\n]/.test(command)) return false
  return command.split(/;|&&/).every(part => {
    const literal = part.trim().replace(/\s+2>\s*\/dev\/null$/, '')
    return inspection(literal) || LOOKUP.test(literal) || VERSION.test(literal)
  })
}

function remoteMutation(argv: string[]) {
  const program = argv[0]!.slice(argv[0]!.lastIndexOf('/') + 1)
  if (program === 'scp' || program === 'rsync' || program === 'sftp') {
    return !argv.includes('--dry-run') && !argv.includes('-n') && (program === 'sftp' || /^[^/]+:/.test(argv.at(-1)!))
  }
  if (program === 'ssh' || program === 'ssh.exe' || program === 'sshpass') {
    if (argv.length === 2 && argv[1] === '-V') return false
    let pos = program === 'sshpass' ? argv.indexOf('ssh', 1) + 1 : 1
    if (!pos) return true
    while (argv[pos]?.startsWith('-')) {
      const flag = argv[pos++]!
      if (flag === '--') break
      if (/^-[iploFJ]$/.test(flag)) pos++
      else if (!/^-[46qTtvnx]+$/.test(flag) && !/^-[iploFJ].+/.test(flag)) return true
    }
    // Drop only local output redirections at the end, never a remote redirect or a piped script.
    let end = argv.length
    while (end > pos + 1) {
      if (/^\d*>>?[^>\s]+$/.test(argv[end - 1]!)) end--
      else if (/^\d*>>?$/.test(argv[end - 2]!)) end -= 2
      else break
    }
    const remote = argv.slice(pos + 1, end).join(' ')
    return !remote.split('|').every(segment => simpleRead(segment))
  }
  if (program === 'curl' || program === 'curl.exe') {
    return argv.some((arg, i) => /^(-[dFT]|--(?:data|json|form|upload-file)\b)/.test(arg) ||
      /^(?:-X|--request=)(?:PUT|POST|PATCH|DELETE)$/i.test(arg) ||
      (['-X', '--request'].includes(argv[i - 1]!) && /^(?:PUT|POST|PATCH|DELETE)$/i.test(arg)))
  }
  return (program === 'kubectl' && argv.some(arg => /^(apply|replace|delete|patch|scale|create|set|restart)$/.test(arg)) &&
    !argv.some(arg => arg.startsWith('--dry-run'))) || (program === 'docker' && argv[1] === 'push')
}

/** Stable identities retain test arguments, cwd and loop targets, not incidental setup or trailing Git checks. */
export function shellSignals(command: string, workdir: string) {
  let milestone: string | undefined, risk = false, dir = workdir, loop = ''
  let delivery: Delivery | undefined
  const checks: string[] = []
  let pytest: PytestRun | undefined
  // Here-doc examples and script text are not shell commands. Recognize a direct Python subprocess test separately.
  if (command.includes('<<')) command = command.replace(HEREDOC, (_all, _delimiter, body: string, offset: number) => {
    const line = command.slice(command.lastIndexOf('\n', offset) + 1, offset).trim()
    if (/(?:^|\s)(?:[\w./-]+\/)?python[\d.]*\s+-?$/.test(line)) {
      for (const match of body.matchAll(PYTEST_CHILD)) {
        const args = Array.from(match[1]!.matchAll(/['"]([^'"]+)['"]/g), token => token[1]!)
        if (!probe(['pytest', ...args])) { checks.push(key(dir, body)); break }
      }
    }
    return ''
  })
  let words: string[] = [], comment = false
  function inspect() {
    let start = 0
    while (start < words.length) {
      const word = words[start]!
      if (/^[A-Za-z_]\w*=/.test(word) || /^(?:env|exec|then|do|if|time)$/.test(word)) start++
      else if ((word === 'uv' || word === 'poetry') && words[start + 1] === 'run' || word === 'pnpm' && words[start + 1] === 'exec') start += 2
      else if (word === 'npx') start++
      else break
    }
    if (start >= words.length) return
    const argv = start ? words.slice(start) : words
    const program = argv[0]!
    if (program === 'cd') dir = key(dir, ...argv)
    if (program === 'for') loop = key(...argv)
    if (program === 'done') loop = ''
    const test = runner(argv)
    if (test && !probe(test)) {
      checks.push(key(dir, loop, ...test))
      if (!loop && /^pytest(?:\.exe)?$/i.test(test[0]!)) pytest = pytestRun(dir, test)
    }
    if (program === 'git' || program.endsWith('/git') || program === 'git.exe') {
      let pos = 1
      while (argv[pos] === '-C' || argv[pos] === '-c') pos += 2
      const op = argv[pos] ?? ''
      if (GIT_CHANGE.test(op) && !argv.includes('--dry-run') && !(op === 'push' && argv.includes('-n'))) {
        if (op === 'push') delivery = 'push'
        milestone = key(dir, ...argv)
        if (op === 'merge' || op === 'push' || op === 'rebase') risk = true
      } else if (op === 'diff' && argv.includes('--check')) milestone = key(dir, ...argv)
    }
    if (!delivery && remoteMutation(argv)) delivery = 'remote-write'
    if (/^(?:psql|mysql|sqlite3|pg_isready|alembic)$/.test(program) && !probe(argv)) milestone = key(dir, ...argv)
    if (/^(?:docker|kubectl)$/.test(program) && /^(?:get|inspect|describe|ps|rollout)$/.test(argv[1] ?? '')) milestone = key(dir, ...argv)
  }
  for (const match of command.replace(/\\\r?\n/g, ' ').matchAll(WORD)) {
    const token = match[0]
    if (token === '\n') comment = false
    if (comment) continue
    if (token.startsWith('#')) { comment = true; continue }
    if (/^[;&|\n]$/.test(token)) {
      if (words.length) { inspect(); words = [] }
    } else {
      // A quoted '>' is an argument to SSH, not a redirect performed by the local shell.
      words.push(token.replace(/^(["'])(?!\d*[<>])(.*)\1$/, '$2'))
    }
  }
  if (words.length) inspect()
  return { test: checks.length ? key(...checks) : undefined, pytest: checks.length === 1 ? pytest : undefined, milestone, risk, delivery }
}
