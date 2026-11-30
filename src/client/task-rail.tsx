/**
 * The Router's task pane: a vertical iteration track driven by the board's real `blocks` edges.
 *
 * What the person asked for is "what step is this on", not "what chores exist". A list answers the second; a track
 * answers the first. So the pane draws one spine: the finished work as a single filled cap, then the work still open in
 * dependency order, with the step the Router is on right now marked as current.
 *
 * The order is the board's own. `loadRailTasks` reads `task.detail` for every open row and keeps its `blocks` edges, so a
 * step waits on the steps that actually block it — not on a status band. Only when the board carries no usable edge for a
 * step does status decide, and the header says which of the two produced the order, so the claim is never overstated.
 *
 * The pane lives in the right column as its own tab, so it never narrows a conversation title or a worker name.
 * @module dsh-superagent/src/client/task-rail
 */
import { useEffect, useState } from 'react'
import { RouterTrace } from './router-trace.tsx'
import { loadRailTasks, type RailResult, type RailTask } from './task-rail-data.ts'
import type { DshSuperagentKey } from './locales.ts'
import type { T } from './text.ts'

/** How often the track re-reads the board. A poll, not a stream: the board's feed is a separate contract. */
const POLL_MS = 30_000

/** Fallback order when the board's edges do not reach a row. */
const RANK: Record<string, number> = { in_progress: 0, blocked: 1, in_review: 2, todo: 3, backlog: 4 }

/** Whether a status is finished work, which the spine collapses into one cap instead of one node each. */
const finished = (status: string): boolean => status === 'done' || status === 'canceled'

/** Whether a status interrupts the spine: work that cannot proceed until somebody clears it. */
const interrupting = (status: string): boolean => status === 'blocked'

/** The status's own name, for the node's label and tooltip. */
function statusName(status: string, t: T): string {
  const text = t(`taskStatus.${status}` as DshSuperagentKey)
  return text === `taskStatus.${status}` ? status : text
}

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

/** One node on the spine: its state decides the dot's shape, the title's weight, and what the spine does after it. */
function Node({ task, state, t }: { task: RailTask; state: string; t: T }) {
  const waits = task.blockedByIds.length
  return <li className={`dt-iter-node dt-iter-node-${state}`} data-state={state} data-status={task.status}
    data-blocked-by={waits === 0 ? undefined : String(waits)}>
    <span className="dt-iter-dot" aria-hidden />
    <span className="dt-iter-body">
      <span className="dt-iter-line1">
        <span className="dt-iter-id">{task.identifier}</span>
        <span className="dt-iter-tag">{statusName(task.status, t)}</span>
        {/* The edge count is the one fact a status label cannot carry: this step is waiting on N steps before it. */}
        {waits === 0 ? null : <span className="dt-iter-waits">{t('taskIteratorWaits', { count: String(waits) })}</span>}
      </span>
      <span className="dt-iter-title">{task.title}</span>
    </span>
  </li>
}

/**
 * Render the iteration track and keep it current.
 *
 * An unreadable board is stated in place: an empty track would read as "nothing is open", which is the one wrong answer
 * this pane must never give.
 * @param props - the panel translator.
 * @returns the pane body.
 */
