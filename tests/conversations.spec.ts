import { join } from 'node:path'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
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

it('accounts for overlapping waits once, returns to the active tool and never publishes tool arguments', async () => {
  const id = 'overlap'
  await h.controller.create({ sessionId: id })
  const session = h.agents.get(id)!.session
  const send = (type: string, time: number, data: object) => h.ctx.emit('session/event', session as never,
    { type, time, seq: time, data: { turn: 1, ...data } } as never)
  const progress = async () => (await h.api('GET', `conversations/${id}/activity`)).body
  send('turn/start', 100, {})
  send('step/start', 110, { step: 1 })
  send('tool/call', 200, { name: 'bash', callId: 'cmd', arguments: '{"command":"pytest private.py"}' })
  send('tool/call', 240, { name: 'ask_user_question', callId: 'q', arguments: '{"question":"private"}' })
  send('approval/asked', 250, { id: 'a' })
  expect(await progress()).toMatchObject({ phase: 'approval', step: 1 })
  send('approval/decided', 270, { id: 'a' })
  expect(await progress()).toMatchObject({ phase: 'question' })
  send('tool/result', 280, { message: { toolCallId: 'q', content: [] } })
  expect(await progress()).toMatchObject({ phase: 'test' })
  send('tool/result', 310, { message: { toolCallId: 'cmd', content: [{ type: 'text', text: '1 passed private' }] } })
  send('turn/end', 320, { reason: { kind: 'completed' } })
  const result = await progress()
  expect(result).toMatchObject({ phase: 'completed', duration: 220, elapsed: { waiting: 40, tools: 70 }, checks: 'passed' })
  expect(JSON.stringify(result)).not.toContain('private')
})

it('separates repeated lookups from distinct reads, model retries and blocking job waits', async () => {
  const id = 'activity'
  await h.controller.create({ sessionId: id })
  const session = h.agents.get(id)!.session
  let seq = 0
  const send = (type: string, data: object) => h.ctx.emit('session/event', session as never,
    { type, seq: ++seq, time: Date.now(), data: { turn: 1, ...data } } as never)
  const progress = async () => (await h.api('GET', `conversations/${id}/activity`)).body
  send('turn/start', {})
  const read = (file: string) => {
    send('tool/call', { name: 'read', arguments: JSON.stringify({ file_path: file }), callId: file })
    send('tool/result', { message: { toolCallId: file, content: [] } })
  }
  read('a'); read('b'); read('c')
  expect((await progress()).diagnosis).toBeUndefined()
  read('c'); read('c')
  expect(await progress()).toMatchObject({ diagnosis: 'repeat' })
  send('llm/retry', {})
  expect(await progress()).toMatchObject({ phase: 'retry' })
  send('tool/call', { name: 'job_output', arguments: '{"wait":true}', callId: 'job' })
  const waiting = await progress()
  expect(waiting.phase).toBe('job')
  expect(waiting.diagnosis).toBeUndefined()
  send('turn/end', { reason: { kind: 'aborted' } })
  expect(await progress()).toMatchObject({ phase: 'interrupted' })
  send('turn/start', { turn: 2 })
  expect(await progress()).toMatchObject({ phase: 'preparing', step: 0, history: [] })
})
it('sorts by actual reported usage and isolates long model phases from human and job waits', async () => {
  const sessions = ['large', 'newer']
  Object.assign(h.controller, { list: async () => ({ items: sessions.map((sessionId, i) => ({ sessionId, updatedAt: 100 + i, running: true })) }) })
  for (const id of sessions) {
    await h.controller.create({ sessionId: id })
    const agent = h.agents.get(id)!
    const send = (type: string, data: object) => h.ctx.emit('session/event', agent.session as never,
      { type, time: Date.now() - 200_000, data: { turn: 1, ...data } } as never)
    send('turn/start', {})
    send('assistant/message', { usage: { totalTokens: id === 'large' ? 1000 : 12 } })
    send('step/start', { step: 2 })
    if (id === 'large') {
      send('todo/write', { todos: [{ status: 'completed' }, { status: 'pending' }] })
      h.ctx.emit('dsh-superagent/advisor-call', id, 1)
      send('approval/asked', { id: 'owner' })
    }
  }
  const rows = (await h.api('GET', 'conversations?order=tokens')).body.items
  expect(rows).toMatchObject([{ id: 'large', activity: { tokens: 1000, phase: 'approval', consultations: 1, tasks: { done: 1, total: 2 } } },
    { id: 'newer', activity: { diagnosis: 'slowModel' } }])
  expect((rows as { activity: object }[])[0]!.activity).not.toHaveProperty('diagnosis')
})
it('resumes only the exact idle checkpoint and fences interrupted writes during verification', async () => {
  const id = 'interrupted', start = Date.now()
  await h.controller.create({ sessionId: id })
  const agent = h.agents.get(id)!
  const journal = [
    { type: 'turn/start', seq: 1, time: start, data: { turn: 3 } },
    { type: 'tool/call', seq: 2, time: start + 10, data: { turn: 3, callId: 'db', name: 'remote_ops_resource_sql',
      arguments: JSON.stringify({ mode: 'write', sql: 'UPDATE business SET flag=true' }) } },
    { type: 'turn/end', seq: 3, time: start + 20, data: { turn: 3, reason: { kind: 'aborted' } } },
  ]
  Object.assign(agent.session, { snapshotEvents: () => journal })
  let guard!: (execution: { name: string; arguments: object }) => string | undefined
  Object.assign(agent.ctx.tools, { guard: (fn: typeof guard) => { guard = fn; return () => {} } })
  for (const event of journal) h.ctx.emit('session/event', agent.session as never, event as never)
  const resume = (turn: number) => h.api('POST', `conversations/${id}/checkpoint`, { turn, start, action: 'continue' })
  expect((await resume(2)).body).toEqual({ accepted: false })
  expect(agent.followup).not.toHaveBeenCalled()
  const responses = await Promise.all([resume(3), resume(3)])
  expect(responses.filter(item => item.body.accepted)).toHaveLength(1)
  expect(agent.followup).toHaveBeenCalledTimes(1)
  expect(guard({ name: 'remote_ops_resource_sql', arguments: { mode: 'write' } })).toBeTruthy()
  expect(guard({ name: 'remote_ops_resource_sql', arguments: { mode: 'read' } })).toBeUndefined()
  expect(guard({ name: 'edit', arguments: {} })).toBeTruthy()
  expect(guard({ name: 'bash', arguments: { command: 'git push' } })).toBeTruthy()
  expect(JSON.stringify(h.deliveries.mock.calls)).not.toContain('UPDATE business')
})

