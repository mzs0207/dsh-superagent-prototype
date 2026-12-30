import { command, ContainerSchema } from './commands.ts'
import { RemoteManagementError } from './managed-types.ts'

function refuse(): never {
  throw new RemoteManagementError(400, 'resource_not_allowed',
    'Unsupported production query. Use literal arguments, read-only commands and pipes; no scripts, redirects, substitutions or write options.')
}

// This is a literal argv grammar, not a shell sanitizer. Never run the input string.
function pipeline(input: string): string[][] {
  if (/[\x00-\x08\x0a-\x1f\x7f-\x9f]/u.test(input)) refuse()
  const token = /[ \t]+|\||'[^']*'|"[^"$`\\]*"|[^\s'"`$\\|;&<>()*?\[\]{}]+/gyu
  const stages: string[][] = []
  let args: string[] = [], word: string | undefined
  while (token.lastIndex < input.length) {
    const part = token.exec(input)?.[0] ?? refuse()
    if (part === '|' || part[0] === ' ' || part[0] === '\t') {
      if (word !== undefined) args.push(word)
      word = undefined
      if (part === '|') {
        if (!args.length || stages.length >= 15) refuse()
        stages.push(args)
        args = []
      }
    } else {
      word = (word ?? '') + (part[0] === "'" || part[0] === '"' ? part.slice(1, -1) : part)
    }
  }
  if (word !== undefined) args.push(word)
  if (!args.length) refuse()
  stages.push(args)
  return stages
}

// Standard Linux utilities whose options only change what is read or printed. Tools with
// output files, executable hooks or administration modes need their own positive grammar.
const readers = ['ls', 'pwd', 'stat', 'readlink', 'realpath', 'basename', 'dirname', 'cat', 'head', 'wc', 'nl',
  'grep', 'cut', 'tr', 'sha256sum', 'sha512sum', 'md5sum', 'cksum', 'ps', 'pgrep', 'pidof', 'df', 'du', 'free',
  'uptime', 'uname', 'id', 'whoami', 'who', 'w', 'nproc', 'lscpu', 'lsblk', 'lsmod', 'lsns', 'vmstat']
const findTests = /^-(?:H|L|P|name|iname|path|ipath|type|size|mtime|mmin|atime|amin|ctime|cmin|newer|newermt|user|group|uid|gid|perm|maxdepth|mindepth|empty|readable|writable|executable|xdev|mount|depth|prune|print|print0|ls|quit|a|and|o|or|not|\d+[ckMG]?)$/u
const serviceQueries = ['status', 'show', 'cat', 'is-active', 'is-failed', 'is-enabled', 'list-units', 'list-unit-files',
  'list-timers', 'list-sockets', 'list-dependencies']
const dockerQueries = ['ps', 'images', 'version', 'info', 'top', 'stats', 'logs', 'inspect', 'diff', 'history',
  'container ls', 'container inspect', 'container logs', 'container top', 'container stats', 'container diff', 'image ls',
  'image inspect', 'image history', 'network ls', 'network inspect', 'volume ls', 'volume inspect', 'system df']

function checked(argv: string[], container = false): string[] {
  const [name, ...args] = argv
  if (readers.includes(name!)) return argv
  const options = (allowed: RegExp) => args.every(arg => !arg.startsWith('-') || allowed.test(arg))
  switch (name) {
    case 'tail':
      if (options(/^-(?:[qvz]+|[nc]?\d*|-(?:lines|bytes)(?:=[+\-]?\d+)?|-quiet|-verbose)$/u)) return argv
      break
    case 'find':
      if (options(findTests)) return argv
      break
    case 'sed':
      if (args[0] === '-n' && /^\d+(?:,\d+)?p$/u.test(args[1] ?? '') && args.slice(2).every(s => !s.startsWith('-'))) return argv
      break
    case 'sort':
      if (options(/^-(?:[bdfghinMruVs]+|k\d+[nhr]*(?:,\d+[nhr]*)?|t.|-reverse|-numeric-sort|-human-numeric-sort|-unique)$/u)) return argv
      break
    case 'uniq': // A second positional argument would be an output file.
      if (args.every(arg => /^-[cdiu]+$/u.test(arg))) return argv
      break
    case 'hostname':
      if (args.every(arg => /^-[aAdfiIsy]+$/u.test(arg))) return argv
      break
    case 'date':
      if (args.every(arg => arg.startsWith('+') || arg === '-u' || arg === '-R')) return argv
      break
    case 'top':
      if (args.join(' ') === '-b -n 1' || args.join(' ') === '-bn1') return argv
      break
    case 'ss':
      if (args.every(arg => /^-[46altunpxorshemw]+$/u.test(arg))) return argv
      break
    case 'ip':
      if (/^(?:a|addr|address|link|route|neigh)(?: (?:show|list))?$/u.test(args.join(' '))) return argv
      break
    case 'systemctl':
      if (serviceQueries.includes(args[0]!) && options(/^-(?:[alq]+|p|-no-pager|-full|-all|-failed|-(?:state|type|property)(?:=.*)?)$/u)) {
        return [name, '--no-pager', ...args]
      }
      break
    case 'journalctl':
      if (options(/^-(?:[rkqex]+|[upSoU]|[bn]\d*|\d+|-(?:no-pager|reverse|utc|list-boots|disk-usage|no-hostname)|-(?:since|until|unit|lines|priority|output|grep|boot)(?:=.*)?)$/u)) {
        return [name, '--no-pager', ...args]
      }
      break
    case 'docker': {
      if (container || !args[0] || !/^[a-z]+$/u.test(args[0])) refuse()
      const group = args.shift()!
      const sub = ['container', 'image', 'network', 'volume', 'system'].includes(group) ? `${group} ${args.shift()}` : group
      if (sub === 'exec' || sub === 'container exec') {
        const id = args.shift()
        if (!ContainerSchema.safeParse(id).success || !args.length) refuse()
        return ['docker', 'exec', id!, ...checked(args, true)]
      }
      if (!dockerQueries.includes(sub)) refuse()
      if (sub.endsWith('logs') && !options(/^-(?:t|n\d*|-(?:timestamps|details)|-(?:tail|since|until)(?:=.*)?)$/u)) refuse()
      if (!options(/^-(?:[aqslvft]+|n\d*|-(?:all|quiet|size|no-trunc|no-stream|timestamps|details|verbose|digests)|-(?:tail|since|until|filter|format|last|type)(?:=.*)?)$/u)) refuse()
      if (sub.endsWith('stats')) return ['docker', 'stats', '--no-stream', ...args]
      return argv
    }
  }
  refuse()
}

/** Quote every argument again, including inside the fixed pipefail wrapper. Only the planner emits shell syntax. */
export function productionQuery(input: string): string {
  const stages = pipeline(input).map(argv => command(checked(argv)))
  const script = `PATH=/usr/bin:/bin:/usr/sbin:/sbin; ${stages.join(' | ')}`
  return command(['/bin/bash', '-p', '-o', 'pipefail', '-c', script])
}
