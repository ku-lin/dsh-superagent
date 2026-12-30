import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host, session: string, task: string
const create = () => host.runTool(host.runtime.masterId, 'orchestrator_worker_create', {
  request_id: 'live-controls', title: 'test worker', text: 'begin', directory: host.directory,
})
beforeEach(async () => {
  host = await startRuntime()
  session = String((await create()).session)
  task = host.runtime.routerTasks!.read().find(row => row.sessionId === session)!.id
})
afterEach(async () => { await host.stop() })

const message = (args: object = {}) => host.runTool(host.runtime.masterId, 'orchestrator_worker_message', { session, text: 'update', ...args })

it('returns an asynchronous receipt for oversized waits, without resending or overriding notification preferences', async () => {
  const agent = host.agents.get(session)!
  const before = agent.inbox.nextStep.length
  const result = await message({ wait_seconds: 600 })
  expect(result).toMatchObject({ delivered: true, asynchronous: true, finished: false, acknowledgement: '已受理，结果稍后回流' })
  expect(agent.inbox.nextStep).toHaveLength(before + 1)
  expect(agent.cancel).not.toHaveBeenCalled()
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, notifyRouterOnWorkerDone: false } })
  expect(await message()).toMatchObject({ acknowledgement: '已受理，完成通知已关闭' })
})

it('limits inline waiting to one short opportunity per worker and turns timeout into a receipt', async () => {
  const start = performance.now()
  expect(await message({ wait_seconds: 2 })).toMatchObject({ asynchronous: true, finished: false })
  expect(performance.now() - start).toBeLessThan(2000)
  const retry = performance.now()
  expect(await message({ text: 'second', wait_seconds: 2 })).toMatchObject({ asynchronous: true, finished: false })
  expect(performance.now() - retry).toBeLessThan(500)
  expect(host.agents.get(session)!.cancel).not.toHaveBeenCalled()
})

it('ends repeated polling without a third read and resets on human steer, not time context', async () => {
  const agent = host.agents.get(host.runtime.masterId)!
  const events = [{ type: 'turn/start', seq: 0, data: { source: { kind: 'user' } } }]
  Object.assign((agent as unknown as { session: object }).session, { snapshotEvents: () => events })
  const concludeTurn = vi.fn()
  const execution = { signal: new AbortController().signal, concludeTurn }
  const tool = host.tools.get(host.runtime.masterId)!.get('orchestrator_worker_progress')!
  const peek = () => tool.execute({ session }, execution)
  const reads = vi.spyOn(host.runtime['progress'], 'readCompact')
  const guard = host.runtime.loopGuard!
  for (let i = 0; i < 3; ++i) {
    const callId = `progress-${i}`
    guard.observe(agent.id, { type: 'tool/call', data: { name: 'orchestrator_worker_progress', arguments: JSON.stringify({ session }), callId } })
    guard.observe(agent.id, { type: 'tool/result', data: { message: { toolCallId: callId, isError: false } } })
  }
  expect(guard.snapshot(agent.id).spent).toBe(0)
  expect(guard.snapshot(agent.id).actions).toHaveLength(3)
  expect(agent.cancel).not.toHaveBeenCalled()
  await peek(); await peek()
  events.push({ type: 'user/message', seq: 1, data: { source: { kind: 'time-context' } } })
  expect(await peek()).toMatchObject({ pollingStopped: true })
  expect(concludeTurn).toHaveBeenCalledOnce()
  expect(reads).toHaveBeenCalledTimes(2)
  events.push({ type: 'user/message', seq: 2, data: { source: { kind: 'user' } } })
  await peek()
  expect(reads).toHaveBeenCalledTimes(3)
  expect(concludeTurn).toHaveBeenCalledOnce()
})

it('steers current work without cancelling, preserving deferred input and reporting actual consumption by id', async () => {
  const agent = host.agents.get(session)!
  agent.inbox.nextTurn.length = 0 // the initial assignment has already been consumed
  const later = await message({ mode: 'queue', text: 'later' })
  expect(later).toMatchObject({ mode: 'queue', delivery: 'pending_next_turn', finished: false })
  const now = await message()
  expect(now).toMatchObject({ mode: 'steer', delivery: 'pending_next_step', finished: false, warning: expect.stringContaining('later') })
  expect(agent.inbox.nextStep.map(item => item.id)).toEqual([now.message_id])
  expect(agent.inbox.nextTurn.map(item => item.id)).toEqual([later.message_id])
  host.controller.resolveAgent.mockClear()
  const peek = (message_id: unknown) => host.runTool(host.runtime.masterId, 'orchestrator_worker_progress', { session, message_id })
  expect(await peek(now.message_id)).toMatchObject({ delivery: 'pending_next_step' })
  host.step(session)
  expect(await peek(now.message_id)).toMatchObject({ delivery: 'consumed' })
  expect(await peek(later.message_id)).toMatchObject({ delivery: 'pending_next_turn' })
  expect(host.controller.resolveAgent).not.toHaveBeenCalled()
  expect(agent.steer).toHaveBeenCalledOnce()
  expect(agent.cancel).not.toHaveBeenCalled()
})

