/**
 * The task view: the whole workbench, not the side column.
 *
 * The aside keeps a one-line summary; this page is where a person reads the work. It lists the board's rows with the
 * columns a decision needs (status, title, project, conversation, worker, created, updated), and opens one row's detail
 * in a drawer: the assignment text the ticket's inputs carry, the latest report, the conversation link, and the actions
 * that exist for that row. Nothing is invented: a worker row has no stored assignment and says 未记录; dependencies are not
 * wired yet and say 未知 (with the reason on the header).
 *
 * Keyboard: rows are real buttons (Tab reaches them, Enter/Space opens), the drawer takes focus and closes on Escape,
 * returning focus to the row that opened it.
 * @module dsh-superagent/src/client/tasks-view
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { TaskEntry } from '../app/tasks.ts'
import { en as boardEn, zh as boardZh } from './board/keys.ts'
import { useLive } from './live.ts'
import { visiblePoll } from './visible-poll.ts'
import { usePanel } from './provider.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { errorText } from './text.ts'
import { moduleOfPath, moduleOfWorkspace, readModules, type ModuleSnapshot, type ModuleState } from './module-state.ts'

type Tasks = ApiResponse<'GET tasks'>
type Row = TaskEntry & { readonly id: string; readonly projectName: string; readonly projectKey: string
  readonly moduleId?: string; readonly moduleName?: string; readonly moduleState?: ModuleState; readonly moduleLoaded?: boolean }
type Detail = ApiResponse<'GET tasks/:id'>
type TicketPage = ApiResponse<'GET tickets/:id'>
/** One conversation the host lists: read-only evidence of what is open in the workspaces. */
type SessionItem = ApiResponse<'GET dsh-sessions'>['items'][number]
/** The host's session summary carries the title in its projections, not at the top level. */
const sessionTitle = (item: SessionItem): string | undefined =>
  (item as { projections?: { values?: { title?: string | null } } }).projections?.values?.title ?? undefined
/** The last path segment of a workspace, for a column that has no room for the whole path. */
const basename = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1) ?? path

/** Order a reader cares about, then recency. */
const COLUMNS: readonly DshSuperagentKey[] = ['tasksColStatus', 'tasksColTitle', 'tasksColProject', 'tasksColSession',
  'tasksColWorker', 'tasksColCreated', 'tasksColUpdated']
const WEIGHT: readonly string[] = ['in_progress', 'in_review', 'blocked', 'todo', 'backlog', 'done', 'canceled']

