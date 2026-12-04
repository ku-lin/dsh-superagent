/**
 * The region algebra, tested without a host. Most of these cases exist because the plausible wrong
 * answer is silent: a worktree that does not map onto its Workspace makes every write unprotected, a
 * string-prefix overlap blocks `src-old` for a claim on `src`, and an order that is not total is a
 * deadlock that only appears under a specific pair of tickets.
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { absoluteIn, comparePriority, cycleIn, division, logicalPath, mayWait, relativeInside, waitedOn, youngestOn,
  type Priority, type Withheld } from '../src/core/regions.ts'
import type { Claim } from '../src/core/claims.ts'

const ws = path.resolve('/work/acme')
const ticket = (id: string, createdAt = `2026-11-30T00:00:0${id}Z`, strength: Priority['strength'] = 'explicit'): Priority =>
  ({ ticket: id, createdAt, strength })
const claim = (task: string, owner: string, paths: string[]): Claim =>
  ({ task, owner, paths: paths.map(p => path.resolve(ws, p)), at: '2026-11-30T00:00:00Z' })

describe('relativeInside', () => {
  it('accepts the root itself and its children, and rejects a sibling sharing a prefix', () => {
    expect(relativeInside(ws, path.join(ws, 'src/a.ts'))).toBe(path.join('src', 'a.ts'))
    expect(relativeInside(ws, ws)).toBe('.')
    expect(relativeInside(ws, path.resolve('/work/acme-old/src/a.ts'))).toBeUndefined()
    expect(relativeInside(ws, path.resolve('/elsewhere/a.ts'))).toBeUndefined()
  })
})

describe('logicalPath', () => {
  const worktree = path.resolve('/state/work/fix-plan-color-abc123')

  it('reads a write inside the Workspace as itself', () => {
    expect(logicalPath(ws, worktree, path.join(ws, 'src/panel/rows.tsx'))).toBe(path.join('src', 'panel', 'rows.tsx'))
  })

  it('maps a write inside the ticket worktree onto the same relative path in the Workspace', () => {
    // This is the whole point: two worktrees must be comparable, or two workers can edit one file.
    expect(logicalPath(ws, worktree, path.join(worktree, 'src/panel/rows.tsx'))).toBe(path.join('src', 'panel', 'rows.tsx'))
  })

  it('maps a nested worktree by its repository path before the physical Workspace prefix', () => {
    const nested = path.join(ws, '.worktrees', 'worker-A')
    expect(logicalPath(ws, nested, path.join(nested, 'src/a.ts'))).toBe(path.join('src', 'a.ts'))
    expect(logicalPath(ws, nested, path.join(ws, 'src/a.ts'))).toBe(path.join('src', 'a.ts'))
    expect(logicalPath(ws, nested, nested)).toBeUndefined()
  })

  it('preserves Workspace coordinates when the ticket directory is an ancestor', () => {
    const outer = path.dirname(ws)
    expect(logicalPath(ws, outer, path.join(ws, 'src/a.ts'))).toBe(path.join('src', 'a.ts'))
    expect(logicalPath(ws, outer, path.join(outer, 'tests/a.ts'))).toBe(path.join('tests', 'a.ts'))
  })

  it('leaves a write outside both unprotected', () => {
    expect(logicalPath(ws, worktree, path.resolve('/tmp/notes.txt'))).toBeUndefined()
    expect(logicalPath(ws, undefined, path.resolve('/tmp/notes.txt'))).toBeUndefined()
  })

  it('does not mistake the worktree root itself for a file', () => {
    expect(logicalPath(ws, worktree, worktree)).toBeUndefined()
  })
})

describe('division', () => {
  it('grants what nobody holds and withholds an overlapping path whole', () => {
    const holders = [claim('A', 'worker-A', ['src/panel/rows.tsx'])]
    const result = division([path.join(ws, 'src/panel'), path.join(ws, 'docs/readme.md')], 'B', holders)
    expect(result.grant).toEqual([path.join(ws, 'docs/readme.md')])
    // A directory is not split into holes: the whole wanted directory is withheld, with its holder.
    expect(result.withheld).toEqual([{ path: path.join(ws, 'src/panel'), ticket: 'A', owner: 'worker-A',
      holderPath: path.join(ws, 'src/panel/rows.tsx') }])
  })

  it('never conflicts a ticket with itself, so a resumed assignment keeps its region', () => {
    const holders = [claim('A', 'worker-A', ['src/panel/'])]
    expect(division([path.join(ws, 'src/panel/rows.tsx')], 'A', holders).grant).toHaveLength(1)
  })

  it('keeps two files in one directory disjoint', () => {
    const holders = [claim('A', 'worker-A', ['src/a.ts'])]
    expect(division([path.join(ws, 'src/b.ts')], 'B', holders).withheld).toEqual([])
  })

  it('walks the first holder of each ticket, ignoring invalid declarations', () => {
    const withheld: Withheld[] = [
      { path: '/x', ticket: 'A', owner: 'worker-A', holderPath: '/y' },
      { path: '/x', ticket: 'A', owner: 'worker-A', holderPath: '/y' },
      { path: '', ticket: '', owner: '', holderPath: '', reason: 'outside' },
      { path: '/x', ticket: 'B', owner: 'worker-B', holderPath: '/z' },
    ]
    expect(waitedOn(withheld)).toEqual(['A', 'B'])
  })
})

describe('absoluteIn', () => {
  it('refuses an escape', () => {
    expect(absoluteIn(ws, '../etc/passwd')).toBeUndefined()
    expect(absoluteIn(ws, 'src/a.ts')).toBe(path.join(ws, 'src', 'a.ts'))
  })
})

describe('priority and wait-die', () => {
  it('puts explicit work before inferred work, then age, then id', () => {
    expect(comparePriority(ticket('1'), ticket('2', '2026-11-29T00:00:00Z'))).toBe(1)
    expect(comparePriority(ticket('1', '2026-11-30T00:00:00Z', 'explicit'), ticket('2', '2026-11-29T00:00:00Z', 'inferred'))).toBe(-1)
    expect(comparePriority(ticket('1'), ticket('1'))).toBe(0)
  })

  it('keeps priority transitive when one timestamp is malformed', () => {
    const malformed = ticket('A', 'not-a-date')
    const datedOld = ticket('B', '2026-11-30T00:00:01Z')
    const datedNew = ticket('C', '2026-11-30T00:00:02Z')
    expect(comparePriority(datedOld, datedNew)).toBe(-1)
    expect(comparePriority(datedNew, malformed)).toBe(-1)
    expect(comparePriority(datedOld, malformed)).toBe(-1)
  })

  it('lets an older ticket wait and refuses a younger one, which cannot cycle', () => {
    const older = ticket('1', '2026-11-30T00:00:01Z')
    const younger = ticket('2', '2026-11-30T00:00:02Z')
    expect(mayWait(older, younger)).toBe(true)
    expect(mayWait(younger, older)).toBe(false)
  })
})

describe('cycleIn', () => {
  it('finds a two-node cycle and the youngest node on it', () => {
    const graph = new Map([['A', ['B']], ['B', ['A']]])
    const cycle = cycleIn(graph)
    expect(cycle).toEqual(['A', 'B', 'A'])
    expect(youngestOn(cycle!, new Map([['A', ticket('1')], ['B', ticket('2')]]))).toBe('B')
  })

  it('reports no cycle for a chain and tolerates an unknown waiter', () => {
    expect(cycleIn(new Map([['A', ['B']], ['B', ['C']], ['C', []]]))).toBeUndefined()
    expect(cycleIn(new Map())).toBeUndefined()
  })

  it('finds a three-node cycle entered from outside it', () => {
    const graph = new Map([['X', ['A']], ['A', ['B']], ['B', ['C']], ['C', ['A']]])
    expect(cycleIn(graph)).toEqual(['A', 'B', 'C', 'A'])
  })
})