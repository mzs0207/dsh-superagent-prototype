import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startRuntime } from './fixtures/host.ts'
import { ManagedRemoteOps } from '../src/remote-ops/managed.ts'
import { compare, InspectionSchema } from '../src/remote-ops/inspections.ts'
import { parseFrequency, nextRun } from '../src/remote-ops/frequency.ts'

const dirs: string[] = [], services: ManagedRemoteOps[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'inspections-')); dirs.push(dir)
  const fingerprint = `SHA256:${'a'.repeat(43)}`
  const mock = { image: 'service:v1', state: 'running', truncated: false, logs: '', calls: 0 }
  const open = () => new ManagedRemoteOps(dir, { probe: async () => fingerprint, run: async (_, command) => {
    mock.calls++
    const stdout = command?.includes("'ps'") ? JSON.stringify({ Names: 'api', Image: mock.image, State: mock.state, Status: 'Up 1 hour' })
      : command?.includes("'logs'") ? mock.logs : command?.includes("'inspect'") ? '0 abc1234' : 'a'.repeat(64) + '  -'
    return { ok: true, exitCode: 0, signal: null, cancelled: false, timedOut: false, truncated: mock.truncated, durationMs: 1, stdout, stderr: '' }
  } })
  const remote = open()
  services.push(remote)
  const environment = (await remote.store.createEnvironment({ revision: 0, name: 'dev' })).environments[0]!.id
  const server = (await remote.store.createHost(environment, { revision: 1, name: 'dev', host: 'host', username: 'test', password: 'private' })).environments[0]!.hosts[0]!.id
  await remote.store.trustHost(environment, server, 2, fingerprint)
  return { remote, mock, plan: { environment, server, container: 'api', path: '/etc/app.conf' }, dir, signal: new AbortController().signal,
    reopen: async () => {
      await remote.stop()
      services.splice(services.indexOf(remote), 1)
      const restored = open()
      services.push(restored)
      return restored
    } }
}

it('repeats a saved read without storing shell text, logs or credentials; detects drift and partial data', async () => {
  const { remote, plan, mock, signal } = await setup()
  expect(InspectionSchema.safeParse({ ...plan, command: 'rm -rf /' }).success).toBe(false)
  const first = await remote.inspections.run(plan, signal)
  expect(first.ok).toBe(true)
  const template = await remote.inspections.save({ name: 'API', plan, revision: 3 }, signal)
  mock.image = 'service:v2'; mock.logs = 'ERROR password=private'
  const second = await remote.inspections.repeat(template.id, signal)
  expect(compare(first, second).filter(item => item.state === 'changed').map(item => item.field)).toEqual(expect.arrayContaining(['image', 'errors']))
  expect(second.ok).toBe(false)
  expect(JSON.stringify(second)).not.toContain('private')
  mock.truncated = true
  const partial = await remote.inspections.repeat(template.id, signal)
  expect(partial.ok).toBe(false)
  expect(compare(partial, partial).every(item => item.state === 'unknown')).toBe(true)
  const calls = mock.calls
  await remote.store.updateEnvironment(plan.environment, { revision: 3, name: 'production', production: true })
  await expect(remote.inspections.repeat(template.id, signal)).rejects.toMatchObject({ status: 409 })
  expect(mock.calls).toBe(calls)
})

it('offers only successful, fixed conversation checks as templates; invalidates them with their inventory', async () => {
  const { remote, mock, plan, signal } = await setup()
  mock.logs = 'ERROR private'
  await remote.inspections.conversation(plan, signal)
  expect(remote.inspections.recent(3)).toEqual([])
  mock.logs = 'INFO private'
  await remote.inspections.conversation(plan, signal)
  expect(remote.inspections.recent(3)).toEqual([plan])
  expect(remote.inspections.recent(4)).toEqual([])
  expect(await remote.inspections.list()).toEqual([])
})
it('alerts once per incident, clears after recovery, and does not replay missed intervals', async () => {
  const { remote, mock, plan, signal } = await setup()
  const sent: string[] = [], withdrawn: string[] = []
  remote.inspections.channel = () => ({ binding: 'owner', send: id => sent.push(id), withdraw: id => withdrawn.push(id) })
  const saved = await remote.inspections.save({ name: 'API', plan, revision: 3 }, signal)
  const schedule = { frequency: '30m', feishu: true }
  const now = Date.now(), period = 1_800_000
  await remote.inspections.schedule(saved.id, schedule, now)
  await remote.inspections.tick(now + period)
  expect(sent).toEqual([])
  mock.logs = 'ERROR'
  await Promise.all([remote.inspections.tick(now + 3 * period), remote.inspections.tick(now + 3 * period)])
  await remote.inspections.tick(now + 4 * period)
  expect(sent).toHaveLength(1)
  mock.logs = ''
  await remote.inspections.tick(now + 5 * period)
  expect(withdrawn).toEqual(sent)
  mock.logs = 'panic'
  await remote.inspections.tick(now + 6 * period)
  expect(new Set(sent).size).toBe(2)
  await remote.inspections.schedule(saved.id, null)
  const calls = mock.calls
  await remote.inspections.tick(now + 7 * period)
  expect(mock.calls).toBe(calls)
})

