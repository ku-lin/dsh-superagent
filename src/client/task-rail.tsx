/**
 * The Router's task pane: the board's work, drawn as a node map and as a state-grouped list.
 *
 * What the person asked for is "what step is this on" and "where is the work stuck". A flat list answers neither, and a
 * single vertical spine only answers it for one chain — a board forks and rejoins through real `blocks` edges. So the
 * pane keeps the board's own order (`trackOrder` still decides it, and is what the tests pin) and hands the rows to
 * `Workboard`, which draws the same rows twice from two sides: a dependency map for the shape of the work, a list for
 * the exact next thing to do. Both drawings read one state classification, so the counts cannot disagree with either.
 *
 * The order is the board's own. `loadRailTasks` reads `task.detail` for every open row and keeps its `blocks` edges, so a
 * step waits on the steps that actually block it — not on a status band. Only when the board carries no usable edge for a
 * step does status decide, and the header says which of the two produced the order, so the claim is never overstated.
 *
 * The pane lives in the right column as its own tab, so it never narrows a conversation title or a worker name.
 * @module dsh-superagent/src/client/task-rail
 */
import { useCallback, useEffect, useState } from 'react'
import { RouterTrace } from './router-trace.tsx'
import { visiblePoll } from './visible-poll.ts'
import { loadRailTasks, type RailResult, type RailTask } from './task-rail-data.ts'
import { Workboard } from './workboard.tsx'
import type { T } from './text.ts'

/** How often the track re-reads the board. A poll, not a stream: the board's feed is a separate contract. */
const POLL_MS = 30_000

/** Fallback order when the board's edges do not reach a row. */
const RANK: Record<string, number> = { in_progress: 0, blocked: 1, in_review: 2, todo: 3, backlog: 4 }

/** Whether a status is finished work, which the spine collapses into one cap instead of one node each. */
const finished = (status: string): boolean => status === 'done' || status === 'canceled'

/** Whether a status interrupts the spine: work that cannot proceed until somebody clears it. */
const interrupting = (status: string): boolean => status === 'blocked'

/**
 * Order the open work along its real dependencies.
 *
 * A row becomes ready only once every row that blocks it is finished or already placed; ties fall back to status rank and
 * then to identifier, so the result is deterministic. Rows caught in a cycle are appended in fallback order rather than
 * dropped — a cycle is a board mistake, and hiding the work would be worse than showing it out of order.
 * @param tasks - every row the read returned, finished work included.
 * @returns the open rows in track order, and how much of the order came from real edges.
 */
export function trackOrder(tasks: readonly RailTask[]): {
  open: readonly RailTask[]
  done: number
  now: RailTask | undefined
  edged: number
} {
  const done = tasks.filter(task => finished(task.status)).length
  const open = tasks.filter(task => !finished(task.status))
  const byId = new Map(open.map(task => [task.id ?? task.identifier, task]))
  const placed = new Set<string>()
  const ordered: RailTask[] = []
  const rank = (task: RailTask): number => RANK[task.status] ?? 9
  const key = (task: RailTask): string => task.id ?? task.identifier
  let edged = 0
  // Kahn's algorithm over the open rows: repeatedly take every row whose blockers are all resolved.
  while (ordered.length < open.length) {
    const ready = open.filter(task => !placed.has(key(task))
      && task.blockedByIds.every(id => !byId.has(id) || placed.has(id)))
    if (ready.length === 0) break
    ready.sort((left, right) => rank(left) - rank(right) || left.identifier.localeCompare(right.identifier))
    for (const task of ready) {
      if (task.blockedByIds.length > 0) edged += 1
      placed.add(key(task))
      ordered.push(task)
    }
  }
  const stuck = open.filter(task => !placed.has(key(task)))
    .sort((left, right) => rank(left) - rank(right) || left.identifier.localeCompare(right.identifier))
  const all = [...ordered, ...stuck]
  const current = all.find(task => task.status === 'in_progress')
    ?? all.find(task => task.status === 'in_review')
    ?? all.find(task => interrupting(task.status))
  return { open: all, done, now: current, edged }
}

/** The reader's pick of drawing survives a pane remount, the way the rail's own switches did. */
const MODE_KEY = 'dsh-superagent/tasks.mode.v1'

/** Which drawing to stand up first: the map, unless this reader picked the list last time. */
function storedMode(): 'map' | 'list' {
  try { return sessionStorage.getItem(MODE_KEY) === 'list' ? 'list' : 'map' } catch { return 'map' }
}

