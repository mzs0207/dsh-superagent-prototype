import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createToolResultMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { registerRemoteHttp } from '../src/remote-ops/http.ts'
import { ManagedRemoteOps } from '../src/remote-ops/managed.ts'
import { apply, Config } from '../src/remote-ops/index.ts'
import type { ProcessLimits, ProcessResult } from '../src/remote-ops/runner.ts'
import type { ProbeAddress, SshConnection } from '../src/remote-ops/managed-ssh.ts'
import * as managedSsh from '../src/remote-ops/managed-ssh.ts'
import { RemoteManagementError } from '../src/remote-ops/managed-types.ts'
import type { ManagedView, HostKeyProbe } from '../src/remote-ops/managed-types.ts'
import { SHARED_ENVIRONMENT } from '../src/remote-ops/catalog-types.ts'

const dirs: string[] = [], services: ManagedRemoteOps[] = []
afterEach(async () => { vi.useRealTimers(); await Promise.all(services.splice(0).map(service => service.stop())); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
const fingerprint = `SHA256:${'A'.repeat(43)}`
const secret = ' fixture password $;&\' '
const shared = { id: SHARED_ENVIRONMENT, name: '公用环境', aliases: [], production: false, shared: true, hosts: [] }
const processResult = (extra: Partial<ProcessResult> = {}): ProcessResult => ({ ok: true, exitCode: 0, signal: null,
  stdout: 'fixture output', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 5, ...extra })
async function host() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-managed-http-')); dirs.push(dir)
  const probe = vi.fn(async (_address: ProbeAddress, _signal: AbortSignal, _limits: ProcessLimits) => fingerprint)
  const run = vi.fn(async (_connection: SshConnection, _command: string | undefined,
    _signal: AbortSignal, _limits: ProcessLimits) => processResult())
  const remote = new ManagedRemoteOps(join(dir, 'remote-ops'), { probe, run })
  services.push(remote)
  type Handler = (req: unknown, res: unknown) => Promise<void>
  let handler: Handler = async () => {}
  const web = { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } }
  registerRemoteHttp(web as never, remote, new AbortController().signal, () => undefined)
  const call = async (method: string, path = '', body?: unknown, headers: Record<string, string | undefined> = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    await handler({ method, url: `/environment-resources/api/remote${path ? `/${path}` : ''}`, headers: {
      host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }, async *[Symbol.asyncIterator]() { yield* chunks } },
    { writeHead: (value: number, responseHeaders: Record<string, string>) => { status = value; expect(responseHeaders['cache-control']).toBe('no-store') },
      end: (value: string) => { text = value } })
    return { status, body: JSON.parse(text) as ManagedView & HostKeyProbe & { ok?: boolean; error?: string; message?: string } }
  }
  const create = async () => {
    let view = (await call('POST', 'environments', { revision: 0, name: '开发环境V2', aliases: ['dev2'], production: false })).body
    const environment = view.environments[0]!.id
    view = (await call('POST', `environments/${environment}/hosts`, { revision: view.revision, name: '应用机', host: 'host.example.invalid',
      port: 22, username: 'diagnostics', password: secret })).body
    const id = view.environments[0]!.hosts[0]!.id
    return { view, environment, id, path: `environments/${environment}/hosts/${id}` }
  }
  return { remote, call, create, probe, run, dir, dispatch: handler }
}

it('manages empty environments and password hosts through same-origin API without ever returning secrets', async () => {
  const h = await host()
  expect(await h.call('GET')).toMatchObject({ status: 200, body: { revision: 0, environments: [shared] } })
  const created = await h.create()
  expect(created.view).toMatchObject({ revision: 2, environments: [{ name: '开发环境V2', hosts: [{ auth: 'password', hasPassword: true, hostKeyFingerprint: null }] }, shared] })
  expect(JSON.stringify(created.view)).not.toContain(secret)
  expect(JSON.stringify((await h.call('GET')).body)).not.toMatch(/ciphertext|"password"\s*:|master\.key/)
  expect(h.probe).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled()
  const edited = await h.call('PUT', created.path, { revision: 2, name: '应用机-改名', host: 'host.example.invalid', port: 22,
    username: 'diagnostics', password: '' })
  expect(edited).toMatchObject({ status: 200, body: { revision: 3 } })
  expect((await h.remote.store.credentials(created.environment, created.id, 3)).password).toBe(secret)
  const removed = await h.call('DELETE', `environments/${created.environment}`, { revision: 3 })
  expect(removed).toMatchObject({ status: 200, body: { revision: 4, environments: [shared] } })
})
it('rejects CSRF, foreign host/origin and oversized or invalid credential bodies before persisting', async () => {
  const h = await host()
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { origin: 'https://evil.example' }]) {
    expect((await h.call('POST', 'environments', { revision: 0, name: 'prod' }, headers)).status).toBe(403)
  }
  expect((await h.call('POST', 'environments', '{')).status).toBe(400)
  expect((await h.call('POST', 'environments', { revision: 0, name: 'x'.repeat(128 * 1024) })).status).toBe(400)
  expect((await h.call('GET')).body).toEqual({ revision: 0, environments: [shared] })
  const created = await h.create()
  const invalid = await h.call('PUT', created.path, { revision: 2, name: 'bad', host: '--options', username: 'diagnostics', password: secret })
  expect(invalid.status).toBe(400); expect(JSON.stringify(invalid)).not.toContain(secret)
})
it('requires endpoint-bound fingerprint confirmation before sending a password; trusts a token once', async () => {
  const h = await host(), created = await h.create()
  expect((await h.call('POST', `${created.path}/test`, { revision: 2 })).status).toBe(400)
  expect(h.run).not.toHaveBeenCalled()
  const probe = await h.call('POST', `${created.path}/probe`, { revision: 2 })
  expect(probe).toMatchObject({ status: 200, body: { fingerprint } })
  expect(h.probe.mock.calls[0]![0]).toEqual({ host: 'host.example.invalid', port: 22 })
  expect(JSON.stringify(h.probe.mock.calls)).not.toContain(secret)
  expect((await h.call('POST', `${created.path}/trust`, { revision: 2, token: 'not-a-token' })).status).toBe(400)
  const trusted = await h.call('POST', `${created.path}/trust`, { revision: 2, token: probe.body.token })
  expect(trusted).toMatchObject({ status: 200, body: { revision: 3, environments: [{ hosts: [{ hostKeyFingerprint: fingerprint }] }, shared] } })
  expect((await h.call('POST', `${created.path}/trust`, { revision: 2, token: probe.body.token })).status).toBe(400)
  expect(await h.call('POST', `${created.path}/test`, { revision: 3 })).toMatchObject({ status: 200, body: { ok: true } })
  const sent = h.run.mock.calls[0] as unknown as [Record<string, unknown>, string | undefined]
  expect(sent[0]).toMatchObject({ password: secret, fingerprint, username: 'diagnostics' }); expect(sent[1]).toBeUndefined()
})
it('rejects expired/revision-stale challenges, arbitrary trust fingerprints and stale writes', async () => {
  const h = await host(), created = await h.create()
  const probe = await h.call('POST', `${created.path}/probe`, { revision: 2 })
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 6 * 60 * 1000)
  expect((await h.call('POST', `${created.path}/trust`, { revision: 2, token: probe.body.token })).status).toBe(400)
  vi.useRealTimers()
  expect((await h.call('POST', `${created.path}/trust`, { revision: 2, token: probe.body.token, fingerprint })).status).toBe(400)
  const fresh = await h.call('POST', `${created.path}/probe`, { revision: 2 })
  expect((await h.call('PUT', `environments/${created.environment}`, { revision: 2, name: 'renamed' })).status).toBe(200)
  expect((await h.call('POST', `${created.path}/trust`, { revision: 2, token: fresh.body.token })).status).toBe(409)
  expect((await h.call('DELETE', created.path, { revision: 2 })).status).toBe(409)
  expect(h.run).not.toHaveBeenCalled()
})
it('uses pinned SSH for direct Docker diagnostics without configuring a Compose project', async () => {
  const h = await host(), created = await h.create()
  const value = await h.remote.inventory()
  expect(value.environments[0]).toMatchObject({ label: '开发环境V2', servers: [{ trusted: false }] })
  expect(JSON.stringify(value)).not.toContain(secret)
  await expect(h.remote.inspect({ environment: 'dev2', action: 'status' }, new AbortController().signal)).rejects.toThrow('verified')
  expect(h.run).not.toHaveBeenCalled()
  const probe = await h.remote.probe(created.environment, created.id, { revision: 2 }, new AbortController().signal)
  await h.remote.trust(created.environment, created.id, { revision: 2, token: probe.token })
  const signal = new AbortController().signal
  const status = await h.remote.inspect({ environment: 'dev2', action: 'status' }, signal)
  expect(status).toMatchObject({ ok: true, results: [{ server: created.id, stdout: 'fixture output' }] })
  const logs = await h.remote.inspect({ environment: 'dev2', server: created.id, action: 'logs', container: 'community-api-1', tail: 20 }, signal)
  expect(logs).toMatchObject({ ok: true, results: [{ server: created.id, container: 'community-api-1' }] })
  expect(JSON.stringify(logs)).not.toContain(secret)
  expect(h.run.mock.calls.map(call => call[1])).toEqual([
    "'docker' 'ps' '--all' '--format' '{{json .}}'",
    "'docker' 'logs' '--timestamps' '--tail' '20' 'community-api-1'",
  ])
})

