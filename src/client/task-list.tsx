/**
 * The Router's task list: a collapsible rail that shows every Taskboard project and its tasks, with the status of each.
 *
 * Read-only by construction — `GET tasks` opens the Taskboard's store read-only — and quiet when the board is not
 * there: the rail says so in one sentence and the Router keeps working.
 *
 * It learns about changes from the live channel, not from a timer: the host announces a board change and this refetches
 * once. When the stream is down the rail says 「已断开」 and offers a manual refresh, and nothing polls in the
 * background — a silent fallback would hide the very failure that state is reporting.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
// The status words are the board's, imported from the module that has no dependency on the database driver.
import { type TaskStatus } from '../app/task-status.ts'
import { Button, Icon } from './controls.tsx'
import { useLive } from './live.ts'
import { usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'
import { BoardPane } from './board/board.tsx'
import { readBoard } from './board/board-data.ts'
import { LocaleProvider } from './board/locale.tsx'
import { en as boardEn, zh as boardZh } from './board/keys.ts'
import type { RailView } from '../app/tasks.ts'

type Tasks = ApiResponse<'GET tasks'>
type TaskRow = Tasks['projects'][number]['tasks'][number]
/** Statuses the rail hides unless "show finished" is on: the two that mean nothing is left to do. */
const FINISHED: readonly TaskStatus[] = ['done', 'canceled']
const STORAGE = 'dsh-superagent/tasks.v1'
interface Prefs { collapsed: boolean; showDone: boolean; project: string; mode: 'map' | 'detail' }
const DEFAULTS: Prefs = { collapsed: false, showDone: false, project: '', mode: 'detail' }
/** The rail's own switches survive a panel remount; an unreadable value falls back to the defaults. */
function stored(): Prefs {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORAGE) ?? 'null') as Partial<Prefs> | null
    return { collapsed: value?.collapsed === true, showDone: value?.showDone === true,
      project: typeof value?.project === 'string' ? value.project : '',
      mode: value?.mode === 'map' ? 'map' : 'detail' }
  } catch { return DEFAULTS }
}