/**
 * Which authority produced the order, in one sentence.
 *
 * Three answers, not two. A run's rounds are a real order even when no card carries a `blocks` edge, so a two-way
 * "edges or status" sentence printed 「看板无依赖边，按状态排序」 above columns that were rounds — each half true, the
 * pair a contradiction. A live instance is what showed it; this function is what keeps it from coming back.
 * @param result - the read.
 * @param edged - how many rows carried a real `blocks` edge.
 * @param t - the translator.
 * @returns the sentence to print above the board.
 */
export function orderStatement(result: RailResult, edged: number, t: T): string {
  if (result.sequence !== undefined) return t('taskIteratorOrderByRounds', { count: String(result.sequence.length) })
  return edged === 0 ? t('taskIteratorOrderByStatus') : t('taskIteratorOrderByEdges', { count: String(edged) })
}

/**
 * Render the board and keep it current.
 *
 * An unreadable board is stated in place: an empty map would read as "nothing is open", which is the one wrong answer
 * this pane must never give.
 * @param props - the panel translator.
 * @returns the pane body.
 */
export function TaskRail({ t }: { t: T }) {
  const [result, setResult] = useState<RailResult | undefined>(undefined)
  const [at, setAt] = useState<string | undefined>(undefined)
  const [mode, setMode] = useState<'map' | 'list'>(storedMode)
  const pick = useCallback((next: 'map' | 'list'): void => {
    setMode(next)
    try { sessionStorage.setItem(MODE_KEY, next) } catch { /* The pick is a convenience. */ }
  }, [])
  useEffect(() => {
    let live = true
    const stop = visiblePoll(async () => {
      await loadRailTasks().then(next => {
        if (!live) return
        setResult(next)
        setAt(new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }))
      }, (failure: unknown) => { if (live) setResult({ tasks: [], error: String(failure), hasEdges: false }) })
    }, POLL_MS)
    return () => { live = false; stop() }
  }, [])
  if (result === undefined) return <div className="dt-iter"><p className="dt-iter-hint">{t('loading')}</p></div>
  const separator = ' · '
  const { edged } = trackOrder(result.tasks)
  const groups = [...new Set(result.tasks.map(task => task.project).filter((value): value is string => Boolean(value)))]
  return <div className="dt-iter dt-workboard">
    <div className="dt-iter-head">
      <span className="dt-iter-head-title">{t('taskIteratorTitle')}</span>
      <span className="dt-iter-head-meta">{groups.length ? groups.join(separator) : 'Router Workspace'}</span>
      <span className="dt-creator-live"><i /> LIVE <small>{at ?? ''}</small></span>
    </div>
    {result.error === undefined ? null
      : <p className="dt-iter-error" role="status">{t('taskRailError', { detail: result.error })}</p>}
    {/* A merge that could not read every board says which one it missed: a track missing a board reads exactly like a
        complete one, and its silence about that board's steps would be taken for "they are done". */}
    {(result.unreadable ?? []).length === 0 ? null
      : <p className="dt-iter-error" role="status">{t('taskRailUnreadable', { detail: (result.unreadable ?? []).join(separator) })}</p>}
    {(result.truncated ?? []).length === 0 ? null
      : <p className="dt-iter-warn" role="status">{t('taskRailTruncated', { detail: (result.truncated ?? []).join(separator) })}</p>}
    {/* Edges that could not be read are unknown, not absent: without this the map below would look grounded when it is
        not, and a step would silently jump its blockers. */}
    {(result.relationsUnread ?? []).length === 0 ? null
      : <p className="dt-iter-warn" role="status">{t('taskIteratorEdgesUnread', { detail: (result.relationsUnread ?? []).join(separator) })}</p>}
    {/* Which authority produced the order, said once above both drawings. Three answers, not two: a run's rounds are an
        order even when no card carries a `blocks` edge, and calling that "ordered by status" while the columns are
        rounds is the one contradiction this line must never print. */}
    <p className="dt-iter-head-meta" title={t('taskIteratorOrderHint')}>
      {orderStatement(result, edged, t)}
    </p>
    <Workboard result={result} t={t} mode={mode} onMode={pick} />
    {/* The other half of "what step is this": what the Router is actually doing, from its own committed events, so a
        person does not have to read the conversation to tell work in flight from a spiral. */}
    <RouterTrace t={t} />
  </div>
}