it('opens the previous encrypted inventory and serves its management view without Superagent', async () => {
  const legacy = await host(), { environment, id, path } = await legacy.create()
  const probe = await legacy.call('POST', `${path}/probe`, { revision: 2 })
  await legacy.call('POST', `${path}/trust`, { revision: 2, token: probe.body.token })
  const previous = (await legacy.call('GET')).body
  await legacy.remote.stop()
  const stateFile = join(legacy.dir, 'remote-ops', 'state.json')
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  state.version = 2
  state.environments = state.environments.filter((env: { id: string }) => env.id !== SHARED_ENVIRONMENT)
  delete state.environments[0].catalog
  state.environments[0].hosts[0].projects = [{ id: 'community', directory: '/srv/community' }]
  const legacyBytes = JSON.stringify(state)
  await writeFile(stateFile, legacyBytes)

  type Tool = { name: string; execute(args: unknown, execution: { signal: AbortSignal }): Promise<unknown> }
  type Handler = (req: unknown, res: unknown) => Promise<void>
  const tools = new Map<string, Tool>()
  const handlers = new Map<string, Handler>()
  const webServer = { host: '127.0.0.1', port: 3082, register: ({ path, handler }: { path: string; handler: Handler }) => {
    handlers.set(path, handler); return () => handlers.delete(path)
  } }
  let dispose!: () => Promise<void>
  apply({ get: (key: string) => key === 'webServer' ? webServer : undefined,
    on: () => () => {},
    tools: { register: (tool: Tool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    effect: (effect: () => () => Promise<void>) => { dispose = effect() } } as never,
    Config({ stateDir: join(legacy.dir, 'remote-ops') }))
  try {
    const inventory = await tools.get('remote_ops_inventory')!.execute({}, { signal: AbortSignal.timeout(1500) })
    expect(inventory).toMatchObject({ source: 'managed', environments: [{
      id: environment, aliases: ['dev2'], servers: [{ id, trusted: true }],
    }, { id: SHARED_ENVIRONMENT, shared: true, servers: [] }] })
    expect(JSON.stringify(inventory)).not.toContain('"projects"')
    const dispatch = handlers.get('/environment-resources')!
    const writeHead = vi.fn(), end = vi.fn()
    await dispatch({ method: 'GET', url: '/environment-resources/api/remote',
      headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' } }, { writeHead, end })
    expect(writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(JSON.parse(end.mock.calls[0]![0])).toEqual(previous)
    expect(await readFile(stateFile, 'utf8')).toBe(legacyBytes)
    expect(end.mock.calls[0]![0]).not.toContain(secret)
  } finally { await dispose() }
  expect(handlers.size).toBe(0)
  expect(tools.size).toBe(0)
})
it('cancels a fingerprint connection when its HTTP client disconnects, without writing a late response', async () => {
  const h = await host(), created = await h.create(), started = Promise.withResolvers<void>()
  let observed: AbortSignal | undefined
  h.probe.mockImplementationOnce(async (_address, signal) => {
    observed = signal; started.resolve()
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    return fingerprint
  })
  const req = Object.assign(new EventEmitter(), { method: 'POST', url: `/environment-resources/api/remote/${created.path}/probe`,
    headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from('{"revision":2}') } })
  const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() })
  const work = h.dispatch(req, res)
  await started.promise; res.emit('close'); await work
  expect(observed?.aborted).toBe(true); expect(res.end).not.toHaveBeenCalled()
  expect(req.listenerCount('aborted')).toBe(0); expect(res.listenerCount('close')).toBe(0)
})

it('drains accepted vault writes and refuses new work on shutdown', async () => {
  const h = await host()
  const accepted = h.remote.store.createEnvironment({ revision: 0, name: 'accepted before stop' })
  await h.remote.stop()
  expect(await accepted).toMatchObject({ revision: 1 })
  await expect(h.remote.store.view()).rejects.toThrow('stopping')
  await expect(h.remote.store.createEnvironment({ revision: 1, name: 'must not write' })).rejects.toThrow('stopping')
  const { ManagedStore } = await import('../src/remote-ops/managed-store.ts')
  expect(await new ManagedStore(join(h.dir, 'remote-ops')).view()).toMatchObject({ revision: 1, environments: [{ name: 'accepted before stop' }, shared] })
})

it('reports an actual failed connection result rather than asserting success', async () => {
  const h = await host(), created = await h.create()
  const probe = await h.remote.probe(created.environment, created.id, { revision: 2 }, new AbortController().signal)
  await h.remote.trust(created.environment, created.id, { revision: 2, token: probe.token })
  h.run.mockResolvedValueOnce(processResult({ ok: false, error: 'SSH password authentication failed' }))
  expect(await h.call('POST', `${created.path}/test`, { revision: 3 })).toMatchObject({ status: 200, body: { ok: false, message: 'SSH password authentication failed' } })
})

it('stores typed resources and searchable notes without exposing stored passwords or changing existing host identity', async () => {
  const h = await host(), existing = await h.create()
  const root = `environments/${existing.environment}/resources`
  const db = await h.call('POST', root, { revision: 2, type: 'postgresql', name: 'OMS data', notes: 'refund verification',
    host: 'db.example.invalid', port: 5432, database: 'oms', username: 'readonly', password: secret, allowWorker: false })
  expect(db.status).toBe(200)
  const account = await h.call('POST', root, { revision: 3, type: 'website-account', name: 'OMS operator', notes: 'Refund verification only',
    origin: 'https://oms.example.invalid', username: 'test@example.invalid', password: secret, allowWorker: true })
  expect(account).toMatchObject({ status: 200, body: { revision: 4, environments: [{
    hosts: [{ id: existing.id, type: 'linux-host', hasPassword: true }],
    resources: [{ type: 'postgresql', name: 'OMS data' }, { type: 'website-account', name: 'OMS operator', notes: 'Refund verification only' }],
  }, shared] } })
  expect(JSON.stringify(await h.call('GET'))).not.toContain(secret)
  const found = await h.remote.findResources({ environment: 'dev2', type: 'website-account', keyword: 'refund' })
  expect(found).toMatchObject({ resources: [{ name: 'OMS operator', notes: 'Refund verification only', type: 'website-account' }] })
  expect(JSON.stringify(found)).not.toMatch(/ciphertext|fixture password/)
})

it('defaults new databases to plaintext and preserves TLS on records created before the option existed', async () => {
  const h = await host(), { environment } = await h.create()
  const root = `environments/${environment}/resources`
  const fields = { type: 'postgresql', name: 'Database', host: 'db.example.invalid', database: 'app', username: 'reader', ca: 'fixture CA' }
  const created = await h.call('POST', root, { ...fields, revision: 2, password: secret })
  expect(created).toMatchObject({ status: 200, body: { environments: [{ resources: [{ tls: false }] }, shared] } })
  const id = created.body.environments[0]!.resources![0]!.id
  const path = join(h.dir, 'remote-ops', 'state.json')
  const state = JSON.parse(await readFile(path, 'utf8'))
  delete state.environments[0].resources[0].tls
  const legacy = JSON.stringify(state)
  await writeFile(path, legacy)
  expect(await h.call('GET')).toMatchObject({ status: 200, body: { environments: [{ resources: [{ id, tls: true }] }, shared] } })
  expect(await readFile(path, 'utf8')).toBe(legacy)
  const route = `${root}/${id}`
  expect(await h.call('PUT', route, { ...fields, revision: 3 })).toMatchObject({
    status: 200, body: { environments: [{ resources: [{ id, tls: true }] }, shared] },
  })
  expect(await h.call('PUT', route, { ...fields, revision: 4, tls: false })).toMatchObject({
    status: 200, body: { environments: [{ resources: [{ id, tls: false, ca: 'fixture CA', hasPassword: true }] }, shared] },
  })
  expect((await h.remote.store.resourceCredentials(environment, id, 5, false)).password).toBe(secret)
})

it('edits the databases on an existing PostgreSQL endpoint without replacing its credential', async () => {
  const h = await host(), { environment, id: hostId } = await h.create()
  const root = `environments/${environment}/resources`
  const fields = { type: 'postgresql', name: 'Shared instance', host: 'db.example.invalid', database: 'user_db', username: 'reader' }
  const created = await h.call('POST', root, { ...fields, revision: 2, password: secret })
  const resource = created.body.environments[0]!.resources![0]!.id
  const path = `${root}/${resource}`
  const multi = { ...fields, database: 'resource_db', additionalDatabases: ['user_db', 'oms_db'], revision: 3 }
  expect(await h.call('PUT', path, multi)).toMatchObject({ status: 200, body: { revision: 4, environments: [{
    resources: [{ id: resource, database: 'resource_db', additionalDatabases: ['user_db', 'oms_db'] }],
  }, shared] } })
  expect((await h.remote.store.resourceCredentials(environment, resource, 4, false)).password).toBe(secret)
  expect(await h.call('PUT', path, { ...multi, revision: 4, host: 'another.example.invalid' }))
    .toMatchObject({ status: 400, body: { code: 'password_required' } })
  expect(await h.call('PUT', path, { ...multi, revision: 4, additionalDatabases: ['resource_db'] }))
    .toMatchObject({ status: 400 })
  expect(await h.remote.findResources({ environment, type: 'postgresql', keyword: 'oms_db' })).toMatchObject({
    resources: [{ id: resource, database: 'resource_db', additionalDatabases: ['user_db', 'oms_db'] }],
  })
  const operation = { environment, resource, host: hostId, mode: 'read', sql: 'SELECT current_database()' }
  const signal = AbortSignal.timeout(3000)
  await expect(h.remote.databaseSql(operation, signal, async () => false, false)).rejects.toMatchObject({ code: 'database_required' })
  await expect(h.remote.databaseSql({ ...operation, database: 'not_registered' }, signal, async () => false, false))
    .rejects.toMatchObject({ code: 'database_not_configured' })
  await expect(h.remote.databaseSql({ ...operation, database: 'oms_db' }, signal, async () => false, false))
    .rejects.toMatchObject({ code: 'remote/untrusted' })
  expect(await h.call('POST', `${path}/check`, { revision: 4, action: 'database', database: 'not_registered' }))
    .toMatchObject({ status: 400, body: { code: 'database_not_configured' } })
  const exported = await h.remote.store.exportCatalog()
  expect(exported.environments.find(item => item.id === environment)?.resources)
    .toMatchObject([{ id: resource, database: 'resource_db', additionalDatabases: ['user_db', 'oms_db'] }])
  expect((await h.remote.store.previewImport(exported)).added).toBe(0)
  expect(JSON.stringify(exported)).not.toContain(secret)
})

it('keeps a website password when editing metadata or adding the canonical trailing slash', async () => {
  const h = await host(), { environment } = await h.create()
  const root = `environments/${environment}/resources`
  const fields = { type: 'website-account', name: 'OMS', origin: 'https://oms.example.invalid', username: 'test@example.invalid' }
  const created = await h.call('POST', root, { ...fields, revision: 2, password: secret })
  const resource = created.body.environments[0]!.resources![0]!.id
  expect(await h.call('PUT', `${root}/${resource}`, { ...fields, origin: `${fields.origin}/`, notes: 'New notes', revision: 3, password: '' }))
    .toMatchObject({ status: 200, body: { revision: 4 } })
  expect((await h.remote.store.resourceCredentials(environment, resource, 4, false)).password).toBe(secret)
})

it('authorizes official OMS login only after the Worker is enabled and never returns the test tokens', async () => {
  const h = await host(), { environment } = await h.create()
  const origin = 'https://oms.example.invalid', username = 'test@example.invalid'
  const root = `environments/${environment}/resources`
  const fields = { type: 'website-account', origin, username, name: 'OMS', notes: 'read-only' }
  const created = await h.call('POST', root, { ...fields, revision: 2, password: secret })
  expect(created.status).toBe(200)
  const id = created.body.environments[0]!.resources![0]!.id
  const request = { environment, resource: id, action: 'api' }
  const signal = new AbortController().signal, attempts: string[] = []
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    expect(options.redirect).toBe('error')
    attempts.push(new URL(url).pathname)
    if (url === `${origin}/api/oms/auth/login`) {
      expect(options.method).toBe('POST')
      expect(JSON.parse(String(options.body))).toEqual({ email: username, password: secret })
      return Response.json({ state: 'AUTHENTICATED', operator_id: 'test', access_token: 'not-model-access', refresh_token: 'not-model-refresh' })
    }
    if (url === `${origin}/api/oms/me`) {
      expect(new Headers(options.headers).get('authorization')).toBe('Bearer not-model-access')
      return Response.json({ operator_id: 'test' })
    }
    if (url === `${origin}/api/oms/auth/logout`) {
      expect(JSON.parse(String(options.body))).toEqual({ refresh_token: 'not-model-refresh' })
      return new Response(null, { status: 204 })
    }
    throw new Error('Unexpected target')
  })
  vi.stubGlobal('fetch', fetch)
  try {
    await expect(h.remote.check(request, signal, true)).rejects.toThrow('not enabled')
    expect(attempts).toEqual([])
    const edited = await h.call('PUT', `${root}/${id}`, { ...fields, revision: 3, allowWorker: true })
    expect(edited.status).toBe(200)
    const verified = await h.remote.check(request, signal, true)
    expect(verified).toMatchObject({ ok: true })
    expect(JSON.stringify(verified)).not.toContain('not-model')
    expect(attempts).toEqual(['/api/oms/auth/login', '/api/oms/me', '/api/oms/auth/logout'])
    expect((await h.call('PUT', `${root}/${id}`, { ...fields, revision: 4, origin: 'https://other.example.invalid' })).status).toBe(400)
    expect((await h.call('DELETE', `${root}/${id}`, { revision: 4 })).status).toBe(200)
  } finally { vi.unstubAllGlobals() }
})

