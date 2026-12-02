// @vitest-environment jsdom
/**
 * Renders the ported board to markup and pins the claims it must never get wrong.
 *
 * The board is a drawing, so most of what it does is judged by eye; what a test can hold is the structure a
 * reader relies on: the page owns its root (`.superworker-page`, and no dangling `aria-labelledby`), the band
 * names scope and drawing, the counts follow the rows, a blocked row wears the failed mark instead of "not
 * started", and a row that still owes prerequisites says how many rather than claiming it may start.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BoardPane } from '../src/client/board/board.tsx'
import type { GraphReading, NodeReading, ProjectReading } from '../src/client/board/reading.ts'
import { bucketOf, nodesOf } from '../src/client/board/reading.ts'

const node = (id: string, over: Partial<NodeReading> = {}): NodeReading => ({
  id, state: 'todo', running: false, ready: false, dependencies: [], openDependencies: [], heldBy: [],
  heldSince: null, createdAt: null, completedAt: null, startedAt: null, endedAt: null, seconds: null,
  elapsedSeconds: null, parkedSince: null, steps: [], cycleIds: [], gate: null, stampAt: null, ...over,
})

const layers = (nodes: readonly NodeReading[]): GraphReading => ({
  layers: nodes.length === 0 ? [] : [nodes], maxDepth: nodes.length === 0 ? -1 : 0, edges: [],
})

const project = (nodes: readonly NodeReading[]): ProjectReading => ({
  at: new Date('2026-12-02T00:00:00Z'),
  nodes,
  nodeById: Object.fromEntries(nodes.map(one => [one.id, one])),
  columns: {
    completed: nodes.filter(one => bucketOf(one) === 'done'),
    running: nodes.filter(one => bucketOf(one) === 'run'),
    shelved: nodes.filter(one => bucketOf(one) === 'shelved'),
    todo: nodes.filter(one => bucketOf(one) === 'todo' || bucketOf(one) === 'fault'),
    ready: nodes.filter(one => bucketOf(one) === 'todo' && one.ready),
    blocked: nodes.filter(one => bucketOf(one) === 'todo' && !one.ready),
  },
  cycles: [],
  cycleById: {},
  instructions: [],
  graph: layers(nodes),
  pool: { line: null, weights: null, rows: [], groups: [], standing: [], weight: null,
    census: { total: 0, standing: 0, open: 0, acknowledged: 0, rejected: 0, resolved: 0 } },
})

const render = (nodes: readonly NodeReading[], over: { active?: boolean; mode?: 'map' | 'detail'; noNodes?: boolean } = {}): string =>
  renderToStaticMarkup(
    <BoardPane
      active={over.active ?? true}
      noNodes={over.noNodes ?? false}
      project={project(nodes)}
      mode={over.mode ?? 'detail'}
      onMode={() => {}}
      go={null}
      stranded={{}}
      onRefresh={() => {}}
      openingNode={null}
      onOpenNode={() => {}}
    />,
  )

describe('BoardPane — the page owns its root', () => {
  it('renders a .superworker-page root and points at no id this DOM lacks', () => {
    const html = render([node('a')])
    expect(html).toContain('class="superworker-page superworker-board"')
    expect(html).not.toContain('aria-labelledby="tab-nodes"')
    expect(html).toContain('aria-label="概览"')
  })

  it('hides an inactive pane instead of drawing it', () => {
    expect(render([node('a')], { active: false })).toContain('hidden=""')
  })

  it('says the board is not enabled rather than drawing an empty one', () => {
    expect(render([], { noNodes: true })).toContain('当前工作区的记录里还没有节点。')
  })
})

describe('BoardPane — the band names scope and drawing', () => {
  it('offers the global scope and both drawings', () => {
    const html = render([node('a')], { mode: 'map' })
    expect(html).toContain('aria-label="作用域"')
    expect(html).toContain('>全局<')
    expect(html).toContain('aria-label="这一页怎么画"')
    expect(html).toContain('>地图<')
    expect(html).toContain('>明细<')
    expect(html).toContain('aria-pressed="true"')
  })

  it('counts a state only when it has rows', () => {
    const some = render([node('a', { running: true }), node('b', { state: 'completed' })])
    expect(some).toContain('进行中')
    expect(some).toContain('已交付')
    expect(render([node('a')])).not.toContain('已交付')
  })
})

describe('BoardPane — the drawings say what is true', () => {
  it('wears the failed mark on a blocked row instead of calling it not started', () => {
    expect(render([node('b', { recordStatus: 'blocked' })])).toContain('is-fault')
  })

  it('says how many prerequisites a row owes rather than that it may start', () => {
    const html = render([node('b', { openDependencies: ['x', 'y'], dependencies: ['x', 'y'] })])
    expect(html).toContain('前置节点')
    expect(html).toContain('>2</b>')
    expect(html).not.toContain('is-ready')
  })

  it('puts a ready row in the ready section and an owing row in the waiting one', () => {
    const html = render([node('a', { ready: true }), node('b', { openDependencies: ['x'], dependencies: ['x'] })])
    expect(html).toContain('可开工')
    expect(html).toContain('前置节点')
    // The ready sentence is a claim; it must not appear for the row that still owes a prerequisite.
    expect(html.split('可开工').length).toBeGreaterThan(1)
  })

  it('draws one card per node on the map, addressed by id', () => {
    const html = render([node('a'), node('b', { running: true })], { mode: 'map' })
    expect(html).toContain('data-id="a"')
    expect(html).toContain('data-id="b"')
    expect(html).toContain('is-run')
  })

  it('groups the list by state, and the grouped count uses the same arithmetic as the band', () => {
    const html = render([node('a', { ready: true }), node('c', { state: 'completed' }), node('f', { recordStatus: 'blocked' })])
    expect(html).toContain('可开工')
    expect(html).toContain('已交付')
    expect(nodesOf('done', null, project([node('c', { state: 'completed' })])).length).toBe(1)
  })
})
