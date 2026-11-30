import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { registerRemoteHttp } from '../src/remote-ops/http.ts'
import { ManagedRemoteOps } from '../src/remote-ops/managed.ts'
import { apply, Config } from '../src/remote-ops/index.ts'
import type { ProcessLimits, ProcessResult } from '../src/remote-ops/runner.ts'
import type { ProbeAddress, SshConnection } from '../src/remote-ops/managed-ssh.ts'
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
      port: 22, username: 'diagnostics', password: secret, projects: [{ id: 'community', directory: '/srv/community' }] })).body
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
    username: 'diagnostics', password: '', projects: [] })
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
it('uses UI-managed inventory and pinned password transport for the original read-only tools without leaking credentials', async () => {
  const h = await host(), created = await h.create()
  let value = await h.remote.inventory()
  expect(value.environments[0]).toMatchObject({ label: '开发环境V2', servers: [{ trusted: false }] })
  expect(JSON.stringify(value)).not.toContain(secret)
  await expect(h.remote.inspect({ environment: 'dev2', action: 'status' }, new AbortController().signal)).rejects.toThrow('verified')
  expect(h.run).not.toHaveBeenCalled()
  const probe = await h.remote.probe(created.environment, created.id, { revision: 2 }, new AbortController().signal)
  await h.remote.trust(created.environment, created.id, { revision: 2, token: probe.token })
  const result = await h.remote.inspect({ environment: 'dev2', project: 'community', action: 'status' }, new AbortController().signal)
  expect(result).toMatchObject({ ok: true, results: [{ server: created.id, project: 'community', stdout: 'fixture output' }] })
  expect(JSON.stringify(result)).not.toContain(secret)
  const run = h.run.mock.calls[0] as unknown as [unknown, string]
  expect(run[1]).toBe("cd '/srv/community' && 'docker' 'compose' 'ps' '--all' '--format' 'json'")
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
      id: environment, aliases: ['dev2'], servers: [{ id, trusted: true, projects: [{ id: 'community' }] }],
    }, { id: SHARED_ENVIRONMENT, shared: true, servers: [] }] })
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
  const worker = { id: 'worker-qa', session: { header: {} } }
  let ticketOpen = true
  const tools = new Map<string, (args: unknown, execution: unknown) => Promise<unknown>>()
  let dispose!: () => Promise<void>
  apply({ get: (key: string) => key === 'orchestrator' ? { allowsWorkerWrite: (agent: unknown) => ticketOpen && agent === worker } : undefined,
    on: () => () => {},
    tools: { register: (tool: { name: string; execute: (args: unknown, execution: unknown) => Promise<unknown> }) => {
      tools.set(tool.name, tool.execute); return () => tools.delete(tool.name)
    } },
    effect: (effect: () => () => Promise<void>) => { dispose = effect() } } as never, Config({ stateDir: join(h.dir, 'remote-ops') }))
  const signal = AbortSignal.timeout(5000)
  const run = (tool: string, args: unknown, agent = worker) => {
    const execute = tools.get(`remote_ops_resource_${tool}`)
    expect(execute, `${tool} tool is registered`).toBeDefined()
    return execute!(args, { agent, signal })
  }
  const idempotencyKey = '75e77d56-4d51-4dfa-93f6-519fcdb48652'
  const receipt = { claim_id: 'claim-7', version: 2, phone: '555-0101', design_token: 'test-design', secret_note: 'fixture note' }
  const login = { environment, resource, mode: 'api' }
  const body = JSON.stringify({ title: 'updated by the worker' })
  const write = { environment, resource, method: fixture.method, path: fixture.path, body, idempotencyKey }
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
    await expect(run('write', write, ordinary)).rejects.toThrow('Worker')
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
