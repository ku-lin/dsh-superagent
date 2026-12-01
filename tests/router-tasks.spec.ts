/**
 * The Router's own task board: `GET tasks` stays available with no Taskboard, a mounted board is optional enrichment,
 * writes are idempotent, and the rail contract names where its order came from.
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
    // Round ids lead; the rest falls back to status.
    const byRounds = board.rail([todo.id, active.id])
    expect(byRounds.order).toBe('rounds')
    expect(byRounds.tasks[0]?.id).toBe(todo.id)
    expect(byRounds.tasks.map(task => task.id)).toEqual([todo.id, active.id, done.id])
  })
})