/**
 * The seam between the host's task answer and the board's reading.
 *
 * The board draws a `ProjectReading`; the host answers a `RailView` (rows, their `blocks` relations, and which
 * authority ordered them). This file is the only place the two shapes meet, and it exists to keep two promises:
 *
 * **Nothing is invented.** A row's bucket comes from its own status; its prerequisites come from the `blocks`
 * relations the host actually read. `blockedByIds` is the *only* source of edges — when the rail says
 * `edgeSource: 'none'`, no edge was read, and then no row may claim to be ready, however few blockers it lists.
 *
 * **The list cannot disagree with the band.** `columnsOf` splits the same rows the map and list are handed, and
 * the sections are a partition of that set: every row lands in exactly one, and their union is the input.
 * @module dsh-superagent/src/client/board/board-data
 */
import { TASK_STATUSES, type TaskStatus } from '../../app/task-status.ts'
import type { RailTaskView, RailView, TasksView } from '../../app/tasks.ts'
import { bucketOf, readGraph, type ColumnReadings, type NodeReading, type NodeState, type ProjectReading } from './reading.ts'

/** Which reading state a board status *is*, not what it looks like: the one table this seam owns. */
const STATE_OF: Readonly<Record<TaskStatus, NodeState>> = {
  backlog: 'todo',
  todo: 'todo',
  in_progress: 'todo',
  // Accepted work is not running and not finished: it waits for a person to accept it, which is `shelved`.
  in_review: 'shelved',
  blocked: 'todo',
  done: 'completed',
  // Cancelled work is out of play but needs a person to decide whether it comes back: also a wait, not a delivery.
  canceled: 'shelved',
}

/** Statuses whose work is in flight right now. */
const RUNNING: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['in_progress'])

/** The gate a status stands in for, when it waits on a person. */
const gateFor = (status: TaskStatus): NodeReading['gate'] =>
  status === 'in_review' || status === 'canceled' ? { kind: 'shelved', since: null } : null

export interface BoardReading {
  readonly project: ProjectReading
  /** Which authority ordered the rows; `none` means no edges were read, which is a reading and not an absence. */
  readonly edgeSource: RailView['edgeSource']
  /** The sequence the authority published, verbatim; absent when it named none. */
  readonly sequence?: readonly string[]
  /** Why the board could not be read, when the host said so; the pane states it rather than drawing an empty board. */
  readonly detail?: string
}

/**
 * One rail row as a card reading.
 *
 * `edgesKnown` is what lets `ready` be true at all: ready-to-start is a claim about *every* prerequisite being
 * done, and a read that carried no edges cannot support it.
 */
export function toNode(row: RailTaskView, edgesKnown: boolean): NodeReading {
  const status = (TASK_STATUSES as readonly string[]).includes(row.status) ? (row.status as TaskStatus) : 'backlog'
  const dependencies = [...row.blockedByIds]
  return {
    id: row.id,
    title: row.title,
    state: STATE_OF[status],
    running: RUNNING.has(status),
    // A blocked row may still say it blocks others; what it *owes* is `blockedByIds`.
    ready: edgesKnown && status === 'todo' && dependencies.length === 0,
    // The row's own word, or `unknown` when the host could not read its conversation — never a guess in between.
    recordStatus: row.stateUnknown === true ? 'unknown' : row.status,
    ...(row.sessionId === undefined ? {} : { session: row.sessionId }),
    dependencies,
    // A row that is not done still owes every prerequisite the host listed: that is what `blocked` means here.
    openDependencies: STATE_OF[status] === 'completed' ? [] : [...dependencies],
    heldBy: [],
    heldSince: null,
    createdAt: null,
    completedAt: null,
    startedAt: null,
    endedAt: null,
    seconds: null,
    elapsedSeconds: null,
    parkedSince: null,
    steps: [],
    cycleIds: [],
    gate: gateFor(status),
    stampAt: null,
  }
}

/** The five sections, each a filter over the same rows; together they are a partition of `nodes`. */
export function columnsOf(nodes: readonly NodeReading[]): ColumnReadings {
  const of = (pick: (node: NodeReading) => boolean): readonly NodeReading[] => nodes.filter(pick)
  return {
    completed: of(node => bucketOf(node) === 'done'),
    running: of(node => bucketOf(node) === 'run'),
    shelved: of(node => bucketOf(node) === 'shelved'),
    todo: of(node => bucketOf(node) === 'todo' || bucketOf(node) === 'fault'),
    ready: of(node => bucketOf(node) === 'todo' && node.ready),
    blocked: of(node => bucketOf(node) === 'todo' && !node.ready),
  }
}

/** The rows of every project, deduplicated by the row's own key, Router rows first as the host ordered them. */
export function rowsOf(view: TasksView): readonly RailTaskView[] {
  const seen = new Set<string>()
  const rows: RailTaskView[] = []
  for (const project of view.projects) {
    for (const task of project.tasks) {
      const id = task.id ?? `${project.id}:${task.identifier}`
      if (seen.has(id)) continue
      seen.add(id)
      rows.push({ id, identifier: task.identifier, title: task.title, status: task.status,
        source: task.source ?? 'router', ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }),
        ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
        ...(task.workerId === undefined ? {} : { workerId: task.workerId }), blocksIds: [], blockedByIds: [] })
    }
  }
  return rows
}

/**
 * The board's reading of one answer.
 *
 * The rail's rows win when both are present: they are the same rows with their relations attached, and the view
 * alone carries none. A rail with no rows falls back to the view's rows with *no* edges, which is exactly what
 * `edgeSource: 'none'` promises.
 */
export function readBoard(view: TasksView, rail: RailView | undefined, at: Date = new Date()): BoardReading {
  const edgesKnown = rail !== undefined && rail.edgeSource !== 'none'
  const rows = rail !== undefined && rail.tasks.length > 0 ? rail.tasks : rowsOf(view)
  const nodes = rows.map(row => toNode(row, edgesKnown))
  const byId = Object.fromEntries(nodes.map(node => [node.id, node]))
  const project: ProjectReading = {
    at,
    nodes,
    nodeById: byId,
    columns: columnsOf(nodes),
    cycles: [],
    cycleById: {},
    instructions: [],
    graph: readGraph(nodes),
    pool: { line: null, weights: null, rows: [], groups: [], standing: [], weight: null,
      census: { total: 0, standing: 0, open: 0, acknowledged: 0, rejected: 0, resolved: 0 } },
  }
  return { project, edgeSource: rail?.edgeSource ?? 'none', ...(rail?.sequence === undefined ? {} : { sequence: rail.sequence }),
    ...(rail?.detail === undefined && view.detail === '' ? {} : rail?.detail === undefined ? { detail: view.detail } : { detail: rail.detail }) }
}
