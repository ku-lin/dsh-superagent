/**
 * Pins the lifted placement arithmetic and the two judgments the board reads from.
 *
 * These are the pure modules R6.1 lifts verbatim from dsh-superworker; the test exists so a later edit to the
 * port cannot quietly change how a card is placed, how loudly it speaks, or which bucket it wears. It also holds
 * the one CSS invariant the lift depends on: every token rule is rooted at `.superworker-page`, because the
 * `--superworker-*` ladder resolves against that element and would come out empty anywhere else.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { bucketOf, type NodeReading } from '../src/client/board/reading.ts'
import { SCALE_MAX, SCALE_MIN, clampView, lodOf, place, rankedOf, wirePath, zoomAt } from '../src/client/board/layout.ts'

/** A node reading with every required field defaulted, so a test states only what it is about. */
const node = (over: Partial<NodeReading> & { id: string }): NodeReading => ({
  state: 'todo', running: false, ready: false, dependencies: [], openDependencies: [], heldBy: [],
  heldSince: null, createdAt: null, completedAt: null, startedAt: null, endedAt: null, seconds: null,
  elapsedSeconds: null, parkedSince: null, steps: [], cycleIds: [], gate: null, stampAt: null, ...over,
})

describe('place — the drawing is the edges, not the order someone typed', () => {
  it('draws two unrelated cards as two islands, and gives the drawing a real box', () => {
    const p = place({ nodes: [node({ id: 'a' }), node({ id: 'b' })], edges: [] })
    expect(p.drawn).toHaveLength(2)
    expect(p.columns.flat().sort()).toEqual(['a', 'b'])
    expect(p.width).toBeGreaterThan(0)
    expect(p.height).toBeGreaterThan(0)
    expect(Object.keys(p.pos).sort()).toEqual(['a', 'b'])
  })

  it('puts a dependent in the column after its prerequisite', () => {
    const p = place({ nodes: [node({ id: 'a' }), node({ id: 'b' })], edges: [{ from: 'a', to: 'b', span: 1 }] })
    expect(p.columns).toHaveLength(2)
    expect(p.columns[0]).toEqual(['a'])
    expect(p.columns[1]).toEqual(['b'])
    expect(p.pos['a']!.x).toBeLessThan(p.pos['b']!.x)
  })

  it('reports who owes whom, restricted to the drawn set', () => {
    const p = place({ nodes: [node({ id: 'a' }), node({ id: 'b' })], edges: [{ from: 'a', to: 'b', span: 1 }] })
    expect(p.up['b']).toEqual(['a'])
    expect(p.down['a']).toEqual(['b'])
    // A card with nothing above it simply has no entry: the map is restricted to edges that exist.
    expect(p.up['a'] ?? []).toEqual([])
  })

  it('draws a wire as one cubic path between the two card edges', () => {
    const d = wirePath({ x: 10, y: 20 }, { x: 300, y: 20 })
    expect(d.startsWith('M')).toBe(true)
    expect(d).toContain('C')
    expect(d.match(/[MC]/g)?.length).toBe(2)
  })
})

describe('camera — loudness and framing', () => {
  it('names the three levels of detail at the documented thresholds', () => {
    expect(lodOf(0.5)).toBe('dot')
    expect(lodOf(0.7)).toBe('mid')
    expect(lodOf(1)).toBe('full')
  })

  it('refuses to zoom past either limit', () => {
    expect(zoomAt({ s: 1, tx: 0, ty: 0 }, { x: 0, y: 0 }, 99).s).toBe(SCALE_MAX)
    expect(zoomAt({ s: 1, tx: 0, ty: 0 }, { x: 0, y: 0 }, 0.001).s).toBe(SCALE_MIN)
  })

  it('centres a drawing smaller than the pane', () => {
    const p = place({ nodes: [node({ id: 'a' })], edges: [] })
    const view = clampView({ s: 1, tx: 9999, ty: -9999 }, { w: p.width + 400, h: p.height + 400 }, p)
    expect(view.tx).toBe(200)
    expect(view.ty).toBe(200)
  })
})

describe('rankOf — the triage order the page draws in', () => {
  it('ranks running first, then ready work, then work that still owes a prerequisite', () => {
    const ranked = rankedOf([
      node({ id: 'done', state: 'completed' }),
      node({ id: 'waiting', ready: false }),
      node({ id: 'ready', ready: true }),
      node({ id: 'running', running: true }),
    ]).map((item: NodeReading) => item.id)
    expect(ranked).toEqual(['running', 'ready', 'waiting', 'done'])
  })

  it('gives a gate its own first place, ahead of running work', () => {
    const ranked = rankedOf([
      node({ id: 'running', running: true }),
      node({ id: 'gated', gate: { kind: 'manual', since: null } }),
    ]).map((item: NodeReading) => item.id)
    expect(ranked[0]).toBe('gated')
  })
})

describe('bucketOf — one vocabulary for every mark', () => {
  it('reads gate, then running, then completion, then todo', () => {
    expect(bucketOf(node({ id: 'g', gate: { kind: 'manual', since: null } }))).toBe('gate')
    expect(bucketOf(node({ id: 's', gate: { kind: 'shelved', since: null } }))).toBe('shelved')
    expect(bucketOf(node({ id: 'r', running: true }))).toBe('run')
    expect(bucketOf(node({ id: 'd', state: 'completed' }))).toBe('done')
    expect(bucketOf(node({ id: 't' }))).toBe('todo')
  })
})

describe('tokens.css — the ladder is rooted, or nothing paints', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  // Comments are stripped first: this sheet explains in prose why `body`/`:root` would be wrong, and a test that
  // read the prose as CSS would fail on its own documentation.
  const css = readFileSync(join(here, '..', 'src', 'client', 'board', 'tokens.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const selectors = [...css.matchAll(/([^{}]+)\{/g)]
    .map(match => match[1]!.trim())
    .filter(selector => selector !== '' && !selector.startsWith('@'))
    // `@keyframes` steps are not element selectors.
    .filter(selector => !/^(from|to|\d+(?:\.\d+)?%)$/i.test(selector))

  it('roots every selector at .superworker-page', () => {
    expect(selectors.length).toBeGreaterThan(0)
    const stray = selectors.filter(selector => selector.split(',').some(one => !one.trim().startsWith('.superworker-page')))
    expect(stray).toEqual([])
  })

  it('declares no rule on :root, body or html, so nothing leaks onto the host shell', () => {
    const leaking = selectors.filter(selector => /(^|,)\s*(:root|body|html)\s*(,|$)/.test(selector))
    expect(leaking).toEqual([])
  })
})
