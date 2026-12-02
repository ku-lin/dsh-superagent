/**
 * A store written before `router_task.project_id` existed must still open.
 *
 * The constructor creates the session/updated indexes and then adds the project column to an old table; creating the
 * project index in the same first statement throws `no such column: project_id` before the ALTER runs, which used to
 * fail the whole plugin mount (every `/orchestrator/api/*` route answered 404 and the Router lost its tools).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, it, expect } from 'vitest'
import { RouterTasks } from '../src/app/router-tasks.ts'
import { Store } from '../src/app/store.ts'

let directory: string | undefined
afterEach(() => {
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  directory = undefined
})

it('adds project_id to an old router_task table before indexing it', () => {
  directory = mkdtempSync(join(tmpdir(), 'router-task-migration-'))
  const store = new Store(join(directory, 'store.sqlite'))
  try {
    // The shape a build before project_id left behind: same table, no project column.
    store.db.exec(`CREATE TABLE router_task (
      id TEXT PRIMARY KEY, identifier TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'none', source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      session_id TEXT, ticket_id TEXT, worker_id TEXT)`)
    store.db.prepare(`INSERT INTO router_task (id, identifier, title, status, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?)`).run('worker:old', 'T-OLD', 'a row from before the column', 'todo', 'worker', '2026-01-01', '2026-01-01')

    const tasks = new RouterTasks(store)
    const columns = (store.db.prepare('PRAGMA table_info(router_task)').all() as unknown as { name: string }[]).map(column => column.name)
    expect(columns).toContain('project_id')
    // No row is lost, and the migration is idempotent on the next open.
    expect(tasks.read()[0]?.title).toBe('a row from before the column')
    expect(() => new RouterTasks(store)).not.toThrow()
  } finally { store.close() }
})