export function TaskRail({ t }: { t: T }) {
  const [result, setResult] = useState<RailResult | undefined>(undefined)
  const [at, setAt] = useState<string | undefined>(undefined)
  useEffect(() => {
    let live = true
    const read = (): void => {
      void loadRailTasks().then(next => {
        if (!live) return
        setResult(next)
        setAt(new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }))
      }, (failure: unknown) => { if (live) setResult({ tasks: [], error: String(failure), hasEdges: false }) })
    }
    read()
    const timer = setInterval(read, POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [])
  if (result === undefined) return <div className="dt-iter"><p className="dt-iter-hint">{t('loading')}</p></div>
  const { open, done, now, edged } = trackOrder(result.tasks)
  const ahead = open.filter(task => task !== now)
  const separator = ' · '
  const counts = { active: result.tasks.filter(task => task.status === 'in_progress').length,
    review: result.tasks.filter(task => task.status === 'in_review').length,
    blocked: result.tasks.filter(task => task.status === 'blocked').length,
    open: open.length }
  const groups = [...new Set(result.tasks.map(task => task.project).filter((value): value is string => Boolean(value)))]
  return <div className="dt-iter dt-creator-dashboard">
    <div className="dt-creator-head">
      <div className="dt-iter-head"><span className="dt-iter-head-title">{t('taskIteratorTitle')}</span>
        <span className="dt-iter-head-meta">{groups.length ? groups.join(' · ') : 'Router Workspace'}</span></div>
      <span className="dt-creator-live"><i /> LIVE</span>
    </div>
    <div className="dt-creator-kpis">
      <div><b>{counts.open}</b><span>OPEN</span></div><div><b>{counts.active}</b><span>ACTIVE</span></div>
      <div><b>{counts.review}</b><span>REVIEW</span></div><div><b>{counts.blocked}</b><span>BLOCKED</span></div>
    </div>
    <div className="dt-creator-section"><div className="dt-creator-section-title">WORKBOARD <small>{at ?? ''}</small></div>
    <div className="dt-creator-progress"><span style={{ width: `${result.tasks.length ? done / result.tasks.length * 100 : 0}%` }} /></div>
    <div className="dt-creator-section-meta">{done} completed · {result.tasks.length} tracked · {edged ? `${edged} dependency edges` : 'status order'}</div></div>
    <div className="dt-iter-head-meta" title={t('taskIteratorOrderHint')}>
      {edged === 0 ? t('taskIteratorOrderByStatus') : t('taskIteratorOrderByEdges', { count: String(edged) })}
    </div>
    {result.error === undefined ? null
      : <p className="dt-iter-error" role="status">{t('taskRailError', { detail: result.error })}</p>}
    {/* A merge that could not read every board says which one it missed: a track missing a board reads exactly like a
        complete one, and its silence about that board's steps would be taken for "they are done". */}
    {(result.unreadable ?? []).length === 0 ? null
      : <p className="dt-iter-error" role="status">{t('taskRailUnreadable', { detail: (result.unreadable ?? []).join(separator) })}</p>}
    {(result.truncated ?? []).length === 0 ? null
      : <p className="dt-iter-warn" role="status">{t('taskRailTruncated', { detail: (result.truncated ?? []).join(separator) })}</p>}
    {/* Edges that could not be read are unknown, not absent: without this the order below would look grounded when it is
        not, and a step would silently jump its blockers. */}
    {(result.relationsUnread ?? []).length === 0 ? null
      : <p className="dt-iter-warn" role="status">{t('taskIteratorEdgesUnread', { detail: (result.relationsUnread ?? []).join(separator) })}</p>}
     <div className="dt-creator-table" aria-label="Router workboard">
       {result.tasks.slice(0, 24).map(task => <div className="dt-creator-row" key={task.identifier} data-status={task.status}>
         <span className="dt-creator-dot" /><span className="dt-creator-task"><b>{task.identifier}</b><em>{task.title}</em></span>
         <span className="dt-creator-status">{statusName(task.status, t)}</span>
       </div>)}
     </div>
     {open.length === 0
      ? (result.error === undefined && <p className="dt-iter-hint">
        {done === 0 ? t('taskRailEmpty') : t('taskIteratorAllDone', { count: String(done) })}</p>)
      : <ol className="dt-iter-track">
        {/* The finished work as one filled cap: 70 done nodes would bury the step the Router is on. */}
        {done === 0 ? null : <li className="dt-iter-cap" data-done={String(done)}>
          <span className="dt-iter-dot" aria-hidden />
          <span className="dt-iter-cap-text">{t('taskIteratorBehind', { count: String(done) })}</span>
        </li>}
        {now === undefined ? null : <Node task={now} state="now" t={t} />}
        {ahead.map(task => <Node key={task.identifier} task={task}
          state={interrupting(task.status) ? 'block' : task.status === 'in_review' ? 'review' : 'ahead'} t={t} />)}
      </ol>}
    {/* The other half of "what step is this": what the Router is actually doing, from its own committed events, so a
        person does not have to read the conversation to tell work in flight from a spiral. */}
    <RouterTrace t={t} />
  </div>
}