it('finishes a native continuation and releases its guard when SQLite refuses activity writes', async () => {
  const id = 'activity-failure'
  await h.controller.create({ sessionId: id })
  const agent = h.agents.get(id)!, session = new SessionStore(h.ctx).create(SessionId(id))
  Object.assign(agent, { session })
  let guarded = false
  Object.assign(agent.ctx.tools, { guard: () => { guarded = true; return () => { guarded = false } } })
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'offline' } } })
  const { store } = h.runtime
  const start = store.get(KV.sessions.activity(id))!.start
  expect((await h.api('POST', `conversations/${id}/checkpoint`, { turn: 1, start, action: 'continue' })).body.accepted).toBe(true)
  expect(guarded).toBe(true)
  store.db.exec(`CREATE TEMP TRIGGER fail_activity BEFORE INSERT ON kv
    WHEN NEW.key = '${KV.sessions.activity(id)}' BEGIN SELECT RAISE(ABORT, 'activity storage unavailable'); END`)
  const callId = ToolCallId('inspect'), step = { turn: 2, step: 1 }
  session.append('turn/start', { turn: 2 })
  session.append('step/start', step)
  session.append('assistant/message', { ...step, stream: [], message: createAssistantMessage({
    content: [{ type: 'tool-call', id: callId, name: 'edit', arguments: '{}' }], source: { provider: 'local', model: 'offline' },
  }) }, { surfaceOp: 'append' })
  session.append('tool/call', { ...step, callId, name: 'edit', arguments: '{}' })
  session.append('tool/result', { ...step, message: createToolResultMessage({
    callId, content: [{ type: 'text', text: 'done' }], isError: false,
  }) }, { surfaceOp: 'append' })
  expect((await h.api('GET', `conversations/${id}/activity`)).body).toMatchObject({ turn: 2, edits: 1 })
  session.append('step/end', step)
  const { seq } = session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  expect(guarded).toBe(false)
  expect(store.get(KV.sessions.result(id))).toMatchObject({ seq, outcome: 'completed', unread: true })
  expect((await h.api('GET', `conversations/${id}/activity`)).body).toBeNull()
  store.db.exec('DROP TRIGGER fail_activity')
  session.append('turn/start', { turn: 3 })
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  expect((await h.api('GET', `conversations/${id}/activity`)).body).toMatchObject({ turn: 3, phase: 'completed' })
})

it('dismisses an interrupted checkpoint without waking the original agent or clearing its result', async () => {
  const id = 'abandoned'
  await h.controller.create({ sessionId: id })
  const session = h.agents.get(id)!.session
  h.ctx.emit('session/event', session as never, { type: 'turn/start', seq: 2, time: 10, data: { turn: 1 } } as never)
  h.ctx.emit('session/event', session as never, { type: 'turn/end', seq: 3, time: 20, data: { turn: 1, reason: { kind: 'error' } } } as never)
  expect(await h.api('POST', `conversations/${id}/checkpoint`, { turn: 1, start: 10, action: 'dismiss' })).toMatchObject({ body: { accepted: true } })
  expect(h.runtime.store.get(KV.sessions.result(id))?.outcome).toBe('failed')
  expect(h.agents.get(id)!.followup).not.toHaveBeenCalled()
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
