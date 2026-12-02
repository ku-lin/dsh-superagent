/**
 * The board's data hook: one read per announced change, never a poll of its own.
 *
 * The host announces task changes on the live revision (`revisions.tasks`), the same signal the task list already
 * follows. Reading on that number means one fetch per change, and no timer that keeps a hidden pane awake. A
 * failed read is reported as a `detail` the pane states, not as an empty board — an unreadable board and a board
 * with no rows are different readings, and the pane must not confuse them.
 * @module dsh-superagent/src/client/board/use-tasks-reading
 */
import * as React from 'react'
import type { RailView, TasksView } from '../../app/tasks.ts'
import { useLive } from '../live.ts'
import { readBoard, type BoardReading } from './board-data.ts'

/** What one board read needs from the host: the task view and, when the rail answers, its rows with relations. */
export type BoardLoader = () => Promise<{ tasks: TasksView; rail?: RailView }>

export interface TasksReadingState extends BoardReading {
  /** True until the first answer for the current revision has landed. */
  readonly loading: boolean
}

/** Reads the board for the current task revision. `fallbackDetail` is the sentence to show if the read throws. */
export function useTasksReading(load: BoardLoader, fallbackDetail: string): TasksReadingState {
  const live = useLive()
  const revision = live.revisions['tasks'] ?? 0
  const [state, setState] = React.useState<TasksReadingState>(() => ({
    ...readBoard({ available: false, detail: '', at: new Date().toISOString(), projects: [] }, undefined), loading: true,
  }))

  React.useEffect(() => {
    let live = true
    const at = new Date()
    load().then(({ tasks, rail }) => {
      if (!live) return
      setState({ ...readBoard(tasks, rail, at), loading: false })
    }).catch((error: unknown) => {
      if (!live) return
      const detail = error instanceof Error && error.message !== '' ? error.message : fallbackDetail
      setState({
        project: { at, nodes: [], nodeById: {}, columns: columns(), cycles: [], cycleById: {}, instructions: [],
          graph: { layers: [], maxDepth: -1, edges: [] },
          pool: { line: null, weights: null, rows: [], groups: [], standing: [], weight: null,
            census: { total: 0, standing: 0, open: 0, acknowledged: 0, rejected: 0, resolved: 0 } } },
        edgeSource: 'none', detail, loading: false,
      })
    })
    return () => { live = false }
  }, [revision, load, fallbackDetail])

  return state
}

/** The empty partition, for a read that failed before any row existed. */
function columns() {
  const none: readonly never[] = []
  return { completed: none, running: none, shelved: none, todo: none, ready: none, blocked: none }
}
