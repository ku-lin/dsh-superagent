import { expect, it } from 'vitest'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { WorkerWatchdog } from '../src/app/worker-watchdog.ts'

it('looks up only matching hand-offs, retaining terminal records, key order and transaction visibility', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-index-'))
  const path = join(dir, 'test.sqlite')
  const store = new Store(path)
  try {
    const watch = new WorkerWatchdog({ store, stopped: () => false, closing: () => false,
      observe: async () => ({ state: 'unknown' }), notify() {}, send: async () => {} })
    const track = (id: string, sessionId: string) => watch.track({ id, sessionId, routerId: 'r', title: 'task', from: 1, startedAt: 1 })
    track('z', 'one'); track('b', 'two'); track('a', 'one'); watch.complete('a')
    const expected = watch.list().filter(entry => entry.run.sessionId === 'one').map(entry => entry.run)
    expect(store.watchRunsForSession('one')).toEqual(expected)
    expect(store.watchRunsForSession('missing')).toEqual([])
    expect(() => store.atomic(() => {
      track('c', 'one')
      expect(store.watchRunsForSession('one')).toHaveLength(3)
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(store.watchRunsForSession('one')).toEqual(expected)
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT json_extract(value, '$.run') FROM kv
      WHERE key GLOB 'worker-watch:*' AND json_extract(value, '$.run.sessionId') = ? ORDER BY key`).all('one')
    expect(plan.some(row => String(row.detail).includes('SEARCH kv USING INDEX kv_watch_session'))).toBe(true)
  } finally { store.close(); unlinkSync(path); rmdirSync(dir) }
})
