/**
 * Pins the seam between the host's task answer and the board's reading.
 *
 * The two claims this file exists for: a status means one reading and no other (so a blocked row cannot be drawn
 * as "not started", and accepted work cannot look finished), and `ready` is never claimed on a read that carried
 * no edges. The third is arithmetic: the five sections partition the rows, so the band's counts cannot disagree
 * with the list under them.
 */
import { describe, expect, it } from 'vitest'
import { TASK_STATUSES, type TaskStatus } from '../src/app/task-status.ts'
import type { RailTaskView, RailView, TasksView } from '../src/app/tasks.ts'
import { columnsOf, readBoard, rowsOf, toNode } from '../src/client/board/board-data.ts'
import { bucketOf, type NodeReading } from '../src/client/board/reading.ts'

const row = (over: Partial<RailTaskView> & { id: string }): RailTaskView => ({
  identifier: over.id.toUpperCase(), title: `task ${over.id}`, status: 'todo', source: 'router',
  blocksIds: [], blockedByIds: [], ...over,
})
const view = (rows: RailTaskView[]): TasksView => ({
  available: true, detail: '', at: new Date().toISOString(),
  projects: [{ id: 'p', key: 'P', name: 'project', tasks: rows.map(one => ({
    identifier: one.identifier, title: one.title, status: one.status as TaskStatus, priority: 'none',
    updatedAt: new Date().toISOString(), id: one.id,
  })) }],
})
const rail = (rows: readonly RailTaskView[], edgeSource: RailView['edgeSource'] = 'taskboard', sequence?: readonly string[]): RailView => ({
  at: new Date().toISOString(), order: edgeSource === 'rounds' ? 'rounds' : 'status', edgeSource, tasks: rows,
  ...(sequence === undefined ? {} : { sequence }),
})

describe('toNode — one status, one reading', () => {
  it('maps every board status to a state, so none falls through to a default', () => {
    for (const status of TASK_STATUSES) {
      const node = toNode(row({ id: status, status }), true)
      expect(['todo', 'shelved', 'completed'], status).toContain(node.state)
    }
  })

  it('draws blocked work as a fault, never as "not started"', () => {
    expect(bucketOf(toNode(row({ id: 'b', status: 'blocked' }), true))).toBe('fault')
    expect(bucketOf(toNode(row({ id: 't', status: 'todo' }), true))).toBe('todo')
  })

  it('treats accepted and cancelled work as a wait for a person, not as delivered', () => {
    expect(bucketOf(toNode(row({ id: 'r', status: 'in_review' }), true))).toBe('shelved')
    expect(bucketOf(toNode(row({ id: 'c', status: 'canceled' }), true))).toBe('shelved')
    expect(bucketOf(toNode(row({ id: 'd', status: 'done' }), true))).toBe('done')
  })

  it('marks only in-progress work as running', () => {
    expect(toNode(row({ id: 'a', status: 'in_progress' }), true).running).toBe(true)
    expect(toNode(row({ id: 'b', status: 'todo' }), true).running).toBe(false)
  })

  it('takes its prerequisites from blockedByIds and nothing else', () => {
    const node = toNode(row({ id: 'x', status: 'blocked', blockedByIds: ['a', 'b'] }), true)
    expect(node.dependencies).toEqual(['a', 'b'])
    expect(node.openDependencies).toEqual(['a', 'b'])
  })
})

describe('ready — only a read that carried edges may claim it', () => {
  it('refuses to call anything ready when the rail read no edges', () => {
    const board = readBoard(view([row({ id: 'a', status: 'todo' })]), rail([row({ id: 'a', status: 'todo' })], 'none'))
    expect(board.project.nodes.every(node => node.ready === false)).toBe(true)
    expect(board.edgeSource).toBe('none')
  })

  it('calls an unblocked, not-started row ready once edges were read', () => {
    const board = readBoard(view([row({ id: 'a', status: 'todo' })]), rail([row({ id: 'a', status: 'todo' })], 'taskboard'))
    expect(board.project.nodes[0]!.ready).toBe(true)
  })

  it('keeps a row with a blocker not ready even when edges were read', () => {
    const board = readBoard(view([row({ id: 'b', status: 'blocked', blockedByIds: ['a'] })]),
      rail([row({ id: 'a' }), row({ id: 'b', status: 'blocked', blockedByIds: ['a'] })], 'taskboard'))
    expect(board.project.nodes.find(node => node.id === 'b')!.ready).toBe(false)
  })
})

