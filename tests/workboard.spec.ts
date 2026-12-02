/**
 * The work board's geometry, pinned: the map is only honest if a row's column really is its depth behind its blockers,
 * and if a cycle is cut rather than hung on. Placement is asserted on the invariants a reader can check by eye — no two
 * cards share a cell, every line joins two placed cards — rather than on exact pixel offsets, which are a design value.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Workboard, depthsOf, placeOf } from '../src/client/workboard.tsx'
import type { RailResult, RailTask } from '../src/client/task-rail-data.ts'
import { zh } from '../src/client/locales.ts'
import type { T } from '../src/client/text.ts'

/** The panel's own dictionary with its placeholders filled, so an assertion reads the sentence a person would. */
const t = ((key: string, values?: Record<string, unknown>): string => {
  const pattern = (zh as Record<string, string>)[key] ?? key
  return values === undefined ? pattern
    : pattern.replace(/\{(\w+)\}/g, (_whole, name: string) => String(values[name] ?? `{${name}}`))
}) as unknown as T

/** What the board would draw for a read, as HTML, without mounting it. */
function drawn(result: RailResult, mode: 'map' | 'list' = 'list'): string {
  return renderToStaticMarkup(createElement(Workboard, { result, t, mode, onMode: () => {} }))
}

/** One board row, with only the fields the geometry reads. */
function row(identifier: string, status: string, blockedByIds: readonly string[] = [],
  blocksIds: readonly string[] = []): RailTask {
  return { identifier, id: identifier, title: `task ${identifier}`, status, blocksIds, blockedByIds }
}

describe('depthsOf', () => {
  it('puts a row one column behind every row that blocks it', () => {
    const { depth, max } = depthsOf([row('A', 'in_progress'), row('B', 'todo', ['A']), row('C', 'todo', ['B'])])
    expect([depth.get('A'), depth.get('B'), depth.get('C')]).toEqual([0, 1, 2])
    expect(max).toBe(2)
  })

  it('takes the deepest blocker, not the first one it meets', () => {
    const { depth } = depthsOf([row('A', 'done'), row('B', 'todo', ['A']), row('C', 'todo', ['A', 'B'])])
    expect(depth.get('C')).toBe(2)
  })

  it('ignores a blocker that is not on the board, so a filtered row cannot push the rest right', () => {
    const { depth } = depthsOf([row('A', 'todo', ['GONE'])])
    expect(depth.get('A')).toBe(0)
  })

  it('cuts a cycle instead of recursing forever', () => {
    // A mutual pair is a board mistake. The back edge is dropped, so the ring cannot spiral outwards for ever and both
    // rows still get a column.
    const { depth, max } = depthsOf([row('A', 'todo', ['B']), row('B', 'todo', ['A'])])
    expect(depth.size).toBe(2)
    expect(max).toBeLessThanOrEqual(1)
  })
})

describe('placeOf', () => {
  const rows = [row('A', 'in_progress'), row('B', 'todo', ['A']), row('C', 'blocked', ['A'])]

  it('gives every row its own cell', () => {
    const { placed } = placeOf(rows)
    const cells = placed.map(one => `${one.x}:${one.y}`)
    expect(new Set(cells).size).toBe(rows.length)
  })

  it('draws a line only between two rows it placed, and one per real blocker', () => {
    const { placed, edges } = placeOf(rows)
    expect(edges).toHaveLength(2)
    const keys = new Set(placed.map(one => one.task.identifier))
    for (const edge of edges) {
      expect(keys.has(edge.from.task.identifier)).toBe(true)
      expect(keys.has(edge.to.task.identifier)).toBe(true)
    }
  })

  it('sizes the canvas to hold the deepest and the longest column', () => {
    const shallow = placeOf([row('A', 'todo')])
    const deep = placeOf(rows)
    expect(deep.width).toBeGreaterThan(shallow.width)
    expect(deep.height).toBeGreaterThan(0)
  })

  it('stacks rows of one depth downwards rather than on top of each other', () => {
    const { placed } = placeOf([row('A', 'todo'), row('B', 'todo')])
    const [first, second] = placed
    expect(first?.x).toBe(second?.x)
    expect(second?.y).toBeGreaterThan(first?.y ?? 0)
  })

  it('takes its columns from the authority when a sequence was published', () => {
    // The sequence's ordinals are the columns: 0, 1, 2 in the read. A row it never named gets the last, unnamed one,
    // because putting it in column 0 would claim it starts before everything the run planned.
    const board = placeOf([{ ...row('A', 'todo'), sequenceIndex: 0 },
      { ...row('B', 'todo'), sequenceIndex: 2 }, row('C', 'todo')], 3)
    expect(board.columns.map(one => one.index)).toEqual([0, 2, 3])
    expect(board.placed.find(one => one.task.identifier === 'C')?.column).toBe(3)
    // No `blocks` edge exists here, so there is nothing card-to-card to draw — only the between-column gates.
    expect(board.edges).toEqual([])
    expect(board.width).toBeGreaterThan(placeOf([row('A', 'todo')]).width)
  })
})

