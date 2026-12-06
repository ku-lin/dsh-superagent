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
import { usePanel } from './provider.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { errorText } from './text.ts'

type Tasks = ApiResponse<'GET tasks'>
type Row = TaskEntry & { readonly id: string; readonly projectName: string; readonly projectKey: string }
type Detail = ApiResponse<'GET tasks/:id'>
type TicketPage = ApiResponse<'GET tickets/:id'>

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
  const closeRef = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLElement | null>(null)

  const load = useCallback(async () => {
    try { setView(await call('GET tasks')); setFailure(undefined) } catch (error) {
      setFailure(error instanceof Error ? error : new Error(String(error)))
    }
  }, [call])
  useEffect(() => { void load() }, [load, live.revisions['tasks'], live.generation])

  const rows = useMemo(() => {
    if (view === undefined) return []
    return view.projects.flatMap(project => project.tasks.map(task => ({ ...task, id: task.id ?? task.identifier,
      projectName: project.name, projectKey: project.key })))
      .filter(row => showDone || (row.status !== 'done' && row.status !== 'canceled'))
      .sort((left, right) => WEIGHT.indexOf(left.status) - WEIGHT.indexOf(right.status)
        || right.updatedAt.localeCompare(left.updatedAt))
  }, [view, showDone])
  const hiddenFinished = !showDone && rows.length === 0 && (view?.projects.flatMap(project => project.tasks)
    .some(task => task.status === 'done' || task.status === 'canceled') ?? false)
  const running = rows.filter(row => row.status === 'in_progress').length
  const waiting = rows.filter(row => row.status === 'todo' || row.status === 'backlog').length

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
    {failure === undefined ? null : <p className="dt-error" role="alert">{errorText(failure)}</p>}
    {rows.length === 0 ? (hiddenFinished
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
          {rows.map(row => <li key={row.id} role="row">
            <button type="button" className="tv-row" role="row" aria-label={`${row.identifier} ${row.title}`}
              onClick={event => { opener.current = event.currentTarget; setOpen(row) }}>
              <span className={`tv-status is-${row.stateUnknown === true ? 'unknown' : row.status}`}>
                {row.stateUnknown === true ? boardZh['state.unknown'] : t(`taskStatus.${row.status}` as never)}</span>
              <span className="tv-cell-title">{row.title}</span>
              <span className="tv-cell-project">{row.projectKey || '—'}</span>
              <span className="tv-cell-session tv-mono">{row.sessionId ?? t('tasksNoSession')}</span>
              <span className="tv-cell-worker tv-mono">{row.workerId ?? '—'}</span>
              <span className="tv-cell-time">{row.createdAt === undefined ? t('tasksCreatedNever') : ago(row.createdAt)}</span>
              <span className="tv-cell-time">{ago(row.updatedAt)}</span>
            </button>
          </li>)}
        </ul>
      </div>}
    {open === undefined ? null : <Drawer row={open} closeRef={closeRef} onClose={close} call={call} notify={notify}
      openSession={openSession} onChanged={() => void load()} />}
  </div>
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
  const sessionId = detail?.sessionId ?? row.sessionId
  const send = async (): Promise<void> => {
    if (text.trim() === '') return
    setBusy(true)
    try { await props.call('POST tasks/:id/message', { id: row.id, body: { text } }); setText(''); props.notify(t('tasksSend'))
      props.onChanged() } catch (error) { props.notify(errorText(error)) } finally { setBusy(false) }
  }
  const stop = async (): Promise<void> => {
    if (row.ticketId === undefined && row.sessionId === undefined) return
    setBusy(true)
    try { await props.call('POST tasks/:id/stop', { id: row.id }); props.notify(t('tasksStop')); props.onChanged() }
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
          onClick={() => void stop()}>{t('tasksStop')}</button>}
      </div>
      <label className="tv-message">
        <span>{t('tasksMessageLabel')}</span>
        <textarea rows={3} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <button type="button" className="tv-primary" disabled={busy || text.trim() === ''} onClick={() => void send()}>
        {t('tasksSend')}
      </button>
    </section>
    {row.sessionId === undefined ? null : <p className="tv-drawer-foot tv-mono">dsh://session/{row.sessionId}</p>}
  </aside>
}