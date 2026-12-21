import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { interruptedStart, scanRestart } from '../src/app/restart-scan.ts'
import { openRounds } from '../src/app/round-iterator.ts'

let h: Host, session: string, task: string, archived: string[], pinned: string[]
const tool = (name: string, args: object) => h.runTool(h.runtime.masterId, `orchestrator_${name}`, args)
const create = () => tool('worker_create', { request_id: 'sample', title: 'test', directory: h.directory, text: 'original goal' })
const manage = (op: string, handoff = 'continue testing') => tool('worker_lifecycle', { op, task, session, handoff })
const round = (op: string, params: object) => tool('round', { op, params: JSON.stringify(params) })
const eventsFor = (kind: string, cause = '') => [
  { seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: '唯一测试记录' }] } },
  { seq: 1, type: 'turn/start', data: { turn: 1 } },
  { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind, reason: { kind: cause } } } },
]
function terminal(kind = 'error', cause = '') {
  const agent = h.agents.get(session)!, events = eventsFor(kind, cause)
  agent.status = 'idle'; agent.inbox.nextTurn.length = 0
  Object.assign(agent, { runMaintenance: (job: (signal: AbortSignal) => Promise<void>) => job(new AbortController().signal) })
  Object.assign((agent as unknown as { session: object }).session, { snapshotEvents: () => events })
  h.controller.inspect.mockResolvedValue({ events: events as never[] })
  h.runtime.routerTasks!.touchSession(session, kind === 'completed' ? 'done' : kind === 'error' ? 'blocked' : 'in_progress')
  return agent
}
beforeEach(async () => {
  h = await startRuntime()
  h.runtime.routers!.register('r', 'p', h.runtime.masterId)
  session = String((await create()).session)
  task = h.runtime.routerTasks!.workerFor(session)!.id
  archived = []; pinned = []
  h.workspaceRegistry.get.mockImplementation(id => ({ id, path: id, sessionIds: [session] }))
  Object.assign(h.workspaceRegistry, { archivedSessionIds: archived, pinnedSessionIds: pinned,
    archiveSession: async (id: string) => { archived.push(id) }, unarchiveSession: async (id: string) => { archived.splice(archived.indexOf(id), 1) },
    pinSession: async (id: string) => { pinned.push(id) }, unpinSession: async (id: string) => { pinned.splice(pinned.indexOf(id), 1) } })
  h.ctx.reflect.provide('sessions', { flush: async () => true })
})
afterEach(async () => { await h.stop() })

it('replaces only Router input and protects even a human panel relay from retarget', async () => {
  const a = h.agents.get(session)!
  const send = (mode: string) => tool('worker_message', { session, mode, text: 'new goal' })
  expect(await send('steer')).toMatchObject({ delivered: true })
  expect(await send('retarget')).toMatchObject({ delivered: true })
  expect(a.inbox.nextStep).toHaveLength(0)
  expect(a.inbox.nextTurn).toHaveLength(1)
  expect(a.cancel).toHaveBeenCalledOnce()
  await h.api('POST', `tasks/${encodeURIComponent(task)}/message`, { text: 'human' })
  const before = a.inbox.nextTurn.slice()
  expect((await send('retarget')).refused).toMatch(/preserved/)
  expect(a.inbox.nextTurn).toEqual(before)
  expect(a.cancel).toHaveBeenCalledOnce()
})

it('pins, renames, shelves, finds and restores without losing the log or task', async () => {
  terminal()
  expect(await manage('rename', 'short name')).toMatchObject({ ok: true })
  expect(await manage('pin')).toMatchObject({ ok: true })
  expect(await manage('archive')).toHaveProperty('refused')
  expect(await manage('unpin')).toMatchObject({ ok: true })
  expect(await manage('shelve')).toMatchObject({ ok: true })
  expect(await manage('list')).toMatchObject({ candidates: [{ task, title: 'short name', archived: true }] })
  expect(await manage('restore')).toMatchObject({ ok: true })
  expect(h.runtime.routerTasks!.get(task)).toMatchObject({ status: 'blocked', sessionId: session })
  expect(archived).toEqual([])
})

it.each(['error', 'completed'])('archives only a verified %s log and leaves the Router summary intact', async kind => {
  const a = terminal(kind)
  const r = h.runtime.routers!, master = h.runtime.masterId
  h.runtime.knowledge!.checkpoint(r.read('r', master).receipt, [], 'preserve me')
  expect(await manage('archive')).toMatchObject({ removed: { archived: true } })
  expect(r.read('r', master).summary).toBe('preserve me')
  expect(h.runtime.knowledge!.search('p', '测试记录', 3)).toHaveLength(1)
  expect(a.cancel).not.toHaveBeenCalled()
  expect(h.runtime.routerTasks!.get(task)?.sessionId).toBeUndefined()
})

it('preserves task identity and round budget across replacement, refusing stale operations', async () => {
  const { run } = await round('open', { goal: 'validate', request_id: 'validate', rounds: [{ id: 'R1', title: 'test', acceptance: [{ id: 'proof', statement: 'tests pass' }] }] })
  expect(await round('start', { run, session })).toHaveProperty('round')
  terminal()
  const result = await manage('replace')
  expect(result).toMatchObject({ task, removed: { archived: true }, successor: expect.any(String) })
  expect(h.runtime.routerTasks!.read()).toMatchObject([{ id: task, sessionId: result.successor, status: 'in_progress' }])
  expect(openRounds(h.runtime.store, 'p')).toMatchObject([{ run, phase: 'active', attempts: 2, session: result.successor }])
  expect(await round('session_ended', { run, round: 'R1', session })).toHaveProperty('refused')
  expect(await create()).toHaveProperty('refused')
  expect(await manage('replace')).toHaveProperty('refused')
})

