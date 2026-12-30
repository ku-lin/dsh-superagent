/**
 * The Router's own task board: `GET tasks` stays available with no Taskboard, a mounted board is optional enrichment,
 * writes are idempotent, and the rail contract names where its order came from.
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { RouterTasks, TaskBoard, ticketTaskStatus } from '../src/app/router-tasks.ts'
import { TaskboardReader } from '../src/app/tasks.ts'
import type { Ticket } from '../src/core/index.ts'

let dir = ''
let store: Store
let published = 0
let tasks: RouterTasks

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-superagent-router-tasks-'))
  store = new Store(join(dir, 'orchestrator.sqlite'))
  published = 0
  tasks = new RouterTasks(store, () => { published += 1 })
})
afterEach(() => { try { store.db.close() } catch { /* the store may already be closed */ } rmSync(dir, { recursive: true, force: true }) })

const missingBoard = () => new TaskboardReader(() => join(dir, 'missing.sqlite'), 0, () => 1_000)
const seededBoard = () => {
  const path = join(dir, 'taskboard.sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec(`create table projects (id text primary key, key text not null unique, name text not null);
      create table tasks (id text primary key, project_id text not null, identifier text not null unique, title text not null,
        status text not null, priority text not null, archived_at integer, updated_at integer not null);
      insert into projects values ('p1','ARK','ark');
      insert into tasks values ('t1','p1','ARK-1','board task','in_progress','high',null,900);`)
  } finally { db.close() }
  return new TaskboardReader(() => path, 0, () => 1_000)
}

const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({
  id: 'ticket-1', title: 'Fix the parser', decisionId: 'd1', mandate: { strength: 'strong' } as never,
  channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z', origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
  ...overrides,
} as Ticket)

describe('Router-owned tasks', () => {
  it('answers available even with no Taskboard database, carrying the session a worker was published to', () => {
    expect(existsSync(join(dir, 'missing.sqlite'))).toBe(false)
    tasks.upsertWorker({ workerId: 'req-1', title: 'Ship it', sessionId: 'session-worker-1' })
    const view = new TaskBoard(() => tasks, missingBoard()).read()
    expect(view.available).toBe(true)
    expect(view.detail).toContain('Router tasks only')
    const router = view.projects.find(project => project.key === 'ROUTER')
    expect(router?.name).toBe('Router')
    expect(router?.tasks).toHaveLength(1)
    expect(router?.tasks[0]).toMatchObject({ title: 'Ship it', source: 'router', sessionId: 'session-worker-1', status: 'in_progress' })
  })

  it('merges a mounted Taskboard as optional enrichment, tagging which source produced each row', () => {
    tasks.upsertWorker({ workerId: 'req-1', title: 'Ship it', sessionId: 'session-worker-1' })
    const view = new TaskBoard(() => tasks, seededBoard()).read()
    expect(view.available).toBe(true)
    expect(view.detail).toBe('')
    expect(view.projects.map(project => project.key)).toEqual(['ROUTER', 'ARK'])
    expect(view.projects[1]?.tasks[0]).toMatchObject({ identifier: 'ARK-1', source: 'taskboard' })
    expect(view.projects[0]?.collapsed).toBe(false)
    expect(view.projects[1]?.collapsed).toBe(true)
  })

  it('combines both sources into one project group without losing rows or native Router bindings', () => {
    const own = tasks.upsertWorker({ workerId: 'req-ark', title: 'Router project task',
      sessionId: 'session-ark', projectId: 'p1' })
    const board = new TaskBoard(() => tasks, seededBoard())
    const project = board.read().projects
    expect(project).toHaveLength(1)
    expect(project[0]).toMatchObject({ id: 'project:p1', key: 'ARK', name: 'ark', collapsed: true,
      latestAt: own.updatedAt })
    expect(project[0]?.tasks).toEqual([
      expect.objectContaining({ id: own.id, source: 'router', sessionId: 'session-ark', workerId: 'req-ark' }),
      expect.objectContaining({ identifier: 'ARK-1', source: 'taskboard' }),
    ])
    const repeat = board.read().projects
    expect(repeat[0]?.tasks).toHaveLength(2)
    expect(board.read('ARK').projects).toEqual(repeat)
    expect(board.read('ark').projects).toEqual(repeat)
    expect(tasks.read()).toHaveLength(1)
  })

  it('orders merged project groups using the newest activity from either source and preserves empty projects', () => {
    const board = seededBoard()
    tasks.upsertWorker({ workerId: 'req-ark', title: 'Older Router row', projectId: 'p1' })
    const at = '1970-01-01T00:00:00.100Z'
    store.db.prepare('UPDATE router_task SET updated_at=?').run(at)
    const db = new DatabaseSync(join(dir, 'taskboard.sqlite'))
    try {
      db.exec("insert into projects values ('p2','IDLE','Idle project'); insert into projects values ('p3','EMPTY','Empty project'); insert into tasks values ('t2','p2','IDLE-1','idle row','todo','none',null,500);")
    } finally { db.close() }
    const view = new TaskBoard(() => tasks, board).read()
    expect(view.projects.map(group => group.key)).toEqual(['ARK', 'IDLE', 'EMPTY'])
    expect(view.projects[0]?.latestAt).toBe(new Date(900).toISOString())
    expect(view.projects[0]?.tasks.map(row => row.source)).toEqual(['router', 'taskboard'])
    expect(view.projects[2]?.tasks).toEqual([])
    expect(view.projects.every(group => group.collapsed)).toBe(true)
  })

  it('keeps a project filter working over both sources', () => {
    tasks.upsertWorker({ workerId: 'req-1', title: 'Ship it' })
    const board = seededBoard()
    expect(new TaskBoard(() => tasks, board).read('ARK').projects.map(project => project.key)).toEqual(['ARK'])
    expect(new TaskBoard(() => tasks, board).read('router').projects.map(project => project.key)).toEqual(['ROUTER'])
    expect(new TaskBoard(() => tasks, board).read('NOPE').projects).toEqual([])
  })

  it('is idempotent by worker request key: a retry updates the row instead of adding a second', () => {
    const first = tasks.upsertWorker({ workerId: 'req-1', title: 'First', sessionId: 'session-worker-1' })
    const second = tasks.upsertWorker({ workerId: 'req-1', title: 'Renamed', sessionId: 'session-worker-1' })
    expect(tasks.read()).toHaveLength(1)
    expect(second.id).toBe(first.id)
    expect(second.identifier).toBe(first.identifier)
    expect(second.createdAt).toBe(first.createdAt)
    expect(second.title).toBe('Renamed')
    expect(published).toBe(2)
  })

  it('derives a ticket row from the ticket lifecycle, not from a board', () => {
    const open = tasks.upsertTicket(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: '2026-01-01T00:00:00Z', sessionId: 'worker-1' }] }))
    expect(open).toMatchObject({ source: 'ticket', ticketId: 'ticket-1', status: 'in_progress', sessionId: 'worker-1' })
    const done = tasks.upsertTicket(ticket({ ended: { at: '2026-01-02T00:00:00Z', by: 'executor', outcome: 'merged' } }))
    expect(done.status).toBe('done')
    expect(tasks.read()).toHaveLength(1)
    expect(ticketTaskStatus(ticket({ attention: { id: 'q', question: 'which?' } }))).toBe('blocked')
  })

  it('marks a published task active when a message goes to its conversation', () => {
    tasks.upsertWorker({ workerId: 'req-1', title: 'Ship it', sessionId: 'session-worker-1', status: 'todo' })
    expect(tasks.touchSession('session-worker-1')).toBe(true)
    expect(tasks.read()[0]?.status).toBe('in_progress')
    expect(tasks.touchSession('unknown')).toBe(false)
  })

  it('rail: status order by default, rounds order when round ids are supplied', () => {
    const done = tasks.upsertWorker({ workerId: 'w-done', title: 'done', status: 'done' })
    const active = tasks.upsertWorker({ workerId: 'w-active', title: 'active', status: 'in_progress' })
    const todo = tasks.upsertWorker({ workerId: 'w-todo', title: 'todo', status: 'todo' })
    const board = new TaskBoard(() => tasks, missingBoard())
    const byStatus = board.rail()
    expect(byStatus.order).toBe('status')
    expect(byStatus.tasks.map(task => task.id)).toEqual([active.id, todo.id, done.id])
    // With no authority there is no sequence and no edge source: the absent sequence is *omitted*, not an empty list,
    // because an empty sequence would be a claim that the run has no rounds.
    expect(byStatus.edgeSource).toBe('none')
    expect(byStatus.sequence).toBeUndefined()
    expect(byStatus.tasks.every(task => task.sequenceIndex === undefined)).toBe(true)
    // Round ids lead; the rest falls back to status, and each named row carries the ordinal it was placed at.
    const byRounds = board.rail([{ id: todo.id }, { id: active.id }])
    expect(byRounds.order).toBe('rounds')
    expect(byRounds.edgeSource).toBe('rounds')
    expect(byRounds.sequence).toEqual([todo.id, active.id])
    expect(byRounds.tasks[0]?.id).toBe(todo.id)
    expect(byRounds.tasks.map(task => task.id)).toEqual([todo.id, active.id, done.id])
    expect(byRounds.tasks.map(task => task.sequenceIndex)).toEqual([0, 1, undefined])
    // No card-to-card edge is invented from the sequence: the gate holds between whole rounds.
    expect(byRounds.tasks.every(task => task.blocksIds.length === 0 && task.blockedByIds.length === 0)).toBe(true)
  })

  it('rail: publishes the relations it was handed, and invents none for the rest', () => {
    const first = tasks.upsertWorker({ workerId: 'w-1', title: 'first', status: 'todo' })
    const second = tasks.upsertWorker({ workerId: 'w-2', title: 'second', status: 'blocked' })
    const board = new TaskBoard(() => tasks, missingBoard())
    // Only the second row's relations were "read"; the first was not, and stays edge-free rather than being given one.
    const relations = new Map([[second.identifier, { blocks: [] as string[], blockedBy: [first.identifier] }]])
    const read = board.rail([], relations)
    expect(read.tasks.find(row => row.identifier === second.identifier)?.blockedByIds).toEqual([first.identifier])
    expect(read.tasks.find(row => row.identifier === first.identifier)?.blockedByIds).toEqual([])
    // No relations passed at all: the signature stays compatible and nothing is fabricated.
    expect(board.rail().tasks.every(row => row.blocksIds.length === 0 && row.blockedByIds.length === 0)).toBe(true)
  })

  it('rail: an edge cannot promote the sequence to rounds', () => {
    const only = tasks.upsertWorker({ workerId: 'w-1', title: 'only', status: 'todo' })
    const board = new TaskBoard(() => tasks, missingBoard())
    const relations = new Map([[only.identifier, { blocks: ['SOMEWHERE-ELSE'], blockedBy: [] as string[] }]])
    // 'rounds' means an authority named the rounds; a card-to-card edge is a different fact and must not fake it.
    expect(board.rail([], relations).edgeSource).toBe('none')
    expect(board.rail([{ id: 'r-1' }], relations).edgeSource).toBe('rounds')
  })

  it('places a task in the round that bound its Session, with no task-to-round column', () => {
    // The iterator records "this conversation is round 2's"; the task carries the conversation. That pairing is the
    // whole mapping, so the rail needs no column of its own and the Router's publish path stays untouched.
    tasks.upsertWorker({ workerId: 'w-1', title: 'first', sessionId: 's-round-1', status: 'todo' })
    tasks.upsertWorker({ workerId: 'w-2', title: 'second', sessionId: 's-round-2', status: 'todo' })
    const board = new TaskBoard(() => tasks, missingBoard())
    const rail = board.rail([{ id: 'r-1', session: 's-round-1' }, { id: 'r-2', session: 's-round-2' }])
    expect(rail.sequence).toEqual(['r-1', 'r-2'])
    const placed = new Map(rail.tasks.map(task => [task.title, task.sequenceIndex]))
    expect(placed.get('first')).toBe(0)
    expect(placed.get('second')).toBe(1)
  })

  it('leaves a task unnamed when the round it would belong to never bound a Session', () => {
    // A round that started but has no conversation yet cannot own a task: naming one would claim a binding that was
    // never recorded, so the row goes to the unnamed column instead.
    tasks.upsertWorker({ workerId: 'w-1', title: 'loose', sessionId: 's-nowhere', status: 'todo' })
    const board = new TaskBoard(() => tasks, missingBoard())
    const rail = board.rail([{ id: 'r-1' }])
    expect(rail.sequence).toEqual(['r-1'])
    expect(rail.tasks[0]?.sequenceIndex).toBeUndefined()
  })
})
it('files a worker under its project, keeps the Router group first, and folds the project', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T00:00:00.000Z'))
  try {
    tasks.upsertWorker({ workerId: 'w-ark', title: 'ark work', status: 'todo', projectId: 'p-ark' })
    // Recency is the contract: writing twice need not advance the runner's wall clock.
    clock.mockReturnValue(Date.parse('2026-12-01T00:00:01.000Z'))
    tasks.upsertWorker({ workerId: 'w-live', title: 'live work', status: 'in_progress', projectId: 'p-live' })
    tasks.create({ title: 'typed here' })
    const board = new TaskBoard(() => tasks, missingBoard())
    const view = board.read()
    expect(view.projects.map(project => project.id)).toEqual(['router', 'project:p-live', 'project:p-ark'])
    expect(view.projects[0]?.collapsed).toBe(false)
    expect(view.projects[1]?.collapsed).toBe(true)
    expect(view.projects[2]?.tasks.map(task => task.title)).toEqual(['ark work'])
  } finally { clock.mockRestore() }
})

it('orders equally recent project groups by key even when the later write is active', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T00:00:00.000Z'))
  try {
    const older = tasks.upsertWorker({ workerId: 'w-ark', title: 'ark work', status: 'todo', projectId: 'p-ark' })
    const later = tasks.upsertWorker({ workerId: 'w-live', title: 'live work', status: 'in_progress', projectId: 'p-live' })
    expect(later.updatedAt).toBe(older.updatedAt)
    tasks.create({ title: 'typed here' })
    const view = new TaskBoard(() => tasks, missingBoard()).read()
    expect(view.projects.map(project => project.id)).toEqual(['router', 'project:p-ark', 'project:p-live'])
  } finally { clock.mockRestore() }
})

it('records a typed task with no conversation, and gives it a stable handle', () => {
  const created = tasks.create({ title: '  typed  ', projectId: 'p-1' })
  expect(created).toMatchObject({ title: 'typed', status: 'todo', source: 'manual', projectId: 'p-1' })
  expect(created.id.startsWith('manual:')).toBe(true)
  expect(created.identifier).toMatch(/^T-/)
  expect(created.sessionId).toBeUndefined()
  expect(tasks.get(created.id)?.title).toBe('typed')
})

describe('a row\'s status follows its conversation, not the fact that it was created', () => {
  /** Five historical rows all written in_progress, with only one conversation actually running. */
  const five = (live: Map<string, 'running' | 'idle' | 'missing' | 'unknown'>) => {
    const board = new RouterTasks(store, () => {}, id => live.get(id) ?? 'missing')
    for (const key of ['a', 'b', 'c', 'd', 'e']) {
      board.upsertWorker({ workerId: key, title: key, sessionId: `s-${key}`, status: 'in_progress' })
    }
    live.set('s-a', 'running')
    live.set('s-b', 'idle')
    live.set('s-c', 'missing')
    live.set('s-d', 'unknown')
    live.set('s-e', 'idle')
    return board
  }

  it('counts only the conversation that is really running', () => {
    const live = new Map<string, 'running' | 'idle' | 'missing' | 'unknown'>()
    const read = five(live).read()
    expect(read.filter(row => row.status === 'in_progress').map(row => row.workerId)).toEqual(['a'])
    expect(read.find(row => row.workerId === 'b')?.status).toBe('todo')
    expect(read.find(row => row.workerId === 'e')?.status).toBe('todo')
    expect(read.find(row => row.workerId === 'c')?.status).toBe('done')
  })

  it('says a status is unknown instead of guessing it', () => {
    const live = new Map<string, 'running' | 'idle' | 'missing' | 'unknown'>()
    const read = five(live).read()
    const unknown = read.find(row => row.workerId === 'd')!
    // The stored status is kept (nothing is invented), and the row is marked so the pane can say so.
    expect(unknown.status).toBe('todo')
    expect(unknown.stateUnknown).toBe(true)
    expect(read.filter(row => row.stateUnknown === true)).toHaveLength(1)
  })

  it('never resurrects a delivered or cancelled row when its conversation idles or vanishes', () => {
    const live = new Map<string, 'running' | 'idle' | 'missing' | 'unknown'>()
    const board = new RouterTasks(store, () => {}, id => live.get(id) ?? 'missing')
    const done = board.upsertWorker({ workerId: 'done', title: 'done', sessionId: 's-done', status: 'done' })
    const canceled = board.upsertWorker({ workerId: 'canceled', title: 'canceled', sessionId: 's-canceled', status: 'canceled' })
    live.set('s-done', 'idle')
    live.set('s-canceled', 'missing')
    const read = board.read()
    expect(read.find(row => row.id === done.id)?.status).toBe('done')
    expect(read.find(row => row.id === canceled.id)?.status).toBe('canceled')
  })
})
describe('blocked_reason — the reason outlives the process', () => {
  const reason = '模块 m-1 未加载（loading）'

  it('writes a gate refusal and reads it back after reopening the database', () => {
    const file = join(dir, 'blocked.sqlite')
    const first = new Store(file)
    const board = new RouterTasks(first)
    const row = board.upsertWorker({ workerId: 'w-block', title: 'blocked task', status: 'blocked', blockedReason: reason })
    expect(row.blockedReason).toBe(reason)
    first.close()

    const second = new Store(file)
    try {
      const recovered = new RouterTasks(second).get(row.id)
      expect(recovered).toMatchObject({ status: 'blocked', blockedReason: reason })
    } finally { second.close() }
  })

  it('clears the reason when the row leaves blocked, and keeps it while it stays', () => {
    const board = new RouterTasks(store)
    const row = board.upsertWorker({ workerId: 'w-1', title: 'a', sessionId: 's-1', status: 'blocked', blockedReason: reason })
    expect(board.get(row.id)?.blockedReason).toBe(reason)
    board.touchSession('s-1', 'blocked')
    expect(board.get(row.id)?.blockedReason).toBe(reason)
    board.touchSession('s-1', 'todo')
    expect(board.get(row.id)?.blockedReason).toBeUndefined()
  })
})
describe('a worker row that never got a conversation', () => {
  it('cannot stay in progress: nothing was bound, so reconcile closes it', () => {
    const board = new RouterTasks(store, () => {}, () => 'missing')
    const row = board.upsertWorker({ workerId: 'w-orphan', title: 'R20 · 完整一局', status: 'in_progress' })
    expect(board.get(row.id)?.status).toBe('in_progress')
    expect(board.read().find(item => item.id === row.id)?.status).toBe('done')
  })
})