/** A moment as a person reads it: relative while it is recent, the date afterwards. */
export function ago(iso: string, now: number = Date.now()): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return '—'
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${String(minutes)} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${String(days)} 天前`
  return new Date(at).toISOString().slice(0, 10)
}

export function TasksViewPage(): React.ReactElement {
  const { t, call, notify, openSession } = usePanel()
  const live = useLive()
  const [view, setView] = useState<Tasks>()
  const [failure, setFailure] = useState<Error>()
  const [showDone, setShowDone] = useState(false)
  const [open, setOpen] = useState<Row>()
  const [modules, setModules] = useState<ModuleSnapshot>()
  const [moduleUnknown, setModuleUnknown] = useState(false)
  const [sessions, setSessions] = useState<Map<string, string>>(new Map())
  const [showHidden, setShowHidden] = useState(false)
  const [manual, setManual] = useState<readonly SessionItem[]>([])
  const [masterId, setMasterId] = useState<string>()
  const [routerLevel, setRouterLevel] = useState<readonly string[]>([])
  const closeRef = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLElement | null>(null)

  const load = useCallback(async () => {
    try { setView(await call('GET tasks')); setFailure(undefined) } catch (error) {
      setFailure(error instanceof Error ? error : new Error(String(error)))
    }
  }, [call])
  useEffect(() => { void load() }, [load, live.revisions['tasks'], live.generation])

  // Which conversation sits in which workspace: the host's own list, re-read when the board announces a change.
  useEffect(() => {
    let alive = true
    void call('GET dsh-sessions').then(view => {
      if (!alive) return
      const map = new Map<string, string>()
      for (const item of view.items) {
        // A session carries a cwd, not a workspace id: the cwd is what the module mapping is keyed by.
        if (item.sessionId !== undefined && item.cwd !== undefined) map.set(item.sessionId, item.cwd)
      }
      setSessions(map)
      setManual(view.items)
    }).catch(() => { /* no session list: the manual group is empty, which is honest */ })
    return () => { alive = false }
  }, [call, live.revisions['tasks']])
  useEffect(() => {
    let alive = true
    void call('GET state').then(state => { if (alive) setMasterId(state.masterId) }).catch(() => { /* no state: no master to exclude */ })
    void call('GET router-sessions').then(view => {
      if (alive) setRouterLevel(view.items.map(item => (item as { sessionId?: string }).sessionId).filter((id): id is string => id !== undefined))
    }).catch(() => { /* no router list: only the master is excluded */ })
    return () => { alive = false }
  }, [call])

  // Module state every 15s (60s after repeated failures). Unreachable is `unknown`, never "not loaded".
  useEffect(() => {
    let alive = true
    let failures = 0
    const stop = visiblePoll(async () => {
      try {
        const snapshot = await readModules()
        failures = 0
        if (alive) { setModules(snapshot); setModuleUnknown(false) }
      } catch {
        failures += 1
        // Fail open: the banner says the state is unknown; rows stay visible and runnable.
        if (alive) setModuleUnknown(true)
      }
    }, () => failures >= 3 ? 60_000 : 15_000)
    return () => { alive = false; stop() }
  }, [])

  const rows = useMemo(() => {
    if (view === undefined) return []
    return view.projects.flatMap(project => project.tasks.map(task => {
      const cwd = task.sessionId === undefined ? undefined : sessions.get(task.sessionId)
      const moduleId = cwd === undefined ? undefined : moduleOfPath(modules, cwd)
      const module = moduleId === undefined ? undefined : modules?.modules.get(moduleId)
      return { ...task, id: task.id ?? task.identifier, projectName: project.name, projectKey: project.key,
        ...moduleId === undefined ? {} : { moduleId },
        ...module === undefined ? {} : { moduleName: module.name, moduleState: module.state, moduleLoaded: module.loaded } }
    }))
      .filter(row => showDone || (row.status !== 'done' && row.status !== 'canceled'))
      .sort((left, right) => WEIGHT.indexOf(left.status) - WEIGHT.indexOf(right.status)
        || right.updatedAt.localeCompare(left.updatedAt))
  }, [view, showDone, sessions, modules])
  /* A row is hidden only when its module is known and not loaded. Unknown (module layer unreachable, workspace unnamed)
   * stays visible: fail-open. */
  const byModule = (row: Row): boolean => row.moduleLoaded !== false
  const visible = rows.filter(row => byModule(row))
  const hiddenByModule = rows.filter(row => !byModule(row))
  const hiddenFinished = !showDone && rows.length === 0 && (view?.projects.flatMap(project => project.tasks)
    .some(task => task.status === 'done' || task.status === 'canceled') ?? false)
  // A row with no conversation cannot be running: the live defect was a 17-day-old row counted as 进行中.
  const hasSession = (row: Row): boolean => row.sessionId !== undefined && row.sessionId !== ''
  const running = visible.filter(row => hasSession(row) && row.status === 'in_progress').length
  const waiting = visible.filter(row => row.status === 'todo' || row.status === 'backlog').length
  /* Conversations a person started by hand: listed for reading, outside every Router count, never messaged. */
  const routerSessions = new Set(rows.map(row => row.sessionId).filter((id): id is string => id !== undefined && id !== ''))
  const observed = manual.filter(item => item.sessionId !== undefined && item.sessionId !== masterId && item.blank !== true
    && item.cwd !== undefined && !routerSessions.has(item.sessionId) && !routerLevel.includes(item.sessionId))

  const close = useCallback(() => {
    setOpen(undefined)
    opener.current?.focus()
  }, [])
  useEffect(() => {
    if (open === undefined) return
    closeRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') { event.preventDefault(); close() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, close])

  /** Open the row's conversation; when the host will not open it, copy the link and say so — the aside's fallback. */
  const jump = useCallback(async (sessionId: string, identifier: string): Promise<void> => {
    try {
      await openSession(sessionId)
    } catch {
      try { await navigator.clipboard?.writeText(`dsh://session/${sessionId}`) } catch { /* nothing to copy to */ }
      notify(t('tasksCopied', { identifier }))
    }
  }, [openSession, notify, t])

  const words = t('lang') === 'en' ? boardEn : boardZh
  return <div className="tv-page">
    <header className="tv-head">
      <h2 className="tv-title">{t('tasksTitle')}</h2>
      <span className="tv-summary">{t('tasksViewSummary', { running, waiting })}</span>
      <label className="tv-switch">
        <input type="checkbox" checked={showDone} onChange={event => setShowDone(event.target.checked)} />
        <span>{t('tasksShowDone')}</span>
      </label>
      <button type="button" className="tv-secondary" onClick={() => void load()}>{t('tasksRefresh')}</button>
    </header>
    {moduleUnknown ? <p className="tv-note" role="status">{t('tasksModuleUnknown')}</p> : null}
    {hiddenByModule.length === 0 ? null : <div className="tv-note">
      <button type="button" className="tv-note-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(value => !value)}>
        {t('tasksModuleHidden', { count: hiddenByModule.length })}
      </button>
      {showHidden ? <ul className="tv-hidden-list">
        {hiddenByModule.map(row => <li key={row.id}>{row.identifier} · {row.title} · {row.moduleName ?? row.moduleId} · {row.moduleState}</li>)}
      </ul> : null}
    </div>}
    {failure === undefined ? null : <p className="dt-error" role="alert">{errorText(failure)}</p>}
    {visible.length === 0 ? (hiddenFinished
      ? <div className="tv-empty" role="status">
        <p>{words['tasks.emptyDoneHint']}</p>
        <button type="button" className="tv-primary" onClick={() => setShowDone(true)}>{words['tasks.emptyShowDone']}</button>
      </div>
      : <p className="tv-empty-note" role="status">{words['tasks.emptyFiltered']}</p>)
      : <div className="tv-table" role="table" aria-label={t('tasksTitle')}>
        <div className="tv-thead" role="row">
          {COLUMNS.map(key => <span key={key} role="columnheader">{t(key)}</span>)}
        </div>
        <ul className="tv-rows" role="rowgroup">
          {visible.map(row => <li key={row.id} role="row" className="tv-item">
            <button type="button" className="tv-row" role="row" aria-label={`${row.identifier} ${row.title}`}
              onClick={event => { opener.current = event.currentTarget; setOpen(row) }}>
              <span className={`tv-status is-${row.stateUnknown === true || (!hasSession(row) && row.status === 'in_progress') ? 'unknown' : row.status}`}
                title={!hasSession(row) && row.status === 'in_progress' ? t('tasksNoSession') : undefined}>
                {row.stateUnknown === true || (!hasSession(row) && row.status === 'in_progress')
                  ? boardZh['state.unknown'] : t(`taskStatus.${row.status}` as never)}</span>
              <span className="tv-cell-title">{row.title}</span>
              <span className="tv-cell-project">{row.projectKey || '—'}</span>
              <span className="tv-cell-session tv-mono">{row.sessionId ?? t('tasksNoSession')}</span>
              <span className="tv-cell-worker tv-mono">{row.workerId ?? '—'}</span>
              <span className="tv-cell-time">{row.createdAt === undefined ? t('tasksCreatedNever') : ago(row.createdAt)}</span>
              <span className="tv-cell-time">{ago(row.updatedAt)}</span>
            </button>
            {row.sessionId === undefined ? null : <button type="button" className="tv-jump"
              aria-label={t('tasksOpenWorker', { identifier: row.identifier })}
              onClick={() => void jump(row.sessionId as string, row.identifier)}>{t('tasksOpenWorkerShort')}</button>}
          </li>)}
        </ul>
      </div>}
    {open === undefined ? null : <Drawer key={open.id} row={open} closeRef={closeRef} onClose={close} call={call} notify={notify}
      openSession={openSession} onChanged={() => void load()} />}
    {observed.length === 0 ? null : <section className="tv-manual" aria-label={t('tasksManualTitle')}>
      <h3 className="tv-manual-title">{t('tasksManualTitle')}</h3>
      <p className="tv-manual-note">{t('tasksManualNote')}</p>
      <ul className="tv-rows">
        {observed.map(item => <li key={item.sessionId}>
          <button type="button" className="tv-row tv-manual-row" onClick={() => void openSession(item.sessionId as string)}>
            <span className="tv-status">{item.running === true ? t('tasksManualRunning') : t('tasksManualIdle')}</span>
            <span className="tv-cell-title">{sessionTitle(item) ?? item.sessionId}</span>
            <span className="tv-cell-project">{basename(item.cwd as string)}</span>
            <span className="tv-cell-session tv-mono">{item.sessionId}</span>
            <span className="tv-cell-worker tv-manual-badge">{t('tasksManualBadge')}</span>
            <span className="tv-cell-time">—</span>
            <span className="tv-cell-time">{Number.isFinite(Number(item.updatedAt)) ? ago(new Date(Number(item.updatedAt)).toISOString()) : '—'}</span>
          </button>
        </li>)}
      </ul>
    </section>}
  </div>
}