it('keeps the worker on cancellation, queue, incomplete logs, background jobs and creation failure', async () => {
  const pending = h.agents.get(session)!.inbox.nextTurn[0]!
  terminal('aborted', 'user'); h.runtime.routerTasks!.touchSession(session, 'blocked')
  expect(await manage('archive')).toHaveProperty('refused')
  const a = terminal(); a.inbox.nextTurn.push(pending)
  expect(await manage('archive')).toHaveProperty('refused')
  a.inbox.nextTurn.length = 0
  h.controller.inspect.mockResolvedValueOnce({ events: [] })
  expect(await manage('archive')).toHaveProperty('refused')
  h.controller.create.mockRejectedValueOnce(new Error('Host refused creation'))
  expect(await manage('replace')).toHaveProperty('refused')
  h.jobs.run(session)
  expect(await manage('archive')).toHaveProperty('refused')
  expect(archived).toEqual([])
  expect(h.runtime.routerTasks!.get(task)?.sessionId).toBe(session)
})

it('scans only eligible restart boundaries and sends at most once for a given turn', async () => {
  const { runtime: rt } = h, watch = vi.fn()
  const scan = () => scanRestart({ ctx: h.ctx, board: rt.routerTasks!, routers: rt.routers!, store: rt.store, master: rt.masterId,
    sessions: rt.sessions, held: () => false, watch, retire: vi.fn() })
  for (const kind of ['completed', 'aborted', 'error', 'blocked']) {
    terminal(kind, 'user'); rt.routerTasks!.touchSession(session)
    expect((await scan()).resumed).toBe(0)
  }
  const a = terminal('aborted', 'disposed')
  a.status = 'running'; expect((await scan()).resumed).toBe(0)
  a.status = 'idle'; archived.push(session); expect((await scan()).resumed).toBe(0)
  archived.pop(); expect((await scan()).resumed).toBe(1)
  terminal('aborted', 'disposed'); expect((await scan()).resumed).toBe(0)
  expect(watch).toHaveBeenCalledOnce()
  expect(interruptedStart(eventsFor('interrupted'))).toBe(1)
  expect(interruptedStart(eventsFor('interrupted').slice(0, 2), true)).toBe(1)
  expect(interruptedStart(eventsFor('interrupted').slice(0, 2))).toBeUndefined()
})

it('rechecks cold crash evidence after resolution, and skips live children and module refusals', async () => {
  const { runtime: rt } = h, watch = vi.fn()
  const scan = () => scanRestart({ ctx: h.ctx, board: rt.routerTasks!, routers: rt.routers!, store: rt.store, master: rt.masterId,
    sessions: rt.sessions, held: () => false, watch, retire: vi.fn() })
  const a = terminal('interrupted')
  vi.spyOn(rt.sessions, 'canResumeWorkspace').mockResolvedValueOnce(false)
  expect((await scan()).resumed).toBe(0)
  const child = h.subagents.spawn(session)
  expect((await scan()).resumed).toBe(0)
  h.agents.delete(child)
  for (const end of ['completed', 'interrupted']) {
    h.agents.delete(session)
    h.controller.inspect.mockResolvedValue({ events: eventsFor('interrupted').slice(0, 2) as never[] })
    h.controller.resolveAgent.mockImplementationOnce(async id => {
      h.agents.set(session, a)
      Object.assign((a as unknown as { session: object }).session, { snapshotEvents: () => eventsFor(end) })
      return h.resolveDefault(id)
    })
    expect((await scan()).resumed).toBe(end === 'completed' ? 0 : 1)
  }
  expect(watch).toHaveBeenCalledOnce()
})

it('binds two rounds in two calls, preserving attempts on replay and requiring acceptance before completion', async () => {
  terminal('completed'); h.runtime.routerTasks!.touchSession(session, 'todo')
  const spec = { goal: 'validate', request_id: 'pair', session, rounds: ['A', 'B'].map(id => ({ id, title: id, acceptance: [{ id: 'check', statement: 'verified' }] })) }
  expect(await round('open', { ...spec, session: 'foreign' })).toHaveProperty('refused')
  const { run } = await round('open', spec)
  expect(await round('open', spec)).toMatchObject({ replayed: true })
  expect(openRounds(h.runtime.store, 'p')).toMatchObject([{ run, attempts: 1, session }])
  expect(await manage('complete')).toHaveProperty('refused')
  const verdict = { run, judge: 'router', results: [{ condition: 'check', status: 'pass', evidence: 'passed local checks' }] }
  expect(await round('judge', { ...verdict, round: 'A', next_session: session })).toMatchObject({ accepted: true })
  expect(openRounds(h.runtime.store, 'p')).toMatchObject([{ round: 'B', phase: 'active', attempts: 1, session }])
  expect(await round('judge', { ...verdict, round: 'B' })).toMatchObject({ accepted: true })
  expect(await manage('complete', 'accepted both checks')).toMatchObject({ status: 'done' })
  expect(await tool('worker_lifecycle', { op: 'list', status: 'blocked' })).toMatchObject({ candidates: [] })
  expect(await tool('worker_lifecycle', { op: 'list', status: 'done' })).toMatchObject({ candidates: [{ task, session }] })
  expect(archived).toEqual([])
})