export function TaskListPanel() {
  const { t, call, notify, navigate } = usePanel()
  const [prefs, setPrefs] = useState(stored)
  const edit = useCallback((patch: Partial<Prefs>) => setPrefs(current => {
    const next = { ...current, ...patch }
    try { sessionStorage.setItem(STORAGE, JSON.stringify(next)) } catch { /* The rail's switches are a convenience. */ }
    return next
  }), [])
  // One request for every project; filtering by key here keeps the project selector instant. The request happens on
  // mount, whenever the host announces a board change, and when the person presses refresh — never on a timer.
  const live = useLive()
  const [data, setData] = useState<Tasks>()
  const [error, setError] = useState<Error>()
  // A refetch asked for twice before the first answer lands runs once, so a burst of announcements costs one request.
  const queue = useRef<Promise<void>>(Promise.resolve())
  const [rail, setRail] = useState<RailView>()
  const load = useCallback(() => {
    queue.current = queue.current.then(async () => {
      try {
        // Two reads, one answer: the rows and the rail. Only the rail carries `blocks` relations, so a board drawn
        // from the view alone would have to invent — or disown — every edge.
        const [view, railView] = await Promise.all([call('GET tasks'), call('GET tasks/rail')])
        setData(view); setRail(railView); setError(undefined)
      } catch (failure) { setError(failure instanceof Error ? failure : new Error(String(failure))) }
    })
    return queue.current
  }, [call])
  // The board's changes arrive as `tasks` announcements; `generation` also bumps on a reconnect and on refresh.
  const announced = live.revisions['tasks'] ?? 0
  useEffect(() => { void load() }, [load, announced, live.generation])
  const reload = load
  const projects = useMemo(() => (data?.projects ?? []).filter(project => !prefs.project || project.key === prefs.project),
    [data, prefs.project])
  const shown = (task: TaskRow): boolean => prefs.showDone || !FINISHED.includes(task.status)
  /* Why the pane is empty matters more than that it is empty: finished work being hidden is a button's job ("show me
   * what was done"), while a filter that matched nothing is a sentence about the picker above. */
  const hiddenFinished = useMemo(
    () => !prefs.showDone && projects.some(project => project.tasks.some(task => FINISHED.includes(task.status))),
    [projects, prefs.showDone])
  const words = t('lang') === 'en' ? boardEn : boardZh
  /* The board reads exactly what this aside shows: the project filter and the "show finished" switch narrow the
   * rows first, and the rail is narrowed with them — otherwise the board would draw a row the list is hiding. */
  const reading = useMemo(() => {
    if (data === undefined) return undefined
    const projects = data.projects.filter(project => !prefs.project || project.key === prefs.project)
      .map(project => ({ ...project, tasks: project.tasks.filter(shown) }))
    const visible = new Set(projects.flatMap(project => project.tasks.map(task => task.identifier)))
    const railView = rail === undefined ? undefined
      : { ...rail, tasks: rail.tasks.filter(row => visible.has(row.identifier)) }
    return readBoard({ ...data, projects }, railView)
  }, [data, rail, prefs.project, prefs.showDone])
  const filtered = useMemo(() => projects.flatMap(project => project.tasks).filter(shown), [projects, prefs.showDone])
  const total = filtered.length
  const running = filtered.filter(task => task.status === 'in_progress').length
  const waiting = filtered.filter(task => task.status === 'todo' || task.status === 'backlog').length
  const copy = (identifier: string): void => {
    void navigator.clipboard?.writeText(identifier).then(() => notify(t('tasksCopied', { identifier })),
      () => notify(identifier))
  }
  // One failure surface only: the "no data at all" case is the alert below, and a failed read on top of existing rows
  // is the stale note underneath. Leaving the failure in `status` as well announced the same failure twice.
  const status = data ? (!data.available ? t('tasksUnavailable', { detail: data.detail }) : '') : (error ? '' : t('loading'))
  if (prefs.collapsed) return <aside className="dt-tasks dt-tasks-collapsed" aria-label={t('tasksTitle')}>
    <button type="button" className="dt-tasks-toggle" aria-expanded={false} title={t('tasksTitle')}
      onClick={() => edit({ collapsed: false })}><Icon name="chevron-left" size={14} /><span className="dt-tasks-toggle-label">{t('tasksTitle')}</span>
      <span className="dt-count">{total}</span></button>
  </aside>
  return <aside className="dt-tasks" aria-label={t('tasksTitle')}>
    <div className="dt-tasks-head">
      {/* Not `.dt-section-title`: that class marks a page's own sections, and the rail's heading is not one of them. */}
      <h2 className="dt-tasks-heading"><span className="dt-tasks-heading-name">{t('tasksTitle')}</span>
        <span className="dt-count">{total}</span></h2>
      <div className="dt-tasks-actions">
        {/* A live channel needs no refresh button; a dropped channel — or a failed read on a live one, which the
            failure sentence promises manual refresh for — needs exactly this. */}
        {(!live.connected || error !== undefined) && <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} aria-label={t('tasksRefresh')}
          title={t('tasksRefresh')} onClick={() => void reload()} />}
        <Button variant="ghost" size="sm" icon={<Icon name="chevron-right" size={14} />} aria-label={t('tasksCollapse')}
          title={t('tasksCollapse')} onClick={() => edit({ collapsed: true })} />
      </div>
    </div>
    {/* The disconnect is stated, never worked around: nothing polls while the stream is down. */}
    {live.offline && <p className="dt-tasks-offline" role="status">{t('tasksOffline')}</p>}
    {/* One line, and the way into the page where the work is actually read. */}
    <button type="button" className="dt-tasks-open" onClick={() => navigate({ page: 'tasks' })}>
      {t('tasksViewSummary', { running, waiting })} · {t('tasksViewOpen')}
    </button>
    {/* The board draws its own scope picker from the same rows, so the project filter above is the one control this
        aside keeps: it narrows what the board is handed rather than filtering inside a separate list. */}
    <select className="dt-select dt-tasks-project" aria-label={t('tasksProject')} value={prefs.project}
      onChange={event => edit({ project: event.target.value })}>
      <option value="">{t('tasksAllProjects')}</option>
      {(data?.projects ?? []).map(project => <option key={project.id} value={project.key}>{project.name}</option>)}
    </select>
    {status && <p className="dt-hint dt-tasks-status" role="status">{status}</p>}
    {/* Nothing was ever read: this is the only interrupting failure, so it is the only `alert`. The raw failure
        rides on `title` so the sentence stays the promise the copy makes and the diagnosis is still reachable. */}
    {error && !data && <p className="dt-hint dt-tasks-status" role="alert" title={errorText(error)}>{t('tasksLoadFailed')}</p>}
    {/* Rows survived the failure: a stale note, not a second announcement of the same failure. */}
    {error && data && <p className="dt-hint dt-tasks-status" role="status">{t('tasksLoadFailed')}</p>}
    {/* The rail *is* the board: the same rows the old grouped list drew, drawn as a dependency map and a state list.
        A row's press copies its identifier — the one thing this aside has always done with a press, and the board's
        own session link is offered only when the rail named a conversation. */}
    {!status && !error && filtered.length === 0 && (hiddenFinished
      ? <div className="dt-empty" role="status">
        <p className="dt-hint">{words['tasks.emptyDoneHint']}</p>
        {/* The one primary action on this screen, and the only solid button in the pane. */}
        <button type="button" className="dt-empty-primary" onClick={() => edit({ showDone: true })}>{words['tasks.emptyShowDone']}</button>
      </div>
      : <p className="dt-hint" role="status">{words['tasks.emptyFiltered']}</p>)}
    {reading !== undefined && filtered.length > 0 && <LocaleProvider language={t('lang') === 'en' ? 'en' : 'zh'}><BoardPane
      active
      noNodes={filtered.length === 0}
      project={reading.project}
      mode={prefs.mode}
      onMode={mode => edit({ mode })}
      go={{ targetOf: node => node.id, open: id => copy(id) }}
      stranded={{}}
      onRefresh={() => void reload()}
      openingNode={null}
      onOpenNode={id => { const node = reading.project.nodes.find(one => one.id === id)
        // A row the rail bound to a conversation offers that link; anything else keeps the aside's one old press:
        // copy the identifier.
        copy(node?.session === undefined ? id : `dsh://session/${node.session}`) }}
    /></LocaleProvider>}
    <div className="dt-tasks-foot">
      <label className="dt-tasks-switch">
        <input type="checkbox" checked={prefs.showDone} onChange={event => edit({ showDone: event.target.checked })} />
        <span>{t('tasksShowDone')}</span>
      </label>
      {data && <span className="dt-hint dt-tasks-stamp">{t('tasksUpdated', { at: when(data.at, t('lang')) })}</span>}
    </div>
    {error && !data && <p className="dt-hint dt-tasks-status">{errorText(error)}</p>}
  </aside>
}