it('does not mistake the old turn finishing for an answer to a deferred message', async () => {
  const agent = host.agents.get(session)!
  const events: unknown[] = []
  Object.assign((agent as unknown as { session: object }).session, { snapshotEvents: () => events })
  const sent = message({ mode: 'queue', wait_seconds: 1 })
  await vi.waitFor(() => expect(agent.inbox.nextTurn.at(-1)?.content[0]).toMatchObject({ text: 'update' }))
  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old answer' }] } } })
  agent.status = 'idle'
  const result = await sent
  expect(result).toMatchObject({ finished: false, delivery: 'pending_next_turn' })
  expect(result.reply).toBeUndefined()
})

it('auto queues for idle or unmanaged conversations and never escalates title-based delivery', async () => {
  const agent = host.agents.get(session)!
  agent.status = 'idle'
  expect(await message({ mode: 'auto' })).toMatchObject({ mode: 'queue', delivery: 'consumed' })
  await host.controller.create({ sessionId: 'human-test' })
  const human = host.agents.get('human-test')!
  human.status = 'running'
  const items = [{ sessionId: session, title: 'Managed' }, { sessionId: 'human-test', title: 'Human' }]
    .map(row => ({ ...row, running: true, agentAvailable: true }))
  host.controller.list.mockResolvedValue({ items })
  expect(await message({ session: 'human-test' })).toMatchObject({ mode: 'queue' })
  expect(await message({ session: undefined, title: 'Managed' })).toMatchObject({ mode: 'queue' })
  expect(agent.steer).not.toHaveBeenCalled()
  expect(human.steer).not.toHaveBeenCalled()
})

it('uses passive GET and tool reads, with no prompt, resolution, cancellation or wake', async () => {
  const agent = host.agents.get(session)!
  const before = host.deliveries.mock.calls.length
  host.controller.resolveAgent.mockClear()
  const read = await host.api('GET', `workers/${session}/progress`)
  expect(read.body).toMatchObject({ sideEffects: 'none', running: true, source: 'live_snapshot' })
  const peek = () => host.runTool(host.runtime.masterId, 'orchestrator_worker_progress', { session })
  expect(await peek()).toMatchObject({ tools: [], source: 'live_snapshot', liveActivityAgeMs: null })
  expect(await peek()).toMatchObject({ unchanged: true, tools: [] })
  expect(host.controller.resolveAgent).not.toHaveBeenCalled()
  expect(agent.cancel).not.toHaveBeenCalled()
  expect(host.deliveries).toHaveBeenCalledTimes(before)
})

it('keeps the old queue, inserts on next step, then cancels once and follows up', async () => {
  const agent = host.agents.get(session)!
  const send = (body: object) => host.api('POST', `tasks/${encodeURIComponent(task)}/message`, { text: 'more', ...body })
  expect((await send({ mode: 'invalid' })).status).toBe(400)
  expect((await send({ mode: 'interrupt', sessionId: 'wrong' })).status).toBe(409)
  expect((await send({})).body.delivery).toBe('queued')
  const pending = agent.inbox.nextTurn.slice()
  expect((await send({ mode: 'steer', sessionId: session })).body.delivery).toBe('steer')
  expect(agent.steer).toHaveBeenCalledTimes(1)
  expect(agent.cancel).not.toHaveBeenCalled()
  expect((await send({ mode: 'interrupt', sessionId: session })).body.delivery).toBe('interrupt')
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: true })
  expect(agent.inbox.nextTurn.slice(0, -1)).toEqual(pending)
  expect(agent.inbox.nextStep).toHaveLength(1)
})

it('exposes the controls to the Router, but refuses approximate or unowned interruption', async () => {
  const tool = (name: string, args: object) => host.runTool(host.runtime.masterId, `orchestrator_worker_${name}`, args)
  const agent = host.agents.get(session)!
  await host.controller.create({ sessionId: 'human-test' })
  for (const id of ['human-test', host.runtime.masterId]) {
    expect((await tool('interrupt', { session: id })).refused).toBeTruthy()
    expect((await tool('message', { session: id, text: 'no', mode: 'interrupt' })).refused).toBeTruthy()
  }
  expect((await tool('message', { title: 'test', mode: 'interrupt', text: 'no' })).refused).toBeTruthy()
  expect(await tool('message', { session, mode: 'steer', text: 'change' })).toMatchObject({ delivered: true, mode: 'steer' })
  expect(agent.steer).toHaveBeenCalledOnce()
  expect(await tool('interrupt', { session })).toMatchObject({ stopped: true })
  agent.status = 'idle'
  expect((await host.api('POST', `workers/${session}/interrupt`)).body.stopped).toBe(false)
  expect(agent.cancel).toHaveBeenCalledOnce()
})

it('deletes only on confirmation, persists the detached task and blocks stale launch replay', async () => {
  const archivedSessionIds: string[] = []
  const archiveSession = vi.fn(async (id: string) => { archivedSessionIds.push(id) })
  Object.assign(host.workspaceRegistry, { archivedSessionIds, archiveSession })
  expect((await host.api('DELETE', `sessions/${session}`)).status).toBe(400)
  expect(archiveSession).not.toHaveBeenCalled()
  expect((await host.api('DELETE', `sessions/${session}?confirm=true`)).body).toMatchObject({ archived: true, kind: 'worker' })
  expect(host.runtime.routerTasks!.get(task)?.sessionId).toBeUndefined()
  expect(host.runtime.routerTasks!.get(task)?.status).toBe('canceled')
  expect((await create()).refused).toMatch(/archived/)
  expect(host.runtime.routerTasks!.get(task)?.sessionId).toBeUndefined()
  expect((await host.api('POST', `workers/${session}/interrupt`)).status).toBe(409)
})
