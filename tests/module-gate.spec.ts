/**
 * The module gate's contract, on its own: the judgement, the refusal sentence, and schema 12's up/down written but not
 * run. Nothing here touches a Session or an Engine — that wiring waits for the module layer's service.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { downBlockedReason, hasBlockedReason, upBlockedReason } from '../src/app/migration-blocked-reason.ts'
import { gateModule, gateWorkspace, judgeModule, moduleGateRefusal, moduleRefusal, type ModuleLayerService, type ModuleReading } from '../src/app/module-gate.ts'

describe('judgeModule — the one judgement', () => {
  it('loads a scope module only at running, keeping each other state as its own word', () => {
    expect(judgeModule({ id: 'm', isolation: 'scope', state: 'running' })).toEqual({ loaded: true, state: 'running' })
    for (const state of ['loading', 'degraded', 'failed', 'not-loaded']) {
      expect(judgeModule({ id: 'm', isolation: 'scope', state })).toEqual({ loaded: false, state })
    }
  })

  it('judges a process module by its port, never by state', () => {
    expect(judgeModule({ id: 'p', isolation: 'process', listening: true, state: 'failed' })).toEqual({ loaded: true, state: 'running' })
    expect(judgeModule({ id: 'p', isolation: 'process', listening: false, state: 'running' })).toEqual({ loaded: false, state: 'not-loaded' })
  })

  it('fails open: an absent, unrecognised or unreadable answer is unknown and loaded', () => {
    expect(judgeModule(undefined)).toEqual({ loaded: true, state: 'unknown' })
    expect(judgeModule({ id: 'm', isolation: 'scope' })).toEqual({ loaded: true, state: 'unknown' })
    expect(judgeModule({ id: 'm', isolation: 'invalid', state: 'running' })).toEqual({ loaded: true, state: 'unknown' })
  })
})

describe('the refusal — one sentence, one contract', () => {
  const loading: ModuleReading = { id: 'm-1', name: '模块一', isolation: 'scope', state: 'loading' }

  it('names the module and its state', () => {
    expect(moduleRefusal(loading)).toBe('模块 模块一 未加载（loading）')
    expect(moduleRefusal({ id: 'm-2', isolation: 'scope', state: 'not-loaded' })).toBe('模块 m-2 未加载（not-loaded）')
  })

  it('refuses a not-loaded module, and passes a loaded or unknown one', () => {
    const refused = gateModule(loading)
    expect(refused.refused).toBe(true)
    if (refused.refused) {
      expect(refused).toMatchObject({ moduleId: 'm-1', state: 'loading' })
      expect(moduleGateRefusal(refused)).toEqual({ touchSession: 'blocked', blockedReason: '模块 模块一 未加载（loading）',
        resume: 'automatic' })
    }
    expect(gateModule({ id: 'm', isolation: 'scope', state: 'running' }).refused).toBe(false)
    expect(gateModule(undefined).refused).toBe(false)
  })
})

describe('schema 12 — blocked_reason, written but not run', () => {
  let directory = ''
  const opened: Store[] = []
  const open = (): Store => { const store = new Store(join(directory, 'state.sqlite')); opened.push(store); return store }

  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'module-gate-test-')) })
  afterEach(() => {
    for (const store of opened.splice(0)) { try { store.close() } catch { /* already closed */ } }
    const target = resolve(directory)
    if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1)!.startsWith('module-gate-test-')) throw new Error('unsafe cleanup target')
    rmSync(target, { recursive: true, force: true })
  })

  it('adds the column, keeps rows, and removes only the column on the way back down', () => {
    const store = open()
    // The pre-schema-12 table, written here rather than by RouterTasks: the constructor already ensures the column, and
    // this case is about the migration steps on a database that predates it.
    store.db.exec("CREATE TABLE router_task (id TEXT PRIMARY KEY, identifier TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'none', source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, session_id TEXT, ticket_id TEXT, worker_id TEXT, project_id TEXT)")
    store.db.prepare("INSERT INTO router_task (id, identifier, title, status, priority, source, created_at, updated_at, session_id) VALUES ('w-1', 'T-1', 'a task', 'in_progress', 'none', 'worker', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 's-1')").run()
    const created = { id: 'w-1' }
    expect(hasBlockedReason(store.db)).toBe(false)

    expect(upBlockedReason(store.db)).toBe('added')
    expect(upBlockedReason(store.db)).toBe('present')
    store.db.prepare('UPDATE router_task SET blocked_reason=? WHERE id=?').run('模块 模块一 未加载（loading）', created.id)
    expect((store.db.prepare('SELECT blocked_reason FROM router_task WHERE id=?').get(created.id) as { blocked_reason: string })
      .blocked_reason).toBe('模块 模块一 未加载（loading）')

    expect(downBlockedReason(store.db)).toBe('dropped')
    expect(hasBlockedReason(store.db)).toBe(false)
    // The row itself survives the rollback, with every column it had before the column was added.
    expect((store.db.prepare('SELECT title, status FROM router_task WHERE id=?').get(created.id) as { title: string; status: string }))
      .toEqual({ title: 'a task', status: 'in_progress' })
    expect(downBlockedReason(store.db)).toBe('absent')
  })
})
describe('gateWorkspace — over the module layer service, fail-open', () => {
  const service = (answer: Awaited<ReturnType<ModuleLayerService['stateOfWorkspace']>>): ModuleLayerService => ({
    states: async () => ({ 'm-1': { isolation: 'scope', state: 'not-loaded' } }),
    stateOfWorkspace: async () => answer,
  })

  it('passes a loaded workspace', async () => {
    expect(await gateWorkspace(service({ workspaceId: 'w', moduleIds: ['m-1'], loaded: true }), 'w')).toEqual({ refused: false })
  })

  it('refuses a not-loaded module with the one sentence', async () => {
    const result = await gateWorkspace(service({ workspaceId: 'w', moduleIds: ['m-1'], loaded: false,
      reason: 'module-not-loaded:m-1' }), 'w')
    expect(result.refused).toBe(true)
    if (result.refused) {
      expect(result.reason).toBe('模块 m-1 未加载（not-loaded）')
      expect(result).toMatchObject({ moduleId: 'm-1', state: 'not-loaded' })
    }
  })

  it('passes when the service is absent, unreadable, or names no workspace', async () => {
    expect(await gateWorkspace(undefined, 'w')).toEqual({ refused: false })
    expect(await gateWorkspace(service({ workspaceId: 'w', moduleIds: [], loaded: true }), undefined)).toEqual({ refused: false })
    const broken: ModuleLayerService = { states: async () => ({}), stateOfWorkspace: async () => { throw new Error('service down') } }
    expect(await gateWorkspace(broken, 'w')).toEqual({ refused: false })
  })
})
describe('workspace module refusal', () => {
  it('reports the exact reason when a scope module is not loaded', async () => {
    const service: ModuleLayerService = {
      states: async () => ({ sample: { isolation: 'scope', state: 'not-loaded' } }),
      stateOfWorkspace: async workspaceId => ({ workspaceId, moduleIds: ['sample'], loaded: false, reason: 'module-not-loaded:sample' }),
    }
    const result = await gateWorkspace(service, 'fixture-workspace')
    expect(result.refused).toBe(true)
    if (result.refused) expect(result.reason).toBe('模块 sample 未加载（not-loaded）')
  })
})