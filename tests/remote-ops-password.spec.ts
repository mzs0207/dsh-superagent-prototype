/** These SSH servers bind only an ephemeral loopback port; no user host or credential is read. */
import { Server, utils, type Connection } from 'ssh2'
import { createServer } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { bindAuthenticator } from './fixtures/production-totp.ts'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertObjectJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply, Config } from '../src/remote-ops/index.ts'
import { ManagedRemoteOps } from '../src/remote-ops/managed.ts'
import { ManagedStore } from '../src/remote-ops/managed-store.ts'
import { hostFingerprint, probeHostKey, runManagedSsh } from '../src/remote-ops/managed-ssh.ts'

const disposals: (() => Promise<void>)[] = []
afterEach(async () => { await Promise.all(disposals.splice(0).map(stop => stop())) })
const limits = { timeoutMs: 2500, maxOutputBytes: 128 }
const signal = () => new AbortController().signal
const secret = '  local-test-password-only $;&\'  '
async function sshServer(options: { failAuth?: boolean; hang?: boolean; output?: string; code?: number; publicKey?: string } = {}) {
  // ssh2's Ed25519 generator can strip leading zero bytes from its own public key.
  const key = utils.generateKeyPairSync('ecdsa', { bits: 256 }), parsed = utils.parseKey(key.private)
  if (parsed instanceof Error) throw parsed
  const identity = options.publicKey ? utils.parseKey(options.publicKey) : undefined
  if (identity instanceof Error) throw identity
  const connections = new Set<Connection>(), passwords: string[] = [], commands: string[] = []
  const server = new Server({ hostKeys: [key.private] }, client => {
    connections.add(client)
    client.on('error', () => {})
    client.on('close', () => connections.delete(client))
    client.on('authentication', context => {
      if (context.method === 'password') passwords.push(context.password)
      if (!options.failAuth && context.method === 'password' && context.username === 'diagnostics' && context.password === secret) context.accept()
      else if (identity && context.method === 'publickey' && context.username === 'diagnostics'
        && identity.getPublicSSH().equals(context.key.data)
        && (!context.signature || (context.blob && identity.verify(context.blob, context.signature, context.hashAlgo)))) context.accept()
      else context.reject([options.publicKey ? 'publickey' : 'password'])
    })
    client.on('ready', () => client.on('session', accept => {
      const session = accept()
      session.on('exec', (acceptCommand, _reject, info) => {
        commands.push(info.command)
        const stream = acceptCommand()
        if (options.hang) return
        stream.write(options.output ?? 'healthy\n')
        stream.stderr.write('fixture stderr\n')
        stream.exit(options.code ?? 0); stream.end()
      })
    }))
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  disposals.push(async () => { for (const client of connections) client.end(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local test address')
  return { host: '127.0.0.1', port: address.port, username: 'diagnostics', password: secret,
    fingerprint: hostFingerprint(parsed.getPublicSSH()), passwords, commands, connections }
}

it('obtains a host fingerprint without sending any password or authenticating', async () => {
  const local = await sshServer()
  expect(await probeHostKey(local, signal(), limits)).toBe(local.fingerprint)
  expect(local.passwords).toEqual([]); expect(local.commands).toEqual([])
})
it('authenticates only by password and executes no command for a connection test', async () => {
  const local = await sshServer()
  expect(await runManagedSsh(local, undefined, signal(), limits)).toMatchObject({ ok: true, exitCode: 0 })
  expect(local.passwords).toEqual([secret]); expect(local.commands).toEqual([])
})
it('rejects a changed host key before sending the password', async () => {
  const local = await sshServer()
  const value = await runManagedSsh({ ...local, fingerprint: `SHA256:${'A'.repeat(43)}` }, undefined, signal(), limits)
  expect(value).toMatchObject({ ok: false }); expect(value.error).toContain('host key')
  expect(local.passwords).toEqual([])
})
it('authenticates with a saved encrypted private key only after a verified host fingerprint', async () => {
  const passphrase = ' fixture private key passphrase '
  const key = utils.generateKeyPairSync('ecdsa', { bits: 256, passphrase, cipher: 'aes256-ctr', rounds: 16 })
  const local = await sshServer({ publicKey: key.public })
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-key-'))
  const remote = new ManagedRemoteOps(directory)
  disposals.push(async () => { await remote.stop(); await rm(directory, { recursive: true, force: true }) })
  const initial = await remote.store.createEnvironment({ revision: 0, name: 'Fixture' })
  const environment = initial.environments[0]!.id
  const fields = { revision: initial.revision, name: 'Key host', host: local.host, port: local.port, username: local.username,
    auth: 'private-key', privateKey: key.private, passphrase } as const
  await expect(remote.store.createHost(environment, { ...fields, passphrase: 'wrong' })).rejects.toMatchObject({ code: 'invalid_private_key' })
  const saved = await remote.store.createHost(environment, fields)
  const host = saved.environments[0]!.hosts[0]!
  expect(host).toMatchObject({ auth: 'private-key', hasPassword: false })
  expect(JSON.stringify(saved)).not.toMatch(/BEGIN OPENSSH|fixture private key passphrase|ciphertext/)
  expect(await readFile(join(directory, 'state.json'), 'utf8')).not.toMatch(/BEGIN OPENSSH|fixture private key passphrase/)
  await expect(remote.test(environment, host.id, { revision: saved.revision }, signal())).rejects.toMatchObject({ code: 'remote/untrusted' })
  const probe = await remote.probe(environment, host.id, { revision: saved.revision }, signal())
  const trusted = await remote.trust(environment, host.id, { revision: saved.revision, token: probe.token })
  expect(await remote.test(environment, host.id, { revision: trusted.revision }, signal())).toMatchObject({ ok: true })
  expect(local.commands).toEqual([])
  expect(await remote.inspect({ environment, server: host.id, action: 'containers' }, signal())).toMatchObject({ ok: true })
  expect(local.commands).toHaveLength(1)
  expect(local.passwords).toEqual([])
  const exported = await remote.store.exportCatalog()
  expect(exported.environments[0]!.hosts[0]).toMatchObject({ auth: 'private-key' })
  expect(JSON.stringify(exported)).not.toMatch(/privateKey|passphrase|hostKeyFingerprint|ciphertext/)
  const imported = new ManagedStore(join(directory, 'imported'))
  const preview = await imported.previewImport(JSON.parse(JSON.stringify(exported)))
  expect(preview).toMatchObject({ passwords: [], privateKeys: [{ id: host.id }] })
  await expect(imported.importCatalog(exported, preview.revision, {})).rejects.toMatchObject({ code: 'private_key_required' })
  const restored = await imported.importCatalog(exported, preview.revision, {}, { [host.id]: { privateKey: key.private, passphrase } })
  expect(restored.environments.find(item => item.id === environment)?.hosts[0])
    .toMatchObject({ id: host.id, auth: 'private-key', hostKeyFingerprint: null })
  const destination = trusted.environments.find(item => item.shared)!.id
  const copied = await remote.store.transferRecord(environment, host.id, { revision: trusted.revision, destination, mode: 'copy' })
  const duplicate = copied.environments.find(item => item.shared)!.hosts[0]!
  expect(duplicate.id).not.toBe(host.id)
  expect(await remote.test(destination, duplicate.id, { revision: copied.revision }, signal())).toMatchObject({ ok: true })
})
it('runs one exact SSH command on the selected development or test host, with the real exit status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-exec-'))
  const store = new ManagedStore(directory)
  disposals.push(async () => { await store.close(); await rm(directory, { recursive: true, force: true }) })
  const dev = await sshServer({ output: 'inside\n' }), test = await sshServer({ code: 7 })
  async function save(name: string, local: typeof dev) {
    const created = await store.createEnvironment({ revision: (await store.view()).revision, name, aliases: [name.slice(-4)] })
    const environment = created.environments.find(item => item.name === name)!.id
    const saved = await store.createHost(environment, { revision: created.revision, name: 'app', host: local.host,
      port: local.port, username: local.username, password: secret })
    const host = saved.environments.find(item => item.id === environment)!.hosts[0]!.id
    await store.trustHost(environment, host, saved.revision, local.fingerprint)
    return { environment, host }
  }
  const first = await save('2.0版本开发环境', dev), second = await save('2.0测试环境', test)
  const tools = new Map<string, ToolDefinition>()
  const worker = { id: 'worker-ssh', session: { header: {} } }
  let dispose!: () => Promise<void>
  apply({ get: (name: string) => name === 'orchestrator' ? { allowsWorkerWrite: (agent: unknown) => agent === worker } : undefined,
    on: () => () => {}, effect: (start: () => typeof dispose) => { dispose = start() },
    tools: { register: (tool: ToolDefinition) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  } as never, Config({ stateDir: directory, nonProductionSshCommands: true, productionSshQueries: true }))
  try {
    const agent = { id: 'ordinary', session: { header: {} } }
    const call = (name: string, args: object, caller = agent) => tools.get(name)!.execute(args, { agent: caller, signal: signal() } as never)
    const inventory = await call('remote_ops_inventory', {})
    expect(inventory).toMatchObject({ environments: expect.arrayContaining([first, second].map(target => expect.objectContaining({
      id: target.environment, servers: [expect.objectContaining({ id: target.host, canExec: true })],
    }))) })
    const tool = 'remote_ops_resource_exec'
    assertObjectJsonSchema(tools.get(tool)!.parameters)
    const command = `set -e\ndocker exec app sh -c 'printf "%s" "$PWD" | head -1'`
    const output = await call(tool, { ...first, environment: '开发环境', command })
    expect(output).toMatchObject({ ...first, ok: true, readOnly: false, stdout: 'inside\n', exitCode: 0 })
    expect(JSON.stringify(output)).not.toContain(secret)
    const compose = 'docker compose -f compose.test.yml ps'
    expect(await call(tool, { ...second, command: compose }, worker)).toMatchObject({
      ...second, ok: false, exitCode: 7, stderr: 'fixture stderr\n', error: expect.stringContaining('7'),
    })
    // The same tool instance must follow a cutover, even if its previous inventory is still in the conversation.
    const created = await store.createEnvironment({ revision: (await store.view()).revision, name: 'green', production: true })
    const destination = created.environments.find(item => item.name === 'green')!.id
    const moved = await store.transferRecord(first.environment, first.host, { revision: created.revision, destination, mode: 'move' })
    const next = { environment: destination, host: first.host, command: 'pwd' }
    const query = 'remote_ops_resource_query'
    assertObjectJsonSchema(tools.get(query)!.parameters)
    await expect(call(tool, { ...first, command })).rejects.toMatchObject({ code: 'resource_not_found' })
    await expect(call(tool, next, worker)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect(await call('remote_ops_inventory', {})).toMatchObject({ environments: expect.arrayContaining([
      expect.objectContaining({ id: destination, servers: [expect.objectContaining({ canQuery: true, canExec: false })] }),
    ]) })
    await expect(call(query, { ...next, command: 'docker exec app sh -c \"ls\"' }, worker)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    await expect(call(query, { ...next, command: 'docker restart app' })).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect(dev.passwords).toHaveLength(1)
    const read = await call(query, { ...next, command: 'docker exec app tail -n 10 /app/server.log | grep -F ready' }, worker)
    expect(read).toMatchObject({ ok: true, readOnly: true, stdout: 'inside\n', host: first.host, environment: destination })
    expect(JSON.stringify(read)).not.toContain(secret)
    const unmarked = await store.updateEnvironment(destination, { revision: moved.revision, name: '2.0 生产环境', production: false })
    await expect(call(query, next)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect(await call(tool, { ...next, environment: '2.0 生产环境' }, worker)).toMatchObject({ ok: true, host: first.host })
    await store.updateEnvironment(destination, { revision: unmarked.revision, name: '开发', production: true })
    await expect(call(tool, next)).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect(await call(query, { ...next, command: 'ls -la /app' })).toMatchObject({ ok: true, readOnly: true })
    expect(dev.commands).toEqual([command, expect.stringMatching(/docker.*exec.*app.*tail.*server\.log.*\|.*grep.*ready/),
      'pwd', expect.stringMatching(/ls.*-la.*\/app/)])
    expect(test.commands).toEqual([compose])
  } finally { await dispose() }
})

it.each(['native', 'mobile'])('consumes a production SSH confirmation once even when calls race or the remote exits unsuccessfully (%s)', async client => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-write-'))
  const local = await sshServer({ code: 7 }), store = new ManagedStore(directory)
  disposals.push(async () => { await store.close(); await rm(directory, { recursive: true, force: true }) })
  const created = await store.createEnvironment({ revision: 0, name: 'blue', production: true })
  const environment = created.environments[0]!.id
  const saved = await store.createHost(environment, { revision: 1, name: 'app', host: local.host, port: local.port,
    username: local.username, password: secret })
  const host = saved.environments[0]!.hosts[0]!.id
  await store.trustHost(environment, host, saved.revision, local.fingerprint)
  const { app } = await bindAuthenticator(store)
  const events: object[] = []
  const agent = { id: 'owner', session: { header: {}, get seq() { return events.length },
    isOwnSeq: () => true, eventAt: (i: number) => events[i] } }
  const prompt = (text: string) => events.push({ type: 'turn/start' }, { type: 'user/message', time: Date.now(), data: {
    id: `message-${events.length}`, source: { kind: 'user', rpcId: client === 'mobile'
      ? `mobile-prompt-randomUUID-${crypto.randomUUID()}` : 'native' }, content: [{ type: 'text', text }] } })
  let dispose!: () => Promise<void>, tool!: ToolDefinition
  apply({ get: () => undefined, on: () => () => {}, effect: (start: () => typeof dispose) => { dispose = start() },
    tools: { register: (definition: ToolDefinition) => {
      if (definition.name === 'remote_ops_resource_ssh_write') tool = definition
      return () => {}
    } },
  } as never, Config({ stateDir: directory, productionSshWrites: true }))
  try {
    assertObjectJsonSchema(tool.parameters)
    const command = 'docker restart app'
    const call = (args: object) => tool.execute({ environment, host, command, ...args }, { agent, signal: signal() } as never)
    prompt('重启应用')
    const first = await call({ mode: 'plan' }) as { planId: string; confirmation: string }
    let plan = await call({ mode: 'plan' }) as typeof first
    expect(local.passwords).toEqual([])
    vi.useFakeTimers({ toFake: ['Date'] })
    const code = app.generate()
    prompt(`执行 ${first.planId} ${code}`)
    await expect(call({ mode: 'execute', planId: first.planId })).rejects.toMatchObject({ code: 'resource_not_allowed' })
    const execute = () => call({ mode: 'execute', planId: plan.planId })
    for (const token of ['', '12345', '1234567', code === '000000' ? '111111' : '000000']) {
      prompt(`执行 ${plan.planId} ${token}`)
      await expect(execute()).rejects.toMatchObject({ code: 'resource_not_allowed' })
    }
    prompt(`执行 ${plan.planId} ${code}`)
    vi.setSystemTime(Date.now() + 31_000)
    await expect(execute()).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect(local.passwords).toEqual([])
    if (client === 'mobile') {
      prompt('重新准备')
      plan = await call({ mode: 'plan' }) as typeof plan
      events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: plan.confirmation }] } } }, { type: 'turn/end' })
      prompt(app.generate())
    } else prompt(`执行 ${plan.planId} ${app.generate()}`)
    const results = await Promise.allSettled([execute(), execute()])
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'fulfilled', value: expect.objectContaining({ exitCode: 7, readOnly: false, ok: false }) }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'resource_not_allowed' }) }),
    ]))
    await expect(execute()).rejects.toMatchObject({ code: 'resource_not_allowed' })
    expect(local.commands).toEqual([command])
    expect(local.passwords).toHaveLength(1)
  } finally { vi.useRealTimers(); await dispose() }
})

