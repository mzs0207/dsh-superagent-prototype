import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { startRuntime, feishu, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

it.each([
  ['POST', 'conversations'],
  ['POST', 'conversations/retired/messages'],
  ['POST', 'conversations/retired/stop'],
  ['GET', 'conversations/retired/history?before=0&through=0'],
  ['GET', 'conversations/retired/events'],
])('does not expose the former gateway operation %s %s', async (method, path) => {
  expect((await h.api(method, path, method === 'POST' ? {} : undefined)).status).toBe(404)
})

it('stops a worker through its ticket, including background work and the mandate', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('desktop-stop', 'Fix the regression'))
  const job = h.jobs.run(sessionId, 'build')
  const response = await h.api('POST', `tickets/${ticket.id}/stop`)
  expect(response.status).toBe(200)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(h.jobs.service.list(sessionId).find(item => item.id === job)?.status).toBe('killed')
  expect(h.agents.get(sessionId)?.status).toBe('idle')
})

it('lists desktop conversations with roles without leaking paths or arbitrary projections', async () => {
  Object.assign(h.controller, { list: async () => ({ items: [
    { sessionId: h.runtime.masterId, running: true, updatedAt: 20, projections: { values: { title: '调度', secret: 'private-token' } }, cwd: '/private' },
    { sessionId: 'normal', running: false, updatedAt: 10, projections: { values: { title: '<script>unsafe</script>' } } },
    { sessionId: 'child', origin: 'subagent', updatedAt: 5 },
  ] }) })
  const response = await h.api('GET', 'conversations?offset=0')
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({ items: [
    { id: h.runtime.masterId, kind: 'orchestrator', title: '调度', running: true },
    { id: 'normal', kind: 'conversation', title: '<script>unsafe</script>' },
  ], total: 2, next_offset: null })
  expect(JSON.stringify(response.body)).not.toMatch(/private|secret|cwd/)
})

it('finds running and unread results across workspaces before paging, and never confirms a newer result', async () => {
  const id = 'second-workspace'
  await h.controller.create({ sessionId: id })
  const items = [
    ...Array.from({ length: 21 }, (_, i) => ({ sessionId: `old-${i}`, running: false, updatedAt: 50 })),
    { sessionId: id, running: false, updatedAt: 10 },
    { sessionId: 'first-workspace', running: true, updatedAt: 20 },
    { sessionId: 'child', origin: 'subagent', running: true, updatedAt: 40 },
  ]
  Object.assign(h.controller, { list: async () => ({ items }) })
  const session = h.agents.get(id)!.session
  const finish = (seq: number, reason: object) => h.ctx.emit('session/event', session as never,
    { type: 'turn/end', seq, time: seq + 100, data: { turn: seq, reason } } as never)
  const list = (filter: string) => h.api('GET', `conversations?filter=${filter}`)
  const read = (seq: number, at = seq + 100) => h.api('POST', `conversations/${id}/read`, { seq, at })

  expect((await list('running')).body).toMatchObject({ items: [{ id: 'first-workspace', running: true }], total: 1 })
  expect((await list('unread')).body).toMatchObject({ items: [], total: 0 })
  finish(3, { kind: 'completed' })
  expect((await list('unread')).body).toMatchObject({
    items: [{ id, result: { seq: 3, at: 103, outcome: 'completed', unread: true } }], total: 1,
  })
  finish(7, { kind: 'error', error: { message: 'private provider details' } })
  expect((await read(3)).body).toEqual({ read: false })
  expect((await read(7, 106)).body).toEqual({ read: false })
  finish(8, { kind: 'aborted', reason: { kind: 'user' } })
  const unread = (await list('unread')).body
  expect(unread).toMatchObject({ items: [{ id, result: { seq: 7, outcome: 'failed', unread: true } }] })
  expect(JSON.stringify(unread)).not.toContain('private provider details')
  expect((await read(7)).body).toEqual({ read: true })
  expect((await list('unread')).body).toMatchObject({ items: [], total: 0 })
  const all = (await list('all')).body
  expect(all).toMatchObject({ total: 23, next_offset: 20 })
  expect((all.items as unknown[])[0]).toMatchObject({ id, result: { seq: 7, unread: false } })
  expect((await h.api('POST', `conversations/${id}/read`, { seq: 7, at: 107, extra: true })).status).toBe(400)
  const reopened = new Store(join(h.directory, 'orchestrator.sqlite'))
  try { expect(reopened.get(KV.sessions.result(id))).toMatchObject({ seq: 7, unread: false }) }
  finally { reopened.close() }
})

it('keeps a Worker requiring a person out of the execution filter', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('needs-review', 'Fix the regression'))
  Object.assign(h.controller, { list: async () => ({ items: [{ sessionId, running: true, updatedAt: 10 }] }) })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Missing reproduction details' })
  expect((await h.api('GET', 'conversations?filter=attention')).body).toMatchObject({
    items: [{ id: sessionId, needsAttention: true }], total: 1,
  })
  expect((await h.api('GET', 'conversations?filter=running')).body).toMatchObject({ items: [], total: 0 })
})

it('surfaces outstanding native questions without exposing their content', async () => {
  const question = { questions: [{ prompt: 'private question' }] }
  const projections = { values: { userQuestions: { active: [question] } } }
  Object.assign(h.controller, { list: async () => ({ items: [{ sessionId: 'normal', running: true, updatedAt: 10, projections }] }) })
  const response = await h.api('GET', 'conversations?filter=attention')
  expect(response.body).toMatchObject({ items: [{ id: 'normal', needsAttention: true }], total: 1 })
  expect(JSON.stringify(response.body)).not.toContain('private question')
  projections.values.userQuestions.active = []
  expect((await h.api('GET', 'conversations?filter=attention')).body).toMatchObject({ items: [], total: 0 })
  expect((await h.api('GET', 'conversations?filter=running')).body).toMatchObject({ items: [{ id: 'normal' }], total: 1 })
})

it('reads the originating Feishu request and saved report without resuming the worker', async () => {
  const request = `核查回归\n${'保留完整需求。'.repeat(100)}`
  const { sessionId, trigger } = await h.acceptedTicket(feishu('conversation-context', request))
  const path = `conversations/${sessionId}/feishu-task`
  expect(await h.api('GET', path)).toEqual({ status: 200, body: { request: trigger.text } })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: '已核查，缺少复现账号。', human_action: '可提供测试账号吗？' })
  h.agents.delete(sessionId)
  expect(await h.api('GET', path)).toEqual({ status: 200, body: { request: trigger.text,
    report: { state: 'blocked', summary: '已核查，缺少复现账号。', at: expect.any(String) }, question: '可提供测试账号吗？' } })
  expect(h.agents.has(sessionId)).toBe(false)
})

it('returns no Feishu details for regular, unknown, or other-source Worker sessions', async () => {
  const { sessionId, trigger } = await h.acceptedTicket(feishu('other-source-context', '非飞书正文'))
  h.runtime.store.triggers.save({ ...trigger, source: 'github' })
  for (const id of ['normal', 'worker-unknown', sessionId]) {
    expect(await h.api('GET', `conversations/${id}/feishu-task`)).toEqual({ status: 200, body: null })
  }
})