describe('columnsOf — the sections partition the rows', () => {
  const mix = (): readonly NodeReading[] => [
    toNode(row({ id: 'run', status: 'in_progress' }), true),
    toNode(row({ id: 'gate', status: 'in_review' }), true),
    toNode(row({ id: 'fault', status: 'blocked', blockedByIds: ['run'] }), true),
    toNode(row({ id: 'ready', status: 'todo' }), true),
    toNode(row({ id: 'wait', status: 'todo', blockedByIds: ['fault'] }), true),
    toNode(row({ id: 'done', status: 'done' }), true),
  ]

  it('puts every row in exactly one non-nested section', () => {
    const nodes = mix()
    const columns = columnsOf(nodes)
    const union = [...columns.completed, ...columns.running, ...columns.shelved, ...columns.todo]
    expect(union.map(node => node.id).sort()).toEqual(nodes.map(node => node.id).sort())
    expect(new Set(union.map(node => node.id)).size).toBe(nodes.length)
  })

  it('splits the not-started section into ready and owing, covering its not-started rows exactly', () => {
    const nodes = mix()
    const columns = columnsOf(nodes)
    expect(columns.ready.map(node => node.id)).toEqual(['ready'])
    expect(columns.blocked.map(node => node.id)).toEqual(['wait'])
    // The `todo` column is the not-started bucket *and* the port's failed bucket; ready/owing split only the former.
    expect([...columns.ready, ...columns.blocked].map(node => node.id).sort()).toEqual(['ready', 'wait'])
    expect(columns.todo.map(node => node.id).sort()).toEqual(['fault', 'ready', 'wait'])
  })
})

describe('readBoard — the rail wins, and its provenance is passed through', () => {
  it('uses the rail rows when it has them, and the view when it does not', () => {
    const withRail = readBoard(view([row({ id: 'a' })]), rail([row({ id: 'a', title: 'from rail' })], 'rounds'))
    expect(withRail.project.nodes[0]!.title).toBe('from rail')
    const withoutRail = readBoard(view([row({ id: 'a', title: 'from view' })]), undefined)
    expect(withoutRail.project.nodes[0]!.title).toBe('from view')
    expect(withoutRail.edgeSource).toBe('none')
  })

  it('passes the sequence through verbatim, and says when no authority named one', () => {
    expect(readBoard(view([]), rail([], 'rounds', ['r1', 'r2'])).sequence).toEqual(['r1', 'r2'])
    expect(readBoard(view([]), rail([], 'none')).sequence).toBeUndefined()
  })

  it('reports the host detail instead of drawing an empty board in silence', () => {
    const board = readBoard({ available: false, detail: 'dsh-superagent 未响应', at: new Date().toISOString(), projects: [] }, undefined)
    expect(board.detail).toBe('dsh-superagent 未响应')
    expect(board.project.nodes).toEqual([])
  })

  it('builds edges from the rows the host listed, one per real relation', () => {
    const board = readBoard(view([row({ id: 'a' }), row({ id: 'b', blockedByIds: ['a'] })]),
      rail([row({ id: 'a' }), row({ id: 'b', blockedByIds: ['a'] })], 'taskboard'))
    expect(board.project.graph.edges).toEqual([{ from: 'a', to: 'b', span: 1 }])
  })

  it('falls back to the view rows when the rail is empty, and claims no readiness for them', () => {
    expect(rowsOf(view([row({ id: 'a' })])).map(one => one.id)).toEqual(['a'])
    // No rail at all, or a rail that read no edges: the rows are drawn, and none is called ready.
    expect(readBoard(view([row({ id: 'a' })]), rail([], 'none')).project.nodes[0]!.ready).toBe(false)
    expect(readBoard(view([row({ id: 'a' })]), undefined).project.nodes[0]!.ready).toBe(false)
  })
})