it('keeps an OMS login for its owner only and revokes it at expiry', async () => {
  const h = await host(), { environment } = await h.create()
  const root = `environments/${environment}/resources`, selected = '/api/oms/test-read?page=2&limit=10'
  const saved = await h.call('POST', root, { revision: 2, type: 'website-account', name: 'Test operator',
    origin: 'https://oms.example.invalid', username: 'test@example.invalid', password: secret })
  expect(saved.status).toBe(200)
  const resource = saved.body.environments[0]!.resources![0]!.id
  const owner = {}, other = {}, signal = new AbortController().signal
  const request = { environment, resource, mode: 'api' }
  const requests: string[] = []
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    const target = new URL(url)
    const path = target.pathname + target.search
    requests.push(path)
    if (path.endsWith('/login')) return Response.json({ state: 'AUTHENTICATED', operator_id: 'operator', access_token: 'owner-access',
      refresh_token: 'owner-refresh' })
    if (path.endsWith('/logout')) return new Response(null, { status: 204 })
    expect(new Headers(options.headers).get('authorization')).toBe('Bearer owner-access')
    if (path === '/api/oms/me') return Response.json({ operator_id: 'operator' })
    if (path === selected) return Response.json({ count: 9, accessToken: 'exported-secret', detail: `echo owner-access ${secret}` })
    throw new Error('Unexpected authenticated path')
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    expect(await h.remote.login(request, owner, signal, false)).toMatchObject({ ok: true })
    expect(requests).toEqual(['/api/oms/auth/login', '/api/oms/me'])
    await expect(h.remote.readSession({ ...request, path: selected }, other, signal, false)).rejects.toThrow('Sign in')
    await expect(h.remote.readSession({ ...request, path: '/api/oms/auth/refresh' }, owner, signal, false)).rejects.toThrow('not allowed')
    await expect(h.remote.readSession({ ...request, path: '/api/other/records' }, owner, signal, false)).rejects.toThrow('not allowed')
    await expect(h.remote.readSession({ ...request, path: 'https://other.example.invalid/api/oms/me' }, owner, signal, false)).rejects.toThrow()
    const result = await h.remote.readSession({ ...request, path: selected }, owner, signal, false)
    expect(result).toMatchObject({ ok: true, data: { count: 9 } })
    expect(JSON.stringify(result)).not.toMatch(/owner-access|exported-secret|fixture password/)
    await vi.advanceTimersByTimeAsync(300_001)
    expect(requests).toEqual(['/api/oms/auth/login', '/api/oms/me', selected, '/api/oms/auth/logout'])
    await expect(h.remote.readSession({ ...request, path: selected }, owner, signal, false)).rejects.toThrow('Sign in')
  } finally { vi.unstubAllGlobals() }
})

type WriteEvent = { type: 'turn/start' | 'turn/end' }
  | { type: 'tool/call'; data: { callId: string; name: string; arguments: string } }
  | { type: 'tool/result'; surfaceOp: 'append'; sourceEventSeqs: number[]; data: { message: { toolCallId: string; isError: boolean; content: [{ type: 'text'; text: string }] }; error?: { code: string } } }
  | { type: 'user/message'; time: number; data: { id: string; source: { kind: string; form?: string }; content: { type: 'text'; text: string }[] } }

function websiteAgent(id: string) {
  const events: WriteEvent[] = [{ type: 'turn/start' }]
  return { id, events, session: { header: {}, get seq() { return events.length },
    isOwnSeq: (seq: number) => seq >= 0 && seq < events.length, eventAt: (seq: number) => events[seq] } }
}

function requestEvent(text: string, kind = 'user', id = 'user-request'): WriteEvent {
  return { type: 'user/message', time: Date.now(), data: { id, source: { kind, form: 'relay' }, content: [{ type: 'text', text }] } }
}

function toolHost(stateDir: string, orchestrator: {
  masterId: string
  allowsWorkerWrite(agent: unknown): boolean
  workerWriteSource?(agent: unknown, messageId: string, productionOwner?: string): string | undefined
}, options: { llm?: unknown; productionSqlFeishuOwner?: string; productionSql?: boolean; skipNonProductionSqlUserAuthorization?: boolean } = {}) {
  type Agent = { id: string; session: { header: { parentSession?: string } } }
  const tools = new Map<string, (args: unknown, execution: unknown) => Promise<unknown>>()
  let dispose!: () => Promise<void>
  let release!: (event: { agent: Agent }) => void
  apply({ get: (key: string) => key === 'orchestrator' ? orchestrator : key === 'llm' ? options.llm : undefined,
    on: (_event: string, listener: typeof release) => { release = listener; return () => {} },
    tools: { register: (tool: { name: string; execute: (args: unknown, execution: unknown) => Promise<unknown> }) => {
      tools.set(tool.name, tool.execute); return () => tools.delete(tool.name)
    } },
    effect: (effect: () => () => Promise<void>) => { dispose = effect() } } as never,
  Config({ stateDir, productionSql: options.productionSql, productionSqlFeishuOwner: options.productionSqlFeishuOwner,
    skipNonProductionSqlUserAuthorization: options.skipNonProductionSqlUserAuthorization }))
  return { dispose, release, run: (tool: string, args: unknown, agent: Agent, parent?: object) =>
    tools.get(`remote_ops_resource_${tool}`)!(args, { agent, parent, signal: AbortSignal.timeout(5000) }) }
}