it('does not send an orphan notice when persisting the observation fails before commit', async () => {
  const { remote, mock, plan, signal, reopen } = await setup()
  const sent: string[] = []
  const route = () => ({ binding: 'owner', send: (id: string) => sent.push(id), withdraw: () => {} })
  remote.inspections.channel = route
  const saved = await remote.inspections.save({ name: 'API', plan, revision: 3 }, signal)
  const now = Date.now()
  await remote.inspections.schedule(saved.id, { frequency: '30m', feishu: true }, now)
  mock.logs = 'ERROR'
  const checks = remote.store.checks.bind(remote.store)
  vi.spyOn(remote.store, 'checks').mockImplementation((change, deliver) => checks(change && (items => {
    change(items)
    throw new Error('simulated pre-commit storage failure')
  }), deliver))
  await expect(remote.inspections.tick(now + 1_800_000)).rejects.toMatchObject({ code: 'storage_unavailable' })
  expect(sent).toEqual([])
  const restored = await reopen()
  restored.inspections.channel = route
  await restored.inspections.tick(now + 1_900_000)
  expect(sent).toEqual([(await restored.inspections.list())[0]!.schedule!.incident])
})

it.each(['before', 'after'] as const)('recovers a crash %s SQLite enqueue with one durable receipt and no second inspection', async boundary => {
  const { remote, mock, plan, signal, reopen } = await setup()
  const h = await startRuntime()
  try {
    const { store } = h.runtime, settings = store.settings(), source = settings.sources.feishu!
    store.saveSettings({ ...settings, sources: { ...settings.sources, feishu: {
      ...source, config: { ...source.config, notificationOpenId: 'ou_Operator' } } } })
    await h.runtime.settings.pause(true, 'panel')
    const channel = h.runtime.inspectionChannel()!
    const attempts: string[] = []
    remote.inspections.channel = () => ({ ...channel, send(id, text) {
      attempts.push(id)
      if (boundary === 'after') channel.send(id, text)
      throw new Error('simulated handoff interruption')
    } })
    const saved = await remote.inspections.save({ name: 'API', plan, revision: 3 }, signal)
    const now = Date.now()
    await remote.inspections.schedule(saved.id, { frequency: '30m', feishu: true }, now)
    mock.logs = 'ERROR'
    await expect(remote.inspections.tick(now + 1_800_000)).rejects.toThrow()
    expect(store.receipts.waiting()).toHaveLength(boundary === 'before' ? 0 : 1)
    const restored = await reopen(), calls = mock.calls
    const id = (await restored.inspections.list())[0]!.schedule!.incident
    expect(attempts).toEqual([id])
    restored.inspections.channel = () => ({ ...channel, send(id, text) { attempts.push(id); channel.send(id, text) } })
    await restored.inspections.tick(now + 1_860_000)
    expect(mock.calls).toBe(calls)
    expect(attempts).toEqual([id, id])
    expect(store.receipts.waiting()).toMatchObject([{ id, text: expect.stringContaining('API') }])
    await restored.inspections.tick(now + 3_600_000)
    expect(attempts).toHaveLength(2)
    await restored.inspections.schedule(saved.id, null)
    expect(store.receipts.waiting()).toEqual([])
  } finally { await h.stop() }
})

it('retains an unfinished withdrawal across deletion and restart', async () => {
  const { remote, mock, plan, signal, reopen } = await setup()
  const pending = new Set<string>()
  remote.inspections.channel = () => ({ binding: 'owner', send: id => pending.add(id), withdraw: () => { throw new Error('down') } })
  const saved = await remote.inspections.save({ name: 'API', plan, revision: 3 }, signal)
  const now = Date.now()
  await remote.inspections.schedule(saved.id, { frequency: '30m', feishu: true }, now)
  mock.logs = 'ERROR'
  await remote.inspections.tick(now + 1_800_000)
  await expect(remote.inspections.schedule(saved.id, null, now, true)).rejects.toThrow()
  expect(pending.size).toBe(1)
  const restored = await reopen()
  restored.inspections.channel = () => ({ binding: 'owner', send: id => pending.add(id), withdraw: id => pending.delete(id) })
  await restored.inspections.tick(now + 1_860_000)
  expect(pending.size).toBe(0)
  expect(await restored.inspections.list()).toEqual([])
})
it('parses interval and daily schedules without turning ambiguous input into a timer', () => {
  expect(parseFrequency('每隔30分钟检查一次生产环境是否存在异常重启')).toBe('30m')
  expect(parseFrequency('每天上午九点检查测试环境所有服务，只有异常时通知我')).toBe('09:00')
  expect(parseFrequency('每分钟')).toBeUndefined()
  expect(parseFrequency('每天 09:00 和每天 10:00')).toBeUndefined()
  const start = new Date(2026, 3, 4, 9).getTime()
  expect(nextRun('09:00', start)).toBe(new Date(2026, 3, 5, 9).getTime())
})
it('does not create a template on a stale revision, transport interruption or incomplete capture', async () => {
  const { remote, plan, mock, signal } = await setup()
  const save = { name: 'A', plan, revision: 3 }
  await expect(remote.inspections.save({ ...save, revision: 2 }, signal)).rejects.toMatchObject({ status: 409 })
  await expect(remote.inspections.save(save, AbortSignal.abort())).rejects.toThrow()
  expect(mock.calls).toBe(0)
  mock.truncated = true
  await expect(remote.inspections.save(save, signal)).rejects.toMatchObject({ status: 400 })
  expect(await remote.inspections.list()).toEqual([])
})