describe('Workboard', () => {
  const read = (edgeSource: 'rounds' | 'taskboard' | 'none'): RailResult => ({
    tasks: [row('A', 'in_progress'), row('B', 'blocked', ['A']), row('C', 'done')],
    hasEdges: edgeSource !== 'none', edgeSource,
  })

  it('never claims a row is ready when no authority said what precedes what', () => {
    // The one claim this pane must not make: an edge that was not read is unknown, so 「可以开始」 would be an invention.
    expect(drawn(read('none'))).not.toContain(zh.workboardDepsReady)
    expect(drawn(read('taskboard'))).toContain(zh.workboardDepsReady)
  })

  it('says how many steps gate a row, in both drawings, from the same count', () => {
    const said = zh.workboardDepsWait.replace('{count}', '1')
    expect(drawn(read('taskboard'), 'list')).toContain(said)
    expect(drawn(read('taskboard'), 'map')).toContain(said)
  })

  it('prints a count per state that is present, and only those', () => {
    const html = drawn(read('taskboard'))
    expect(html).toContain(zh.workboardBucketRun)
    expect(html).toContain(zh.workboardBucketFault)
    expect(html).toContain(zh.workboardBucketDone)
    // Nothing waits on a person and nothing is unstarted in this read: neither count may be stood up.
    expect(html).not.toContain(zh.workboardBucketGate)
    expect(html).not.toContain(zh.workboardBucketTodo)
  })

  it('turns a run\'s sequence into columns, captioned by ordinal and never by round id', () => {
    const result: RailResult = {
      tasks: [{ ...row('A', 'todo'), sequenceIndex: 0 }, { ...row('B', 'todo'), sequenceIndex: 1 },
        row('C', 'todo')],
      hasEdges: false, edgeSource: 'rounds', sequence: ['round-1', 'round-2'],
    }
    const html = drawn(result, 'map')
    // Two named columns plus the unnamed one: a row the sequence never named is not placed first.
    expect(html).toContain(zh.workboardRound.replace('{index}', '1'))
    expect(html).toContain(zh.workboardRound.replace('{index}', '2'))
    expect(html).toContain(zh.workboardUnsequenced)
    // The round ids themselves are identifiers, and an identifier is not a reading the board may print.
    expect(html).not.toContain('round-1')
  })

  it('gates what the sequence put later, and calls only its first column ready', () => {
    const result: RailResult = {
      tasks: [{ ...row('A', 'todo'), sequenceIndex: 0 }, { ...row('B', 'todo'), sequenceIndex: 2 }],
      hasEdges: false, edgeSource: 'rounds', sequence: ['r1', 'r2', 'r3'],
    }
    const html = drawn(result, 'list')
    expect(html).toContain(zh.workboardDepsReady)
    expect(html).toContain(zh.workboardDepsRound.replace('{count}', '2'))
  })

  it('draws a gate across the gap between columns, not a line between cards', () => {
    const result: RailResult = {
      tasks: [{ ...row('A', 'todo'), sequenceIndex: 0 }, { ...row('B', 'todo'), sequenceIndex: 1 }],
      hasEdges: false, edgeSource: 'rounds', sequence: ['r1', 'r2'],
    }
    const html = drawn(result, 'map')
    expect(html).toContain('sa-board-gate')
    expect(html).not.toContain('sa-board-line is-')
  })

  it('reports a second source beside the answer without borrowing its edges', () => {
    // A board’s edges are counted against the board’s own ids: stating the count is disclosure, not a merge.
    const read: RailResult = { tasks: [row('A', 'todo')], hasEdges: false, edgeSource: 'none',
      beside: { source: 'taskboard', rows: 3, edges: 2 } }
    const html = drawn(read, 'map')
    expect(html).toContain(zh.workboardBeside.replace('{count}', '2'))
    expect(html).not.toContain('sa-board-line is-')
    // An answer with an axis of its own says everything this pane may draw; the second source is not mentioned.
    expect(drawn({ ...read, edgeSource: 'rounds', sequence: ['r1'] }, 'map')).not.toContain(zh.workboardBeside.replace('{count}', '2'))
  })
})