/** Fetch on demand only: no background polling or conversation input. */
function ProgressPeek({ session }: { session: string }): React.ReactElement {
  const { call, t } = usePanel()
  const [snapshot, setSnapshot] = useState<ApiResponse<'GET workers/:session/progress'>>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const read = async () => {
    setLoading(true); setError('')
    try { setSnapshot(await call('GET workers/:session/progress', { session })) }
    catch (failure) { setSnapshot(undefined); setError(errorText(failure)) }
    finally { setLoading(false) }
  }
  const age = (ms: number | null) => ms == null ? '—' : `${Math.floor(ms / 1000)}s`
  return <section className="tv-block tv-progress" aria-live="polite">
    <button type="button" className="tv-secondary" disabled={loading} onClick={() => void read()}>
      {t(snapshot ? 'tasksPeekRefresh' : 'tasksPeek')}{loading ? '…' : ''}</button>
    <p>{t('tasksPeekHint')}</p>
    {error && <p role="alert">{error}</p>}
    {snapshot && <>
      <p>{t(snapshot.source === 'persisted' ? 'tasksPeekStored' : 'tasksPeekLive')} · {new Date(snapshot.observedAt).toLocaleTimeString()}</p>
      <p><b>{t(`peek.${snapshot.phase}` as DshSuperagentKey)}</b> {snapshot.terminal ?? ''} {snapshot.tools.join(', ')}</p>
      <p>{t('tasksPeekStep', { turn: String(snapshot.turn ?? '—'), step: String(snapshot.step ?? '—'), queued: String(snapshot.queued ?? '—') })}</p>
      <p>{t('tasksPeekAge', { event: age(snapshot.progressAgeMs), stream: age(snapshot.liveActivityAgeMs) })}</p>
    </>}
  </section>
}