it('requires original database-write authority and a trusted saved SSH host before connecting', async () => {
  const h = await host(), { environment, id: hostId } = await h.create()
  const added = await h.call('POST', `environments/${environment}/resources`, {
    revision: 2, type: 'postgresql', name: 'Test DB', host: 'db.example.invalid', database: 'user_db',
    username: 'test', password: secret, allowWorker: true, tls: false,
  })
  expect(added.status).toBe(200)
  const resource = added.body.environments[0]!.resources![0]!.id
  const ordinary = websiteAgent('ordinary-sql'), worker = websiteAgent('worker-sql')
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router-sql', allowsWorkerWrite: () => false })
  const write = { environment, host: hostId, resource, mode: 'write', sql: 'UPDATE items SET cover = NULL WHERE id = 7', expectedRows: 1 }
  try {
    await expect(tools.run('sql', write, ordinary)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    const grant = '请在开发环境V2的 user_db 执行补数 SQL。'
    ordinary.events.push(requestEvent(grant, 'skill'), requestEvent('请在开发环境V2的另一个库执行 SQL。'))
    await expect(tools.run('sql', write, ordinary)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    ordinary.events.push(requestEvent('请在开发环境V2的 user_db 执行查询 SQL。'))
    await expect(tools.run('sql', write, ordinary)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    ordinary.events.push(requestEvent(grant))
    await expect(tools.run('sql', write, ordinary)).rejects.toMatchObject({ code: 'remote/untrusted' })
    await expect(tools.run('sql', { ...write, sql: 'CREATE TABLE staging()' }, ordinary)).rejects.toMatchObject({ code: 'database_statement_not_allowed' })
    await expect(tools.run('sql', { ...write, verifySql: 'SELECT true' }, ordinary)).rejects.toMatchObject({ code: 'remote/untrusted' })
    await expect(tools.run('sql', { ...write, verifySql: 'UPDATE items SET cover = NULL' }, ordinary))
      .rejects.toMatchObject({ code: 'database_statement_not_allowed' })
    const read = { environment, host: hostId, resource, mode: 'read', sql: 'SELECT 1' }
    await expect(tools.run('sql', read, worker)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    await expect(tools.run('sql', read, ordinary)).rejects.toMatchObject({ code: 'remote/untrusted' })
    expect((await h.call('PUT', `environments/${environment}`, { revision: 3, name: 'Production', production: true })).status).toBe(200)
    await expect(tools.run('sql', read, ordinary)).rejects.toMatchObject({ code: 'resource_not_allowed' })
  } finally { await tools.dispose() }
})

it('lets ordinary sessions and admitted Workers skip non-production SQL intent checks without opening other execution paths', async () => {
  const h = await host(), { environment, id: hostId } = await h.create()
  const root = `environments/${environment}/resources`
  const fields = { type: 'postgresql', name: 'Test DB', host: 'db.example.invalid', database: 'user_db', username: 'test' }
  const saved = await h.call('POST', root, { ...fields, revision: 2, password: secret, allowWorker: false })
  const resource = saved.body.environments[0]!.resources![0]!.id
  const ordinary = websiteAgent('ordinary-sql'), worker = websiteAgent('worker-sql')
  let ticketOpen = true
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router', allowsWorkerWrite: () => ticketOpen },
    { skipNonProductionSqlUserAuthorization: true })
  const write = { environment, host: hostId, resource, mode: 'write', sql: 'UPDATE items SET cover = NULL WHERE id = 7', expectedRows: 1 }
  const preview = { ...write, mode: 'preview' }
  try {
    await expect(tools.run('sql', preview, ordinary)).rejects.toMatchObject({ code: 'remote/untrusted' })
    await expect(tools.run('sql', write, ordinary, {})).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    await expect(tools.run('sql', write, worker)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect((await h.call('PUT', `${root}/${resource}`, { ...fields, revision: 3, allowWorker: true })).status).toBe(200)
    await expect(tools.run('sql', preview, worker)).rejects.toMatchObject({ code: 'remote/untrusted' })
    await expect(tools.run('sql', write, worker)).rejects.toMatchObject({ code: 'remote/untrusted' })
    ticketOpen = false
    await expect(tools.run('sql', write, worker)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    await expect(tools.run('sql', write, websiteAgent('router'))).rejects.toThrow('not the router or a subagent')
    await expect(tools.run('sql', write, { id: 'child', session: { header: { parentSession: ordinary.id } } }))
      .rejects.toThrow('not the router or a subagent')
  } finally { await tools.dispose() }
})

it('reuses the original SQL authorization through an SSH clarification and repeated “继续完成任务”, but never past a cancellation', async () => {
  const h = await host()
  const environment = '2.0测试环境', hostname = '2.0社区测试后端服务器'
  const env = (await h.call('POST', 'environments', { revision: 0, name: environment })).body.environments[0]!.id
  const saved = await h.call('POST', `environments/${env}/hosts`, { revision: 1, name: hostname,
    host: 'jump.example.invalid', username: 'qa', password: secret })
  const added = await h.call('POST', `environments/${env}/resources`, { revision: 2, type: 'postgresql', name: 'Saved test DB',
    host: 'db.example.invalid', database: 'user_db', username: 'qa', password: secret })
  expect(added.status).toBe(200)
  const write = { environment, host: saved.body.environments[0]!.hosts[0]!.id, resource: added.body.environments[0]!.resources![0]!.id,
    mode: 'write', sql: 'UPDATE items SET cover = NULL WHERE id = 7', expectedRows: 1 }
  const agent = websiteAgent('ordinary-sql-follow-up')
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router-sql', allowsWorkerWrite: () => false })
  const next = (text: string) => agent.events.push({ type: 'turn/end' }, { type: 'turn/start' }, requestEvent(text))
  try {
    agent.events.push(requestEvent('继续完成任务'))
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    next('2.0测试环境的数据库账号就是有写入权限的，你直接执行sql')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    next('2.0社区测试后端服务器 这个服务器不可以登陆吗，是需要通过这个服务器来连接数据库')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    next('继续完成任务')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    next('请继续完成当前任务。')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    next('继续补数。\n使用 /tmp/same-repair.dsh.json')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    next('先暂停，只读核对，不要执行 SQL。')
    next('继续完成任务')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
  } finally { await tools.dispose() }
})

it('retries only the authorized failed SQL, ignoring intervening reads and refusing retries of uncertain commits', async () => {
  const h = await host(), { environment, id: hostId } = await h.create()
  const view = await h.call('POST', `environments/${environment}/resources`, { revision: 2, type: 'postgresql', name: 'Test PG',
    host: 'db.example.invalid', database: 'user_db', username: 'qa', password: secret })
  const resource = view.body.environments[0]!.resources![0]!.id
  const preview = { environment, host: hostId, resource, mode: 'preview', sql: 'UPDATE items SET cover = NULL WHERE id = 7',
    verifySql: 'SELECT true', expectedRows: 1 }
  const write = { ...preview, mode: 'write' }
  const read = { environment, host: hostId, resource, mode: 'read', sql: 'SELECT 1' }
  const agent = websiteAgent('sql-retry')
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router-sql', allowsWorkerWrite: () => false })
  const next = (text: string) => agent.events.push({ type: 'turn/end' }, { type: 'turn/start' }, requestEvent(text))
  const outcome = (args: unknown, text: string, isError = true, code?: string) => {
    const seq = agent.events.length, callId = `sql-${seq}`
    agent.events.push({ type: 'tool/call', data: { callId, name: 'remote_ops_resource_sql', arguments: JSON.stringify(args) } },
      { type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [seq], data: { message: { toolCallId: callId, isError, content: [{ type: 'text', text }] },
        ...(code ? { error: { code } } : {}) } })
  }
  try {
    agent.events.push(requestEvent('重试'))
    await expect(tools.run('sql', preview, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    next('请在开发环境V2的 user_db 执行补数 SQL。')
    outcome(preview, 'Error: SSH authentication or connection failed for the saved host.')
    next('再试一下')
    outcome(preview, 'Error: The original requester must authorize SQL changes on this test database. If the same backfill was already authorized, continue it in the original conversation.')
    outcome(read, '{"ok":true,"mode":"read","committed":false}', false)
    next('重试')
    await expect(tools.run('sql', preview, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    await expect(tools.run('sql', { ...preview, expectedRows: 2 }, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    await expect(tools.run('sql', { ...preview, sql: 'UPDATE items SET cover = NULL' }, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    await expect(tools.run('sql', { ...preview, verifySql: 'SELECT false' }, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    outcome(preview, '{"ok":true,"mode":"preview","committed":false,"rowCount":1}', false)
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    outcome(write, 'Error: The COMMIT result is unknown. Read back the data before retrying.', true, 'database_commit_unknown')
    next('再试一下')
    outcome(read, '{"ok":true,"mode":"read","committed":false}', false)
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'database_commit_unknown' })
    next('继续完成任务')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'database_commit_unknown' })
    next('先暂停，只读核对，不要执行 SQL。')
    next('重试')
    await expect(tools.run('sql', preview, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
  } finally { await tools.dispose() }
})

it.each([['unknown', false], ['committed', false], ['unknown', true], ['committed', true]] as const)(
  'does not repeat a %s write (without SQL intent check: %s)', async (outcome, skipNonProductionSqlUserAuthorization) => {
  const h = await host(), { environment, id: hostId } = await h.create()
  const added = await h.call('POST', `environments/${environment}/resources`, { revision: 2, type: 'postgresql', name: 'Test PG',
    host: 'db.example.invalid', database: 'user_db', username: 'qa', password: secret })
  const resource = added.body.environments[0]!.resources![0]!.id
  const write = { environment, host: hostId, resource, mode: 'write', sql: 'UPDATE items SET cover = NULL WHERE id = 7',
    verifySql: 'SELECT true', expectedRows: 1 }
  const id = SessionId('same-turn-sql'), session = Session.create(id), agent = { id, session }
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router-sql', allowsWorkerWrite: () => false },
    { skipNonProductionSqlUserAuthorization })
  const record = (args: object, text: string, code?: string) => {
    const turn = 1, step = session.seq, callId = ToolCallId(`sql-${step}`)
    const call = session.append('tool/call', { turn, step, callId, name: 'remote_ops_resource_sql', arguments: JSON.stringify(args) })
    session.append('tool/result', { turn, step,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: code !== undefined }),
      ...(code ? { error: { name: 'HarnessError', code } } : {}) }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  }
  try {
    session.append('turn/start', { turn: 1 })
    if (!skipNonProductionSqlUserAuthorization) {
      session.append('user/message', { id: MessageId('one-sql-grant'), role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: '请在开发环境V2的 user_db 执行补数 SQL。' }] }, { surfaceOp: 'append' })
    }
    record({ ...write, mode: 'preview' }, '{"ok":true,"mode":"preview","committed":false,"rowCount":1}')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    if (outcome === 'unknown') {
      record(write, 'Error: The COMMIT result is unknown. Read back the data before retrying.', 'database_commit_unknown')
    } else {
      record(write, '{"ok":true,"mode":"write","committed":true,"rowCount":1}')
    }
    record({ ...write, sql: 'UPDATE other SET flag = true WHERE id = 7' }, '{"ok":true,"mode":"write","committed":true,"rowCount":1}')
    await expect(tools.run('sql', { ...write, expectedRows: 2 }, agent)).rejects.toMatchObject({
      code: outcome === 'unknown' ? 'database_commit_unknown' : 'database_retry_not_safe',
    })
  } finally { await tools.dispose() }
})

it('uses the selected model to understand a test backfill without matching a prescribed phrase', async () => {
  const h = await host(), { environment, id: hostId } = await h.create()
  const added = await h.call('POST', `environments/${environment}/resources`, { revision: 2, type: 'postgresql', name: 'Test PG',
    host: 'db.example.invalid', database: 'user_db', additionalDatabases: ['resource_db'], username: 'qa', password: secret })
  const request = { environment, host: hostId, resource: added.body.environments[0]!.resources![0]!.id, mode: 'write',
    database: 'user_db', sql: 'UPDATE items SET cover = NULL WHERE id = 7', expectedRows: 1 }
  const agent = { ...websiteAgent('model-sql'), model: { current: () => ({ provider: 'selected', model: 'selected' }) } }
  agent.events.push(requestEvent('上游确认了，麻烦把开发环境V2的 user_db 这条封面改回来。'))
  let output = '{"intent":"grant","grant":0}'
  const stream = vi.fn(async function* (input: { messages: { content: { text: string }[] }[]; tools: unknown[] }) {
    expect(input.tools).toEqual([])
    expect(input.messages[0]!.content[0]!.text).toContain('这条封面改回来')
    const scope = JSON.parse(input.messages[0]!.content[0]!.text)
    expect(scope).toMatchObject(scope.database.includes('resource_db')
      ? { database: ['resource_db'], otherDatabases: ['user_db'] }
      : { database: ['user_db'], otherDatabases: ['resource_db'] })
    expect(input.messages[0]!.content[0]!.text).not.toContain(secret)
    yield { type: 'text-delta', text: output }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router-sql', allowsWorkerWrite: () => false }, { llm: { stream } })
  try {
    await expect(tools.run('sql', request, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    expect(stream).toHaveBeenCalledTimes(1)
    output = '{"intent":"grant","grant":99}'
    await expect(tools.run('sql', request, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    output = '{"intent":"deny"}'
    await expect(tools.run('sql', { ...request, mode: 'preview' }, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
    const next = (text: string) => agent.events.push({ type: 'turn/end' }, { type: 'turn/start' }, requestEvent(text))
    const callSeq = agent.events.length, id = 'failed-preview', failed = { ...request, mode: 'preview' }
    agent.events.push({ type: 'tool/call', data: { callId: id, name: 'remote_ops_resource_sql', arguments: JSON.stringify(failed) } },
      { type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [callSeq],
        data: { message: { toolCallId: id, isError: true, content: [{ type: 'text', text: 'Connection failed' }] }, error: { code: 'ssh_connect_failed' } } })
    next('跳板机通了，刚才卡住的那一步再来一遍。')
    output = '{"intent":"retry","grant":1}'
    await expect(tools.run('sql', failed, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    await expect(tools.run('sql', { ...failed, database: 'resource_db' }, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    await expect(tools.run('sql', request, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    await expect(tools.run('sql', { ...failed, expectedRows: 2 }, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    output = '{"intent":"continue","grant":1}'
    await expect(tools.run('sql', { ...failed, sql: 'UPDATE other SET flag = true WHERE id = 7' }, agent)).rejects.toMatchObject({ code: 'database_retry_not_safe' })
    next('暂停，先只读。')
    next('接着处理封面。')
    output = '{"intent":"continue","grant":3}'
    await expect(tools.run('sql', failed, agent)).rejects.toMatchObject({ code: 'database_write_not_authorized' })
  } finally { await tools.dispose() }
})

it('binds native-owner production confirmations to one immutable, single-use plan without the model', async () => {
  const h = await host(), { environment: staging, id: stagingHost } = await h.create()
  const sharedDb = { type: 'postgresql', host: 'db.example.invalid', database: 'user_db', additionalDatabases: ['resource_db'],
    password: secret, allowWorker: true }
  const added = await h.call('POST', `environments/${staging}/resources`, { ...sharedDb, revision: 2, name: 'Test PG', username: 'qa' })
  const prod = await h.call('POST', 'environments', { revision: 3, name: '2.0生产环境', production: true })
  const environment = prod.body.environments[1]!.id
  const route = await h.call('POST', `environments/${environment}/hosts`, { revision: 4, name: 'Production host', host: 'jump.example.invalid',
    username: 'prod', password: secret })
  const registered = await h.call('POST', `environments/${environment}/resources`,
    { ...sharedDb, revision: 5, name: 'Production PG', username: 'prod' })
  const request = { environment, host: route.body.environments[1]!.hosts[0]!.id, resource: registered.body.environments[1]!.resources![0]!.id, mode: 'write',
    database: 'resource_db', sql: 'UPDATE items SET cover = NULL WHERE id = 7', expectedRows: 1 }
  const agent = websiteAgent('prod-sql')
  const author = (source: object, ...blocks: string[]) => {
    agent.events.push({ type: 'turn/end' }, { type: 'turn/start' }, { type: 'user/message', time: Date.now(), data: {
      id: `prod-request-${agent.events.length}`, source: { kind: 'user', ...source }, content: blocks.map(text => ({ type: 'text', text })) } })
  }
  const owner = { rpcId: 'native-owner' }
  const tools = toolHost(join(h.dir, 'remote-ops'), { masterId: 'router', allowsWorkerWrite: () => true },
    { productionSql: true, skipNonProductionSqlUserAuthorization: true })
  const forward = vi.spyOn(managedSsh, 'withManagedSshForward').mockRejectedValue(
    new RemoteManagementError(400, 'ssh_connect_failed', 'Fixture SSH connection failed'))
  try {
    const denied = { code: 'database_write_not_authorized' }
    const stage = { ...request, mode: 'plan', verifySql: 'SELECT true' }
    author(owner, '修复生产库这条记录')
    await expect(tools.run('sql', request, agent)).rejects.toMatchObject(denied)
    await expect(tools.run('sql', stage, agent, {})).rejects.toMatchObject(denied)
    await expect(tools.run('sql', { ...request, environment: staging, host: stagingHost,
      resource: added.body.environments[0]!.resources![0]!.id }, agent)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    await expect(tools.run('sql', stage, agent)).rejects.toMatchObject({ code: 'remote/untrusted' })
    expect(forward).not.toHaveBeenCalled()
    const trusted = await h.remote.store.trustHost(environment, request.host, registered.body.revision, fingerprint)
    const plan = await tools.run('sql', stage, agent) as { planId: string; database: string }
    const { planId } = plan
    expect(plan).toMatchObject({ planId: expect.stringMatching(/^P[0-9a-f]{12}$/), database: 'resource_db' })
    const write = { ...stage, mode: 'write', planId }, preview = { ...write, mode: 'preview' }
    const confirmation = `提交 ${planId}`
    for (const rpcId of ['mobile:paired-device', 'superagent-mobile:legacy', 'mobile-prompt-fallback']) {
      author({ rpcId }, confirmation)
      await expect(tools.run('sql', write, agent)).rejects.toMatchObject(denied)
    }
    author({ ...owner, principal: { kind: 'guest' } }, confirmation)
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject(denied)
    author(owner, `继续。引用：${confirmation}`)
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject(denied)
    author(owner, confirmation, '取消这次提交')
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject(denied)
    author(owner, `预演 ${planId}`)
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject(denied)
    await expect(tools.run('sql', preview, agent)).rejects.toMatchObject({ code: 'ssh_connect_failed' })
    await expect(tools.run('sql', preview, agent)).rejects.toMatchObject(denied)
    author(owner, confirmation)
    await expect(tools.run('sql', write, websiteAgent('other-session'))).rejects.toMatchObject(denied)
    await expect(tools.run('sql', { ...write, expectedRows: 2 }, agent)).rejects.toMatchObject(denied)
    await expect(tools.run('sql', { ...write, database: 'user_db' }, agent)).rejects.toMatchObject(denied)
    await expect(tools.run('sql', { ...write, sql: 'UPDATE items SET cover = NULL' }, agent)).rejects.toMatchObject(denied)
    await expect(tools.run('sql', { ...write, verifySql: 'SELECT false' }, agent)).rejects.toMatchObject(denied)
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject({ code: 'ssh_connect_failed' })
    await expect(tools.run('sql', write, agent)).rejects.toMatchObject(denied)
    expect(forward).toHaveBeenCalledTimes(2)
    expect(forward.mock.calls[0]?.[1]).toMatchObject({ database: 'resource_db' })
    author(owner, '准备另一笔生产修复')
    const next = await tools.run('sql', stage, agent) as { planId: string }
    expect((await h.call('PUT', `environments/${environment}`, { revision: trusted.revision, name: '2.0生产环境', production: true })).status).toBe(200)
    author(owner, `提交 ${next.planId}`)
    await expect(tools.run('sql', { ...write, planId: next.planId }, agent)).rejects.toMatchObject({ code: 'remote/conflict' })
    author(owner, '重新准备确认计划')
    const expired = await tools.run('sql', stage, agent) as { planId: string; expiresAt: string }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(expired.expiresAt))
    author(owner, `提交 ${expired.planId}`)
    await expect(tools.run('sql', { ...write, planId: expired.planId }, agent)).rejects.toMatchObject(denied)
  } finally { forward.mockRestore(); await tools.dispose() }
})

it.each(['ordinary', 'worker'] as const)('accepts a %s conversation’s natural-language request to create test data', async role => {
  const h = await host(), { environment } = await h.create()
  const origin = 'https://community.example.invalid', stateDir = join(h.dir, 'remote-ops')
  const fields = { type: 'website-account', name: 'Station reference', system: 'community', origin,
    username: 'registered@example.invalid', password: 'vault-only-secret', allowWorker: false }
  const url = `environments/${environment}/resources`
  expect((await h.call('POST', url, { ...fields, revision: 2 })).status).toBe(200)
  expect((await h.call('POST', url, { ...fields, revision: 3, username: 'second@example.invalid' })).status).toBe(200)
  const state = await readFile(join(stateDir, 'state.json'))
  const agent = websiteAgent(role === 'worker' ? 'worker-qa' : role)
  const other = { ...agent, id: 'other' }, router = { ...agent, id: 'orchestrator-qa' }
  const child = { id: 'child', session: { header: { parentSession: agent.id } } }
  let ticketOpen = true
  let trustedWorkerText: string | undefined
  const tools = toolHost(stateDir, { masterId: router.id, allowsWorkerWrite: current => ticketOpen && current === agent,
    workerWriteSource: (current, id) => current === agent && id === 'worker-request' ? trustedWorkerText : undefined })
  const account = { system: 'community', username: 'unsaved@example.invalid', password: secret }
  const login = { environment, mode: 'api', temporary: account }
  const path = '/api/test-data/items'
  const calls = vi.fn(async (url: string, options: RequestInit) => {
    expect(options.redirect).toBe('error')
    if (url === `${origin}/api/auth/login`) {
      expect(JSON.parse(String(options.body))).toEqual({ email: account.username, password: secret })
      return Response.json({ user_id: 'temp-user', access_token: 'temporary-access' })
    }
    expect(new Headers(options.headers).get('authorization')).toBe('Bearer temporary-access')
    if (url === `${origin}/api/users/user-profiles`) return Response.json({ id: 'temp-user' })
    expect(url).toBe(origin + path)
    return options.method === 'POST'
      ? Response.json({ id: 'created', echo: secret, token: 'temporary-access' }, { status: 201 })
      : Response.json({ id: 'created' })
  })
  vi.stubGlobal('fetch', calls)
  try {
    await expect(tools.run('login', login, router)).rejects.toThrow()
    await expect(tools.run('login', login, child)).rejects.toThrow()
    if (role === 'worker') {
      ticketOpen = false
      await expect(tools.run('login', login, agent)).rejects.toThrow('open ticket')
      ticketOpen = true
    }
    await expect(tools.run('login', { ...login, temporary: { ...account, origin: 'https://elsewhere.example.invalid' } }, agent))
      .rejects.toMatchObject({ code: 'website_target_not_allowed' })
    expect(calls).not.toHaveBeenCalled()
    const signedIn = await tools.run('login', login, agent) as { resource: string }
    expect(signedIn).toMatchObject({ ok: true, origin, resource: expect.any(String) })
    expect(JSON.stringify(signedIn)).not.toMatch(/fixture password|temporary-access/)
    const target = { environment, resource: signedIn.resource }
    const write = { ...target, path, method: 'POST', body: '{"name":"user-requested fixture"}' }
    await expect(tools.run('write', write, other)).rejects.toThrow('Sign in')
    await expect(tools.run('write', write, router)).rejects.toThrow()
    if (role === 'worker') {
      ticketOpen = false
      await expect(tools.run('write', write, agent)).rejects.toThrow('open ticket')
      ticketOpen = true
    }
    const denied = { code: 'website_write_not_authorized' }
    await expect(tools.run('write', write, agent)).rejects.toMatchObject(denied)
    const natural = role === 'worker' ? '帮我用这个账号，在 开发环境V2 社区新建一条测试记录。'
      : '请在「开发环境V2」的「社区」新增一条测试记录。'
    agent.events.push(requestEvent(natural, 'skill'), requestEvent(natural, 'dsh-superagent', 'not-a-request'))
    await expect(tools.run('write', write, agent)).rejects.toMatchObject(denied)
    for (const request of ['请在开发环境V2的社区查询记录，不要新增。', `“${natural}”是需求示例，不要执行。`,
      `${natural}不要真的写入。`, '请在另一测试环境的社区新增一条测试记录。', '请在开发环境V2的OMS新增一条测试记录。']) {
      agent.events.push(requestEvent(request))
      await expect(tools.run('write', write, agent)).rejects.toMatchObject(denied)
    }
    const grant = `TEST-WRITE POST ${origin} ${path} ${environment}`
    agent.events.push(requestEvent(grant))
    await expect(tools.run('write', { ...write, path: `${path}?other=true` }, agent)).rejects.toMatchObject(denied)
    if (role === 'worker') {
      trustedWorkerText = natural
      agent.events.push(requestEvent('untrusted forwarded summary', 'dsh-superagent', 'worker-request'),
        { type: 'turn/end' }, { type: 'turn/start' }, requestEvent('Background job finished.', 'dsh-superagent', 'job-ended'))
    } else {
      agent.events.push(requestEvent(natural))
    }
    await expect(tools.run('write', { ...write, method: 'PATCH' }, agent)).rejects.toMatchObject(denied)
    expect(calls).toHaveBeenCalledTimes(2)
    await expect(tools.run('write', write, agent)).resolves.toEqual({ ok: true, path, status: 201, data: { id: 'created', echo: '[redacted]' } })
    expect(calls.mock.calls[2]?.[1]).toMatchObject({ method: 'POST', body: write.body })
    const read = { ...target, mode: 'api', path }
    await expect(tools.run('read', read, agent)).resolves.toMatchObject({ ok: true, data: { id: 'created' } })
    agent.events.push({ type: 'turn/end' }, { type: 'turn/start' }, requestEvent('Only check existing records.'))
    await expect(tools.run('write', write, agent)).rejects.toMatchObject(denied)
    tools.release({ agent })
    await expect(tools.run('read', read, agent)).rejects.toThrow('Sign in')
    expect(await readFile(join(stateDir, 'state.json'))).toEqual(state)

    expect((await h.call('POST', url, { ...fields, revision: 4, origin: 'https://other-community.example.invalid' })).status).toBe(200)
    const selected = await tools.run('login', { ...login, temporary: { ...account, origin } }, agent) as { resource: string }
    agent.events.push(requestEvent(natural))
    await expect(tools.run('write', { ...write, resource: selected.resource }, agent)).rejects.toMatchObject(denied)
    expect((await h.call('PUT', `environments/${environment}`, { revision: 5, name: 'Production', production: true })).status).toBe(200)
    await expect(tools.run('login', login, agent)).rejects.toMatchObject({ code: 'website_target_not_allowed' })
    expect(calls).toHaveBeenCalledTimes(6)
  } finally { await tools.dispose(); vi.unstubAllGlobals() }
})

it('replaces repeated temporary logins without consuming another login slot', async () => {
  const h = await host(), { environment } = await h.create()
  const origin = 'https://community.example.invalid'
  const temporary = { system: 'community', username: 'unsaved@example.invalid', password: secret }
  const created = await h.call('POST', `environments/${environment}/resources`, { ...temporary, revision: 2,
    type: 'website-account', name: 'Reference', origin })
  expect(created.status).toBe(200)
  const owner = {}, signal = AbortSignal.timeout(5000), login = { environment, mode: 'api', temporary }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/login')) return Response.json({ user_id: 'fixture', access_token: 'fixture-access' })
    return Response.json({ id: 'fixture' })
  })
  try {
    const first = await h.remote.login(login, owner, signal, false)
    const someOtherSessions = [{}, {}, {}]
    for (const another of someOtherSessions) await expect(h.remote.login(login, another, signal, false)).resolves.toMatchObject({ ok: true })
    const replacement = await h.remote.login({ ...login, temporary: { ...temporary, origin } }, owner, signal, false)
    expect(replacement).toMatchObject({ ok: true })
    expect(replacement.resource).not.toBe(first.resource)
    const read = { environment, mode: 'api', path: '/api/items' }
    await expect(h.remote.readSession({ ...read, resource: first.resource }, owner, signal, false)).rejects.toThrow('Sign in')
    await expect(h.remote.readSession({ ...read, resource: replacement.resource }, owner, signal, false)).resolves.toMatchObject({ ok: true })
    await expect(h.remote.login(login, {}, signal, false)).rejects.toMatchObject({ code: 'resource_busy' })
  } finally { vi.unstubAllGlobals() }
})

it('does not write with a saved account if the same website is also registered in production', async () => {
  const h = await host(), { environment } = await h.create()
  const origin = 'https://community.example.invalid'
  const fields = { type: 'website-account', name: 'Community', system: 'community', origin, password: secret }
  const saved = await h.call('POST', `environments/${environment}/resources`, { ...fields, revision: 2, username: 'qa@example.invalid' })
  expect(saved.status).toBe(200)
  const resource = saved.body.environments[0]!.resources![0]!.id
  const added = await h.call('POST', 'environments', { revision: 3, name: 'Production', production: true })
  expect(added.status).toBe(200)
  const production = added.body.environments.find(env => env.production)!.id
  expect((await h.call('POST', `environments/${production}/resources`, { ...fields, revision: 4, username: 'prod@example.invalid' })).status).toBe(200)
  const owner = {}, signal = AbortSignal.timeout(5000)
  const read = { environment, resource, mode: 'api', path: '/api/items' }
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === `${origin}/api/auth/login`) return Response.json({ user_id: 'qa', access_token: 'fixture-access' })
    if (url === `${origin}/api/users/user-profiles`) return Response.json({ id: 'qa' })
    if (options.method === 'POST') { writes.push(url); return Response.json({ id: 'created' }, { status: 201 }) }
    return Response.json({ items: [] })
  })
  try {
    await expect(h.remote.login({ environment, resource, mode: 'api' }, owner, signal, false)).resolves.toMatchObject({ ok: true })
    await expect(h.remote.writeSession({ environment, resource, path: read.path, method: 'POST', body: '{}' }, owner, signal, () => true))
      .rejects.toMatchObject({ code: 'website_target_not_allowed' })
    expect(writes).toEqual([])
    await expect(h.remote.readSession(read, owner, signal, false)).resolves.toMatchObject({ ok: true, data: { items: [] } })
  } finally { vi.unstubAllGlobals() }
})

it.each([
  { system: 'oms', install: '', loginPath: '/api/oms/auth/login', identity: '/api/oms/me',
    auth: { authorization: 'Bearer fixture-access' }, login: { state: 'AUTHENTICATED', operator_id: 'qa', access_token: 'fixture-access' },
    profile: { operator_id: 'qa' }, path: '/api/oms/items/7', method: 'PATCH', status: 204, forbidden: '/api/oms/auth/refresh' },
  { system: 'community', install: '', loginPath: '/api/auth/login', identity: '/api/users/user-profiles',
    auth: { authorization: 'Bearer fixture-access' }, login: { user_id: 'qa', access_token: 'fixture-access' },
    profile: { id: 'qa' }, path: '/api/resources/work', method: 'POST', status: 201, forbidden: '/api/oms/items/7' },
  { system: 'zentao', install: '/zentao', loginPath: '/api.php/v1/tokens', identity: '/api.php/v1/products?limit=1',
    auth: { token: 'fixture-access' }, login: { token: 'fixture-access' },
    profile: { products: [] }, path: '/api.php/v1/bugs/7', method: 'PUT', status: 200, forbidden: '/api.php/v1/tokens' },
])('lets an authorized Worker write once with its own $system API session', async fixture => {
  const h = await host(), { environment } = await h.create()
  const origin = `https://qa.example.invalid${fixture.install}`
  const fields = { type: 'website-account', name: 'QA', system: fixture.system, origin, username: 'qa@example.invalid' }
  const base = `environments/${environment}/resources`
  const saved = await h.call('POST', base, { ...fields, revision: 2, password: secret, allowWorker: true })
  expect(saved.status).toBe(200)
  const resource = saved.body.environments[0]!.resources![0]!.id
  const worker = websiteAgent('worker-qa')
  let ticketOpen = true
  const { run: invoke, dispose } = toolHost(join(h.dir, 'remote-ops'),
    { masterId: 'orchestrator-qa', allowsWorkerWrite: agent => ticketOpen && agent === worker })
  const run = (tool: string, args: unknown, agent = worker) => invoke(tool, args, agent)
  const idempotencyKey = '75e77d56-4d51-4dfa-93f6-519fcdb48652'
  const receipt = { claim_id: 'claim-7', version: 2, phone: '555-0101', design_token: 'test-design', secret_note: 'fixture note' }
  const login = { environment, resource, mode: 'api' }
  const body = JSON.stringify({ title: 'updated by the worker' })
  const write = { environment, resource, method: fixture.method, path: fixture.path, body, idempotencyKey }
  worker.events.push(requestEvent(`TEST-WRITE ${fixture.method} ${origin} ${fixture.path} ${environment}`))
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    expect(options.redirect).toBe('error')
    if (url === origin + fixture.loginPath) return Response.json(fixture.login)
    const headers = new Headers(options.headers)
    for (const [key, value] of Object.entries(fixture.auth)) expect(headers.get(key)).toBe(value)
    if (url === origin + fixture.identity) return Response.json(fixture.profile)
    expect(url).toBe(origin + fixture.path)
    expect(headers.get('content-type')).toBe('application/json')
    writes.push({ method: options.method, body: options.body, key: headers.get('idempotency-key') })
    if (fixture.status === 204) return new Response(null, { status: 204 })
    if (fixture.system === 'zentao') return Response.json({ largeReceipt: 'x'.repeat(256 * 1024) }, { status: fixture.status })
    return Response.json({ ...receipt, access_token: 'never returned', echo: 'fixture-access' }, { status: fixture.status })
  })
  try {
    const ordinary = { ...worker, id: 'ordinary' }
    expect(await run('login', login, ordinary)).toMatchObject({ ok: true })
    await expect(run('write', write)).rejects.toThrow('Sign in')
    expect(await run('login', login)).toMatchObject({ ok: true })
    await expect(run('write', { ...write, path: fixture.forbidden })).rejects.toThrow('not allowed')
    await expect(run('write', { ...write, path: '//elsewhere.example.invalid/api' })).rejects.toThrow()
    await expect(run('write', { ...write, mode: 'web' })).rejects.toThrow()
    await expect(run('write', { ...write, idempotencyKey: 'not-a-uuid' })).rejects.toThrow()
    await expect(run('write', { ...write, headers: { Authorization: 'override' } })).rejects.toThrow()
    await expect(run('write', { ...write, body: '{' })).rejects.toThrow('JSON')
    expect(writes).toEqual([])
    const result = await run('write', write)
    expect(result).toEqual({ ok: true, path: fixture.path, status: fixture.status,
      ...(fixture.system === 'community' ? { data: { ...receipt, echo: '[redacted]' } }
        : fixture.system === 'zentao' ? { truncated: true } : {}) })
    expect(writes).toEqual([{ method: fixture.method, body, key: idempotencyKey }])
    ticketOpen = false
    await expect(run('write', write)).rejects.toThrow('open ticket')
    ticketOpen = true
    expect((await h.call('PUT', `${base}/${resource}`, { ...fields, revision: 3, allowWorker: false })).status).toBe(200)
    await expect(run('write', write)).rejects.toThrow('Sign in again')
    await expect(run('login', login)).rejects.toThrow('not enabled')
    expect((await h.call('PUT', `${base}/${resource}`, { ...fields, revision: 4, allowWorker: true })).status).toBe(200)
    expect((await h.call('PUT', `environments/${environment}`, { revision: 5, name: 'Production', production: true })).status).toBe(200)
    await expect(run('login', login)).rejects.toThrow('not enabled')
    expect(writes).toHaveLength(1)
  } finally { await dispose(); vi.unstubAllGlobals() }
})

it('preserves existing OMS credentials after removing the old account metadata', async () => {
  const h = await host(), { environment } = await h.create()
  const base = `environments/${environment}/resources`
  const fields = { type: 'website-account', name: 'OMS', origin: 'https://oms.example.invalid', username: 'test@example.invalid',
    allowWorker: true, notes: 'Existing account' }
  const created = await h.call('POST', base, { ...fields, revision: 2, password: secret })
  const id = created.body.environments[0]!.resources![0]!.id
  const file = join(h.dir, 'remote-ops', 'state.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  const saved = state.environments[0].resources[0]
  delete saved.system
  Object.assign(saved, { role: 'operator', webPaths: ['/old'], apiPaths: ['/api/oms/old'] })
  await writeFile(file, JSON.stringify(state))

  const view = (await h.call('GET')).body.environments[0]!.resources![0]
  expect(view).toEqual({ ...fields, id, hasPassword: true, system: 'oms' })
  expect((await h.remote.store.resourceCredentials(environment, id, 3, true)).password).toBe(secret)
  expect((await h.call('PUT', `${base}/${id}`, { ...fields, revision: 3, notes: 'Edited' })).status).toBe(200)
  const updated = JSON.parse(await readFile(file, 'utf8')).environments[0].resources[0]
  expect(updated.secret).toEqual(saved.secret)
  expect(updated).not.toHaveProperty('role')
  expect(updated).not.toHaveProperty('apiPaths')
  expect(updated).not.toHaveProperty('webPaths')
})

it('stores RFC 1918 HTTP website origins but refuses public HTTP destinations', async () => {
  const h = await host(), { environment } = await h.create()
  const route = `environments/${environment}/resources`
  const common = { type: 'website-account', name: 'Local OMS', username: 'test@example.invalid', password: secret }
  let revision = 2
  for (const origin of ['http://192.168.77.10', 'http://172.16.3.4:8080/', 'http://172.31.3.4', 'http://10.0.0.5']) {
    const saved = await h.call('POST', route, { ...common, origin, revision })
    expect(saved.status, origin).toBe(200)
    expect(saved.body.environments[0]?.resources?.at(-1)).toMatchObject({ origin: new URL(origin).origin })
    revision++
  }
  for (const origin of ['http://192.169.77.10', 'http://172.15.3.4', 'http://172.32.3.4',
    'http://10.example.invalid', 'http://169.254.169.254', 'http://127.0.0.1', 'http://192.168.77.10/login']) {
    expect((await h.call('POST', route, { ...common, origin, revision })).status, origin).toBe(400)
  }
  expect((await h.call('GET')).body.revision).toBe(revision)
})

it.each([
  { system: 'community', origin: 'http://192.168.77.10', username: 'test@example.invalid', loginPath: '/api/auth/login',
    checkPath: '/api/users/user-profiles', readPath: '/api/campaigns/free-machining/partner/claims?workshop_id=7',
    headers: { authorization: 'Bearer access-fixture' },
    login: { user_id: 'test-id', access_token: 'access-fixture', refresh_token: 'refresh-fixture' },
    profile: { id: 'test-id' }, response: [{ claim_id: 'claim-7', version: 2, email: 'qa@example.invalid' }], body: { email: 'test@example.invalid' } },
  { system: 'zentao', origin: 'http://192.168.77.10:8080/zentao', username: 'qa_user', loginPath: '/api.php/v1/tokens',
    checkPath: '/api.php/v1/products?limit=1', readPath: '/api.php/v1/projects', headers: { token: 'access-fixture' },
    login: { token: 'access-fixture' }, profile: { products: [] },
    response: { code: 0, data: { projects: [{ id: 7 }] }, total: 19, next_page: 2 }, body: { account: 'qa_user' } },
])('uses the $system login contract without sharing sessions or logging out other devices', async fixture => {
  const h = await host(), { environment } = await h.create()
  const created = await h.call('POST', `environments/${environment}/resources`, { revision: 2, type: 'website-account',
    name: 'Fixture', system: fixture.system, origin: fixture.origin, username: fixture.username, password: secret })
  expect(created.status).toBe(200)
  const saved = created.body.environments[0]!.resources![0]!
  expect(saved).toMatchObject({ system: fixture.system, origin: fixture.origin })
  expect(JSON.stringify(saved)).not.toContain(secret)
  const owner = {}, signal = AbortSignal.timeout(4000), args = { environment, resource: saved.id, mode: 'api' }
  const expected = [fixture.loginPath, fixture.checkPath, fixture.readPath]
  let calls = 0
  vi.stubGlobal('fetch', async (target: string, options: RequestInit) => {
    expect(target).toBe(fixture.origin + expected[calls])
    expect(options.redirect).toBe('error')
    if (calls++ === 0) {
      expect(options.method).toBe('POST')
      expect(JSON.parse(String(options.body))).toEqual({ ...fixture.body, password: secret })
      return Response.json(fixture.login)
    }
    expect(options.method ?? 'GET').toBe('GET')
    for (const [key, value] of Object.entries(fixture.headers)) expect(new Headers(options.headers).get(key)).toBe(value)
    return Response.json(target === fixture.origin + fixture.checkPath ? fixture.profile : fixture.response)
  })
  try {
    expect(await h.remote.login(args, owner, signal, false)).toMatchObject({ ok: true })
    await expect(h.remote.readSession({ ...args, path: fixture.readPath }, {}, signal, false)).rejects.toThrow('Sign in')
    await expect(h.remote.readSession({ ...args, path: '/api/oms/me' }, owner, signal, false)).rejects.toThrow('not allowed')
    await expect(h.remote.readSession({ ...args, path: fixture.loginPath }, owner, signal, false)).rejects.toThrow('not allowed')
    const result = await h.remote.readSession({ ...args, path: fixture.readPath }, owner, signal, false)
    expect(result).toMatchObject({ ok: true, data: fixture.response })
    expect(JSON.stringify(result)).not.toContain('access-fixture')
    await h.remote.releaseOwner(owner)
    expect(calls).toBe(3)
  } finally { vi.unstubAllGlobals() }
})

it('does not carry an OMS password over to the community on the same origin', async () => {
  const h = await host(), { environment } = await h.create()
  const route = `environments/${environment}/resources`
  const fields = { type: 'website-account', name: 'Existing OMS', origin: 'http://192.168.77.10', username: 'test@example.invalid' }
  const created = await h.call('POST', route, { ...fields, revision: 2, password: secret })
  const resource = created.body.environments[0]!.resources![0]!.id
  const replaced = await h.call('PUT', `${route}/${resource}`, { ...fields, revision: 3, system: 'community' })
  expect(replaced).toMatchObject({ status: 400, body: { code: 'password_required' } })
  expect((await h.call('GET')).body).toMatchObject({ revision: 3, environments: [{ resources: [{ id: resource, system: 'oms' }] }, shared] })
})

it('copies and moves a database record without losing the credential or carrying Worker access', async () => {
  const h = await host(), { environment } = await h.create()
  let view = (await h.call('POST', 'environments', { revision: 2, name: 'Destination' })).body
  const destination = view.environments.find(env => env.name === 'Destination')!.id
  view = (await h.call('POST', `environments/${environment}/resources`, { revision: view.revision,
    type: 'postgresql', name: 'Readonly', host: 'db.example.invalid', database: 'sample', username: 'readonly',
    password: secret, allowWorker: true })).body
  const resource = view.environments.find(env => env.id === environment)!.resources![0]!.id
  const route = `environments/${environment}/records/${resource}/transfer`
  const copy = { revision: view.revision, destination, mode: 'copy' }
  expect((await h.call('POST', route, { ...copy, destination: environment })).status).toBe(400)
  const copied = await h.call('POST', route, copy)
  expect(copied.status).toBe(200)
  expect(JSON.stringify(copied.body)).not.toContain(secret)
  const duplicate = copied.body.environments.find(env => env.id === destination)!.resources![0]!
  expect(duplicate).toMatchObject({ name: 'Readonly', allowWorker: false })
  expect(duplicate.id).not.toBe(resource)
  await expect(h.remote.store.resourceCredentials(destination, duplicate.id, copied.body.revision, false)).resolves.toMatchObject({ password: secret })
  await expect(h.remote.store.resourceCredentials(destination, duplicate.id, copied.body.revision, true)).rejects.toMatchObject({ code: 'resource_not_allowed' })
  await expect(h.remote.store.resourceCredentials(environment, resource, copied.body.revision, true)).resolves.toMatchObject({ password: secret })
  expect((await h.call('POST', route, { ...copy, mode: 'move' })).status).toBe(409)
  const moved = await h.call('POST', route, { ...copy, revision: copied.body.revision, mode: 'move' })
  expect(moved).toMatchObject({ status: 200, body: { revision: copied.body.revision + 1 } })
  expect(moved.body.environments.find(env => env.id === environment)!.resources ?? []).toEqual([])
  expect(moved.body.environments.find(env => env.id === destination)!.resources).toMatchObject([
    { id: duplicate.id, allowWorker: false }, { id: resource, allowWorker: false },
  ])
  await expect(h.remote.store.resourceCredentials(destination, resource, moved.body.revision, false)).resolves.toMatchObject({ password: secret })
})