it('does not dispatch if production approval is withdrawn while authenticating', async () => {
  const local = await sshServer()
  await expect(runManagedSsh(local, 'docker restart app', signal(), limits, async () => {
    expect(local.passwords).toHaveLength(1)
    throw new Error('approval expired')
  })).rejects.toThrow('approval expired')
  expect(local.commands).toEqual([])
})

it('returns fixed authentication failure text without the secret or server protocol details', async () => {
  const local = await sshServer({ failAuth: true })
  const value = await runManagedSsh(local, undefined, signal(), limits)
  expect(value).toMatchObject({ ok: false, error: 'SSH password authentication failed' })
  expect(JSON.stringify(value)).not.toContain(secret)
})
it('preserves remote exit status and bounds combined output while draining', async () => {
  const local = await sshServer({ output: 'x'.repeat(4096), code: 7 })
  const value = await runManagedSsh(local, "'docker' 'ps'", signal(), limits)
  expect(value).toMatchObject({ ok: false, exitCode: 7, truncated: true })
  expect(Buffer.byteLength(value.stdout) + Buffer.byteLength(value.stderr)).toBe(128)
  expect(local.commands).toEqual(["'docker' 'ps'"])
})
it('terminates timed-out commands and fully closes the connection', async () => {
  const local = await sshServer({ hang: true })
  const value = await runManagedSsh(local, "'docker' 'ps'", signal(), { ...limits, timeoutMs: 300 })
  expect(value).toMatchObject({ ok: false, timedOut: true })
  expect(value.durationMs).toBeLessThan(2000)
})
it('cancels an already dispatched command without a remote exit or a second dispatch', async () => {
  const local = await sshServer({ hang: true }), ctl = new AbortController()
  const work = runManagedSsh(local, 'fixture-command', ctl.signal, limits)
  await vi.waitFor(() => expect(local.commands).toEqual(['fixture-command']))
  ctl.abort()
  await expect(work).resolves.toMatchObject({ ok: false, commandState: 'unknown', cancelled: true, timedOut: false })
  await vi.waitFor(() => expect(local.connections.size).toBe(0))
  expect(local.commands).toEqual(['fixture-command'])
})

it('cancels an active SSH connection and refuses already cancelled work', async () => {
  const local = await sshServer({ hang: true }), controller = new AbortController()
  const work = runManagedSsh(local, 'fixture-only', controller.signal, limits)
  controller.abort()
  expect(await work).toMatchObject({ ok: false, cancelled: true })
  await expect(runManagedSsh(local, undefined, controller.signal, limits)).rejects.toThrow()
  await expect(probeHostKey(local, controller.signal, limits)).rejects.toThrow()
})
it('times out fingerprint acquisition on a non-SSH loopback socket', async () => {
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  disposals.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local test address')
  await expect(probeHostKey({ host: '127.0.0.1', port: address.port }, signal(), { ...limits, timeoutMs: 80 })).rejects.toThrow('timed out')
})