/** One row's detail: what the record actually holds, then the actions that exist for it. */
function Drawer(props: {
  readonly row: Row
  readonly closeRef: React.RefObject<HTMLButtonElement>
  readonly onClose: () => void
  readonly call: ReturnType<typeof usePanel>['call']
  readonly notify: ReturnType<typeof usePanel>['notify']
  readonly openSession: ReturnType<typeof usePanel>['openSession']
  readonly onChanged: () => void
}): React.ReactElement {
  const { row } = props
  const { t } = usePanel()
  const [detail, setDetail] = useState<Detail>()
  const [ticket, setTicket] = useState<TicketPage>()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    try { setDetail(await props.call('GET tasks/:id', { id: row.id })) } catch { setDetail(undefined) }
    if (row.ticketId === undefined) { setTicket(undefined); return }
    try { setTicket(await props.call('GET tickets/:id', { id: row.ticketId })) } catch { setTicket(undefined) }
  }, [props.call, row.id, row.ticketId])
  useEffect(() => { void load() }, [load])

  const assignment = ticket?.inputs.find(input => input.kind === 'text' || input.kind === 'note')?.text
  const report = [...(ticket?.assignments ?? [])].reverse().find(assignment_ => assignment_.report !== undefined)?.report?.summary
  const sessionId = detail ? detail.sessionId : row.sessionId
  const worker = detail?.origin === 'worker' && row.ticketId === undefined
  const send = async (mode: 'queue' | 'steer' | 'interrupt'): Promise<void> => {
    if (!sessionId || text.trim() === '') return
    setBusy(true)
    try { await props.call('POST tasks/:id/message', { id: row.id, body: { text, mode, sessionId } }); setText(''); props.notify(t('tasksSent'))
      props.onChanged() } catch (error) { props.notify(errorText(error)) } finally { setBusy(false) }
  }
  const stop = async (turnOnly = false): Promise<void> => {
    if (!turnOnly && row.ticketId && !window.confirm(t('tasksStopConfirm'))) return
    setBusy(true)
    try {
      const result = turnOnly && sessionId ? await props.call('POST workers/:session/interrupt', { session: sessionId })
        : await props.call('POST tasks/:id/stop', { id: row.id })
      props.notify(t(!result.stopped ? 'tasksIdle' : !turnOnly && row.ticketId ? 'tasksStop' : 'tasksInterrupted'))
      props.onChanged()
    } catch (error) { props.notify(errorText(error)) } finally { setBusy(false) }
  }
  const remove = async (): Promise<void> => {
    if (!sessionId || !worker || !window.confirm(`${t('tasksDelete')}：${row.title}\n${sessionId}\n${t('routerDeleteConfirm')}`)) return
    setBusy(true)
    try {
      const { log } = await props.call('DELETE sessions/:id', { id: sessionId, query: { confirm: 'true' } })
      props.notify(`${t('routerDeleteDone')} · ${t(log.state === 'removed' ? 'routerDeleteLogRemoved' : log.state === 'retained' ? 'routerDeleteLogKept' : 'tasksDeleteAbsent')}`)
      props.onClose(); props.onChanged()
    }
    catch (error) { props.notify(errorText(error)) } finally { setBusy(false) }
  }

  return <aside className="tv-drawer" role="dialog" aria-labelledby="tv-drawer-title">
    <header className="tv-drawer-head">
      <div>
        <h3 id="tv-drawer-title" className="tv-drawer-title">{t('tasksDrawerTitle')}</h3>
        <p className="tv-drawer-sub tv-mono">{row.identifier} · {row.title}</p>
      </div>
      <button ref={props.closeRef} type="button" className="tv-secondary" aria-label={t('tasksClose')} onClick={props.onClose}>
        {t('tasksClose')}
      </button>
    </header>
    <section className="tv-block">
      <h4 className="tv-block-title">{t('tasksColStatus')}</h4>
      <p>{row.stateUnknown === true ? boardZh['state.unknown'] : t(`taskStatus.${row.status}` as never)}</p>
    </section>
    {sessionId && <ProgressPeek key={sessionId} session={sessionId} />}
    {row.moduleLoaded === false ? <p className="tv-module-badge">{t('tasksModuleBadge')} · {row.moduleName ?? row.moduleId} · {row.moduleState}</p> : null}
    {row.blockedReason === undefined ? null : <p className="tv-blocked"><b>{t('tasksBlockedReason')}</b>：{row.blockedReason}</p>}
    <section className="tv-block">
      <h4 className="tv-block-title">{t('tasksAssignment')}</h4>
      <p className="tv-pre">{assignment ?? t('tasksNotRecorded')}</p>
    </section>
    <section className="tv-block">
      <h4 className="tv-block-title">{t('tasksReport')}</h4>
      <p className="tv-pre">{report ?? t('tasksNotRecorded')}</p>
    </section>
    <section className="tv-block">
      <h4 className="tv-block-title" title={t('tasksBlockerHint')}>{t('tasksDependencies')}</h4>
      <p title={t('tasksBlockerHint')}>{t('tasksBlockerUnknown')}</p>
    </section>
    <section className="tv-block">
      <h4 className="tv-block-title">{t('tasksActions')}</h4>
      <div className="tv-actions">
        {sessionId === undefined ? null : <button type="button" className="tv-primary"
          onClick={() => void props.openSession(sessionId as string)}>{t('tasksOpenSession')}</button>}
        {/* Stop exists where a ticket's execution or a running conversation exists; a row with neither shows none. */}
        {row.ticketId === undefined && sessionId === undefined ? null : <button type="button" className="tv-secondary" disabled={busy}
          onClick={() => void stop()}>{t('tasksStop')}{!row.ticketId && ` · ${t('tasksInterrupt')}`}</button>}
        {row.ticketId && sessionId && <button type="button" className="tv-secondary" disabled={busy}
          onClick={() => void stop(true)}>{t('tasksInterrupt')}</button>}
        {worker && sessionId && <button type="button" className="tv-secondary tv-delete" disabled={busy}
          onClick={() => void remove()}>{t('tasksDelete')}</button>}
      </div>
      {sessionId && <><label className="tv-message">
        <span>{t('tasksMessageLabel')}</span>
        <textarea rows={3} maxLength={8000} disabled={busy} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <div className="tv-actions">{(['queue', 'steer', 'interrupt'] as const).map(mode =>
        <button key={mode} type="button" className={mode === 'queue' ? 'tv-primary' : 'tv-secondary'}
          disabled={busy || !text.trim()} onClick={() => void send(mode)}>
          {t(mode === 'queue' ? 'tasksSend' : mode === 'steer' ? 'tasksSteer' : 'tasksRedirect')}
        </button>)}</div>
      <p>{t('tasksDirectHint')}</p></>}
    </section>
    {row.sessionId === undefined ? null : <p className="tv-drawer-foot tv-mono">dsh://session/{row.sessionId}</p>}
  </aside>
}
