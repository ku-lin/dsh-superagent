// @vitest-environment jsdom
/**
 * The list's long-list gate: a handful of rows is rendered whole, a few hundred are windowed, and either way the
 * rows keep business keys (a node's id) so a re-render cannot remount the list. ui-notes 011 asks for exactly that
 * order — do not virtualise a small list, do virtualise a long one.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BoardPane } from '../src/client/board/board.tsx'
import { VIRTUAL_MIN } from '../src/client/board/detail.tsx'
import type { GraphReading, NodeReading, ProjectReading } from '../src/client/board/reading.ts'
import { bucketOf } from '../src/client/board/reading.ts'

const node = (id: string): NodeReading => ({
  id, title: `task ${id}`, state: 'todo', running: false, ready: false, dependencies: [], openDependencies: [],
  heldBy: [], heldSince: null, createdAt: null, completedAt: null, startedAt: null, endedAt: null, seconds: null,
  elapsedSeconds: null, parkedSince: null, steps: [], cycleIds: [], gate: null, stampAt: null,
})

const project = (nodes: readonly NodeReading[]): ProjectReading => ({
  at: new Date('2026-12-04T00:00:00Z'),
  nodes,
  nodeById: Object.fromEntries(nodes.map(one => [one.id, one])),
  columns: {
    completed: [], running: [], shelved: [], todo: nodes, ready: [], blocked: nodes,
  },
  cycles: [],
  cycleById: {},
  instructions: [],
  graph: { layers: [nodes], maxDepth: 0, edges: [] } as GraphReading,
  pool: { line: null, weights: null, rows: [], groups: [], standing: [], weight: null,
    census: { total: 0, standing: 0, open: 0, acknowledged: 0, rejected: 0, resolved: 0 } },
})

const render = (count: number): string => renderToStaticMarkup(
  <BoardPane active noNodes={false} project={project(Array.from({ length: count }, (_, index) => node(`t-${index}`)))}
    mode="detail" onMode={() => {}} go={null} stranded={{}} onRefresh={() => {}} openingNode={null} onOpenNode={() => {}} />,
)
const rows = (html: string): number => (html.match(/class="superworker-row /g) ?? []).length

describe('the list draws a small set whole and a long set windowed', () => {
  it('renders every row below the gate', () => {
    expect(rows(render(40))).toBe(40)
    expect(40).toBeLessThan(VIRTUAL_MIN)
  })

  it('mounts only a window of a long list, and never zero rows', () => {
    const mounted = rows(render(260))
    expect(mounted).toBeGreaterThan(0)
    expect(mounted).toBeLessThan(260)
  })

  it('keeps the scroll height honest with spacers, so the bar does not lie', () => {
    const html = render(260)
    // A spacer above the window and one below it: the rest of the list still occupies its estimated height.
    expect(html).toMatch(/aria-hidden="true"[^>]*style="height:\d+px"|style="height:\d+px"[^>]*aria-hidden="true"/)
  })
})
