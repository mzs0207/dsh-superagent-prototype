import { homedir } from 'node:os'
import { z } from 'zod'
import { normalizeName, resolveEnvironment, type Environment, type Inventory, type Server } from './inventory.ts'

const SelectorSchema = z.string().min(1).max(200)
  .refine(value => !/[\u0000-\u001f\u007f-\u009f]/u.test(value), 'Control characters are not allowed')
  .refine(value => value.trim().length > 0, 'A nonempty selector is required')
  .transform(value => value.trim())
export const ContainerSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u)
const FilePathSchema = z.string().min(2).max(4096).refine(value =>
  value.startsWith('/') && !value.endsWith('/') && !/[\u0000-\u001f\u007f-\u009f]/u.test(value),
  'Use an absolute path to a file inside the container')
const TimestampSchema = z.iso.datetime({ offset: true }).refine(value =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value), 'A full RFC3339 timestamp is required')
const DurationSchema = z.string().regex(/^[1-9]\d{0,8}[smh]$/).refine(value => {
  const seconds = Number(value.slice(0, -1)) * (value.endsWith('h') ? 3600 : value.endsWith('m') ? 60 : 1)
  return seconds <= 9_223_372_036 // Docker's Go duration is a signed int64 of nanoseconds.
}, 'The log duration exceeds the supported range')
const SinceSchema = z.union([DurationSchema, TimestampSchema])

export const InspectSchema = z.object({
  environment: SelectorSchema,
  server: SelectorSchema.optional(),
  action: z.enum(['status', 'logs', 'images', 'top', 'containers', 'resources', 'docker_version', 'file_sha256', 'release']),
  container: ContainerSchema.optional(),
  path: FilePathSchema.optional(),
  // Apply 100 only when building logs; a schema-wide default would invalidate other actions.
  tail: z.number().int().min(1).max(1000).optional(),
  since: SinceSchema.optional(),
}).strict().superRefine((request, ctx) => {
  if (request.action !== 'logs') {
    for (const field of ['tail', 'since'] as const) {
      if (request[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message: `${field} is only allowed for logs` })
    }
  }
  const fileCheck = request.action === 'file_sha256'
  const needsContainer = request.action === 'logs' || request.action === 'top' || request.action === 'release' || fileCheck
  if (needsContainer !== (request.container !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['container'],
      message: needsContainer ? 'A container name or ID is required' : 'container is only allowed for logs, top, release or file_sha256' })
  }
  if (fileCheck && request.server === undefined) {
    ctx.addIssue({ code: 'custom', path: ['server'], message: 'Select one server for a container file checksum' })
  }
  if (fileCheck !== (request.path !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['path'],
      message: fileCheck ? 'A container file path is required' : 'path is only allowed for file_sha256' })
  }
})

export type InspectRequest = z.infer<typeof InspectSchema>
export interface InspectionTarget {
  environment: Environment
  server: Server
}
export interface Invocation { executable: string, args: string[] }

/** Resolve the entire batch before a caller is allowed to start its first process. */
export function planInspection(inventory: Inventory, request: InspectRequest): InspectionTarget[] {
  const parsed = InspectSchema.parse(request)
  const environment = resolveEnvironment(inventory, parsed.environment)
  const servers = parsed.server === undefined ? environment.servers : environment.servers.filter(server =>
    normalizeName(server.id) === normalizeName(parsed.server!))
  if (servers.length === 0) throw new Error(`Unknown server in environment ${environment.id}: ${parsed.server}`)
  return servers.map(server => ({ environment, server }))
}

/** POSIX shell data quoting; no user-supplied string is ever remote shell syntax. */
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
export const command = (args: string[]) => args.map(quote).join(' ')

function docker(server: Server): string[] {
  return server.sudo ? ['sudo', '-n', 'docker'] : ['docker']
}

/** Fixed multi-command diagnostics include each exit code and propagate any failure. */
function diagnostic(steps: { label: string, args: string[] }[]): string {
  return ['overall=0', ...steps.map(step => `${command(step.args)}; rc=$?; `
    + `printf ${quote(`\n[remote-ops ${step.label} exit=%s]\n`)} "$rc"; `
    + 'if [ "$rc" -ne 0 ]; then overall=$rc; fi'), 'exit "$overall"'].join('; ')
}

function remoteCommand(target: InspectionTarget, request: InspectRequest): string {
  if (request.action === 'resources') return diagnostic([
    { label: 'uname', args: ['uname', '-a'] },
    { label: 'uptime', args: ['uptime'] },
    { label: 'df', args: ['df', '-h'] },
    { label: 'free', args: ['free', '-m'] },
  ])
  const prefix = docker(target.server)
  switch (request.action) {
    case 'containers': return command([...prefix, 'ps', '--all', '--no-trunc'])
    case 'status': return command([...prefix, 'ps', '--all', '--format', '{{json .}}'])
    case 'images': return command([...prefix, 'image', 'ls'])
    case 'docker_version': return command([...prefix, 'version'])
    case 'top': return command([...prefix, 'top', request.container!])
    case 'release': return command([...prefix, 'inspect', '--type', 'container', '--format',
      '{{.RestartCount}} {{with index .Config.Labels "org.opencontainers.image.revision"}}{{.}}{{else}}-{{end}}', request.container!])
    // The script is fixed. Pass the filename as data and bound runtime even if the SSH session disconnects.
    case 'file_sha256': return command([...prefix, 'exec', request.container!, 'timeout', '-k', '2s', '10s', 'sh', '-c',
      '[ -f "$1" ] || { printf "%s\\n" "Not a regular file or not accessible" >&2; exit 1; }; exec sha256sum < "$1"',
      'file_sha256', request.path!])
    case 'logs': return command([...prefix, 'logs', '--timestamps', '--tail', String(request.tail ?? 100),
      ...(request.since === undefined ? [] : ['--since', request.since]), request.container!])
  }
}

/** The caller must spawn executable/args with shell:false (never join them locally). */
export function sshInvocation(target: InspectionTarget, request: InspectRequest): Invocation {
  const parsed = InspectSchema.parse(request)
  // Revalidate at this public boundary too. Build from the environment's canonical
  // entries, never from independently supplied target host overrides.
  const planned = planInspection({ version: 1, environments: [target.environment] }, parsed)
  const canonical = planned.find(item => item.server.id === target.server.id)
  if (!canonical) throw new Error('The inspection target does not match the validated plan')
  const server = canonical.server
  const options = [
    'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no',
    'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'NumberOfPasswordPrompts=0',
    'ForwardAgent=no', 'ForwardX11=no', 'ForwardX11Trusted=no', 'ClearAllForwardings=yes',
    'PermitLocalCommand=no', 'LocalCommand=none', 'RemoteCommand=none',
    'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no',
    'RequestTTY=no', 'SessionType=default', 'ForkAfterAuthentication=no',
    'ConnectionAttempts=1',
  ]
  const identity = server.identityFile?.startsWith('~/')
    ? `${homedir()}/${server.identityFile.slice(2)}` : server.identityFile
  return {
    executable: 'ssh',
    args: ['-T', '-n', ...options.flatMap(option => ['-o', option]),
      ...(server.port === undefined ? [] : ['-p', String(server.port)]),
      ...(server.user === undefined ? [] : ['-l', server.user]),
      ...(identity === undefined ? [] : ['-i', identity]),
      '--', server.host, remoteCommand(canonical, parsed)],
  }
}

/** Password transport uses the identical validated fixed command, never a caller-provided shell fragment. */
export function diagnosticCommand(target: InspectionTarget, request: InspectRequest): string {
  return sshInvocation(target, request).args.at(-1)!
}
