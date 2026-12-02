// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { defaultConversationView, defaultTreeStyle } from '../src/client/trajectory-default.ts'
import { besideOf, loadBoardRailTasks, loadRailTasks, type RailResult, type RailTask } from '../src/client/task-rail-data.ts'
import { zh } from '../src/client/locales.ts'
import type { T } from '../src/client/text.ts'
import { orderStatement, trackOrder } from '../src/client/task-rail.tsx'

afterEach(() => { localStorage.clear(); vi.unstubAllGlobals() })

/** Answer one taskboard RPC the way the board does: a 200 whose envelope decides success. */
const board = (value: unknown): Response =>
  Response.json({ type: 'server-response', result: { ok: true, value } })

it('defaults absent preferences and preserves explicit choices and drafts', () => {
  expect(defaultTreeStyle()).toBe(true)
  expect(JSON.parse(localStorage.getItem('dsh.process-tree.v1')!).treeStyle).toBe('quiet')
  localStorage.setItem('dsh.process-tree.v1', '{"treeStyle":"code","custom":42}')
  expect(defaultTreeStyle()).toBe(false)
  expect(localStorage.getItem('dsh.process-tree.v1')).toBe('{"treeStyle":"code","custom":42}')
  localStorage.setItem('dsh.conversation.router', '{"draft":"keep"}')
  expect(defaultConversationView('router')).toBe(true)
  expect(JSON.parse(localStorage.getItem('dsh.conversation.router')!)).toEqual({ draft: 'keep', view: 'trajectory' })
  localStorage.setItem('dsh.conversation.router', '{"view":"chat","draft":"keep"}')
  expect(defaultConversationView('router')).toBe(false)
  expect(localStorage.getItem('dsh.conversation.router')).toBe('{"view":"chat","draft":"keep"}')
})

it('merges project snapshots and reports missing and truncated boards', async () => {
  const projects = ['a', 'b', 'c'].map(id => ({ id, key: id.toUpperCase() }))
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    const method = String(url).split('/taskboard/')[1]
    if (method === 'task.detail') return board({ relations: [] })
    const id = JSON.parse(String(options.body)).payload.projectId
    if (id === 'c') return new Response('', { status: 503 })
    return board(id === 'b'
      ? { tasks: [{ id: 'b1', identifier: 'B-1', title: 'Real B', status: 'blocked', projectId: 'b' }], tasksTruncated: true }
      : { projects, tasks: [{ id: 'a1', identifier: 'A-1', title: 'Real A', status: 'todo', projectId: 'a' }] })
  }))
  const result = await loadBoardRailTasks()
  expect(result.tasks.map(task => task.identifier)).toEqual(['B-1', 'A-1'])
  expect(result.projects).toBe(3)
  expect(result.unreadable).toEqual(['C'])
  expect(result.truncated).toEqual(['B'])
})

it('keeps the board own blocks edges, and says so only when there are any', async () => {
  // A-1 blocks A-2, A-2 blocks A-3: the board's own order, not the identifiers' natural order.
  const relations: Record<string, { sourceTaskId: string; targetTaskId: string; kind: string }[]> = {
    a1: [{ sourceTaskId: 'a1', targetTaskId: 'a2', kind: 'blocks' }],
    a2: [{ sourceTaskId: 'a2', targetTaskId: 'a3', kind: 'blocks' }],
    a3: [],
    a9: [],
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    const method = String(url).split('/taskboard/')[1]
    if (method === 'task.detail') {
      const taskId = JSON.parse(String(options.body)).payload.taskId
      return board({ relations: relations[taskId] ?? [] })
    }
    return board({ projects: [{ id: 'a', key: 'A' }], tasks: [
      { id: 'a3', identifier: 'A-3', title: 'Third', status: 'todo', projectId: 'a' },
      { id: 'a1', identifier: 'A-1', title: 'First', status: 'todo', projectId: 'a' },
      { id: 'a2', identifier: 'A-2', title: 'Second', status: 'todo', projectId: 'a' },
      { id: 'a9', identifier: 'A-9', title: 'Unrelated', status: 'todo', projectId: 'a' },
    ] })
  }))
  const result = await loadBoardRailTasks()
  expect(result.hasEdges).toBe(true)
  const byIdentifier = new Map(result.tasks.map(task => [task.identifier, task]))
  expect(byIdentifier.get('A-1')!.blocksIds).toEqual(['a2'])
  expect(byIdentifier.get('A-2')!.blockedByIds).toEqual(['a1'])
  expect(byIdentifier.get('A-2')!.blocksIds).toEqual(['a3'])
})

it('reports rows whose relations could not be read, instead of inventing that they wait on nothing', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const method = String(url).split('/taskboard/')[1]
    if (method === 'task.detail') return new Response('', { status: 500 })
    return board({ projects: [{ id: 'a', key: 'A' }], tasks: [
      { id: 'a1', identifier: 'A-1', title: 'First', status: 'todo', projectId: 'a' },
    ] })
  }))
  const result = await loadBoardRailTasks()
  expect(result.relationsUnread).toEqual(['A-1'])
  expect(result.hasEdges).toBe(false)
  expect(result.tasks[0]!.blockedByIds).toEqual([])
})

it('reads the Router own rail contract first, with no Taskboard at all', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url) === '/orchestrator/api/tasks/rail') {
      return Response.json({ at: '2026-12-01T00:00:00Z', order: 'rounds', tasks: [
        { id: 'worker:a', identifier: 'T-A', title: 'Published', status: 'in_progress', source: 'router',
          sessionId: 'session-a', workerId: 'a', blocksIds: [], blockedByIds: [] },
      ] })
    }
    throw new Error(`unexpected fetch ${String(url)}`)
  }))
  const result = await loadRailTasks()
  expect(result.source).toBe('router')
  expect(result.order).toBe('rounds')
  expect(result.tasks).toHaveLength(1)
  expect(result.tasks[0]).toMatchObject({ identifier: 'T-A', sessionId: 'session-a', workerId: 'a', status: 'in_progress' })
  expect(result.hasEdges).toBe(false)
})

it('falls back to the board when the Router route is absent, and reports both failures otherwise', async () => {
  // An older host has no `tasks/rail`: the mounted board is still the answer.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url) === '/orchestrator/api/tasks/rail') return new Response('', { status: 404 })
    return board({ projects: [{ id: 'a', key: 'A' }], tasks: [
      { id: 'a1', identifier: 'A-1', title: 'Real A', status: 'todo', projectId: 'a' }] })
  }))
  const fallback = await loadRailTasks()
  expect(fallback.source).toBe('taskboard')
  expect(fallback.tasks.map(task => task.identifier)).toEqual(['A-1'])

  // Neither answers: the track says why instead of looking empty.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
  const broken = await loadRailTasks()
  expect(broken.tasks).toEqual([])
  expect(broken.error).toContain('offline')
})

it('walks the iteration in dependency order, not in identifier order', () => {
  // Z-1 blocks A-1 blocks M-1. Sorted by identifier the track would start at A-1 and run its blocker last.
  const task = (identifier: string, blocksIds: string[], blockedByIds: string[], status = 'todo'): RailTask =>
    ({ identifier, id: identifier.toLowerCase(), title: identifier, status, blocksIds, blockedByIds })
  const walked = trackOrder([
    task('M-1', [], ['a-1']),
    task('A-1', ['m-1'], ['z-1']),
    task('Z-1', ['a-1'], []),
  ])
  expect(walked.open.map(item => item.identifier)).toEqual(['Z-1', 'A-1', 'M-1'])
  expect(walked.edged).toBe(2)
  // Nothing on this board is in progress, so there is no current step: the track must not invent one.
  expect(walked.now).toBeUndefined()
})

it('appends a row caught in a cycle instead of dropping its work', () => {
  const task = (identifier: string, blockedByIds: string[]): RailTask =>
    ({ identifier, id: identifier.toLowerCase(), title: identifier, status: 'todo', blocksIds: [], blockedByIds })
  const walked = trackOrder([task('X-1', ['y-1']), task('Y-1', ['x-1']), task('Z-1', [])])
  expect(walked.open.map(item => item.identifier)).toEqual(['Z-1', 'X-1', 'Y-1'])
})
it('reports a board reading beside a Router answer with no axis, and never folds it in', () => {
  const row = (identifier: string, blockedByIds: string[] = [], blocksIds: string[] = []): RailTask =>
    ({ identifier, id: identifier.toLowerCase(), title: identifier, status: 'todo', blocksIds, blockedByIds })
  const router: RailResult = { tasks: [row('a-1')], hasEdges: false, edgeSource: 'none' }
  const board: RailResult = { tasks: [row('x-1', [], ['y-1']), row('y-1', ['x-1'])], hasEdges: true, edgeSource: 'taskboard' }
  // The Router said nothing about what precedes what, so one board edge is a fact worth stating beside it.
  expect(besideOf(router, board)).toEqual({ source: 'taskboard', rows: 2, edges: 1 })
  // An answer that named rounds already has an axis to draw; a second source is not mentioned at all.
  expect(besideOf({ ...router, edgeSource: 'rounds', sequence: ['r1'] }, board)).toBeUndefined()
  // A board with no edges is not a second opinion, and an unreadable board is not a reading.
  expect(besideOf(router, { ...board, tasks: [row('x-1')], hasEdges: false })).toBeUndefined()
  expect(besideOf(router, { ...board, error: 'board down' })).toBeUndefined()
})
it('names the authority that ordered the board, and never calls a round order a status order', () => {
  const t = ((key: string, values?: Record<string, unknown>): string => {
    const pattern = (zh as Record<string, string>)[key] ?? key
    return values === undefined ? pattern
      : pattern.replace(/\{(\w+)\}/g, (_whole, name: string) => String(values[name] ?? `{${name}}`))
  }) as unknown as T
  const read = (patch: Partial<RailResult>): RailResult => ({ tasks: [], hasEdges: false, ...patch })
  // The contradiction a live instance printed: two round columns under a sentence claiming status order.
  expect(orderStatement(read({ edgeSource: 'rounds', sequence: ['r1', 'r2', 'r3'] }), 0, t))
    .toBe(zh.taskIteratorOrderByRounds.replace('{count}', '3'))
  // Real edges are named by their count when no run spoke.
  expect(orderStatement(read({ edgeSource: 'taskboard' }), 4, t)).toBe(zh.taskIteratorOrderByEdges.replace('{count}', '4'))
  // Neither authority spoke: status order, and only then.
  expect(orderStatement(read({ edgeSource: 'none' }), 0, t)).toBe(zh.taskIteratorOrderByStatus)
})