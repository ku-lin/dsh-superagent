/** The bound Router's archive-and-refresh control, including its blank successor's header. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ControlRefusal, loadManagedRouters, refreshRouter, type ManagedRouterRow } from './router-control.ts'
import type { T } from './text.ts'
import { visiblePoll } from './visible-poll.ts'

/** Standard header inputs plus the host's existing workspace navigation. */
export interface RouterRefreshProps {
  readonly t: T
  readonly sessionId?: string
  /** A navigation may outlive its catalog read; the signal prevents it opening after this header leaves. */
  readonly openSession: (sessionId: string, signal?: AbortSignal) => void | Promise<void>
}

const POLL_MS = 15_000

/** A new Session gets fresh state during render, before effects or any new binding read can settle. */
export function RouterRefreshAction({ sessionId, ...props }: RouterRefreshProps) {
  return sessionId === undefined ? null : <BoundRouterRefresh key={sessionId} {...props} sessionId={sessionId} />
}

/** A header instance belongs to exactly one Session; late reads and writes cannot move another header. */
function BoundRouterRefresh({ t, sessionId, openSession }: RouterRefreshProps & { sessionId: string }) {
  const [binding, setBinding] = useState<ManagedRouterRow>()
  const currentBinding = useRef<ManagedRouterRow>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error: boolean }>()
  const [successor, setSuccessor] = useState<string>()
  const [navigated, setNavigated] = useState(false)
  const nextSession = useRef<string>()
  const retained = useRef(false)
  const navigationDone = useRef(false)
  // State alone cannot exclude two clicks in the same render (or a reentrant confirmation).
  const inFlight = useRef(false)
  const lifetime = useRef<AbortController>()
  const reads = useRef(0)
  const reloadBinding = useRef<() => void>(() => {})
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const read = async (): Promise<void> => {
      if (controller.signal.aborted || inFlight.current || nextSession.current !== undefined) return
      const request = ++reads.current
      await loadManagedRouters().then(rows => {
        if (controller.signal.aborted || request !== reads.current || inFlight.current || nextSession.current !== undefined) return
        const row = rows.find(item => item.sessionId === sessionId)
        currentBinding.current = row
        setBinding(row)
      }, () => {
        // A failed poll can retain only this Session's binding. A failed refresh clears it before re-reading.
      })
    }
    reloadBinding.current = read
    const stop = visiblePoll(read, POLL_MS)
    return () => { controller.abort(); ++reads.current; stop() }
  }, [sessionId])
  const run = useCallback(async (): Promise<void> => {
    const signal = lifetime.current?.signal
    if (signal === undefined || signal.aborted || inFlight.current || navigationDone.current) return
    const row = currentBinding.current
    if (nextSession.current === undefined && (row === undefined || row.sessionId !== sessionId)) return
    inFlight.current = true
    let reread = false
    try {
      if (nextSession.current === undefined) {
        if (!window.confirm(t('routerRefreshConfirm')) || signal.aborted) return
        setBusy(true); setNotice(undefined)
        // A pre-write poll must never resurrect the retired generation after a write or its follow-up read.
        ++reads.current
        const outcome = await refreshRouter(row!.routerId, row!.sessionId, row!.generation)
        if (signal.aborted) return
        const next = outcome.identity
        if (!next || next.routerId !== row!.routerId || next.projectId !== row!.projectId
          || !next.sessionId?.trim() || next.sessionId === sessionId || next.generation !== row!.generation + 1) {
          throw new Error('Router refresh returned an invalid successor')
        }
        nextSession.current = next.sessionId
        retained.current = outcome.archived?.released === false
        setSuccessor(next.sessionId)
        currentBinding.current = undefined
        setBinding(undefined)
      } else {
        // A committed refresh with failed navigation retries only navigation, without a second confirmation or archive.
        setBusy(true); setNotice(undefined)
      }
      await openSession(nextSession.current!, signal)
      if (signal.aborted) return
      navigationDone.current = true
      setNavigated(true)
      setNotice({ text: t(retained.current ? 'routerRefreshRetained' : 'routerRefreshDone'), error: retained.current })
    } catch (failure) {
      if (signal.aborted) return
      const code = failure instanceof ControlRefusal ? failure.code : undefined
      const message = code === 'sessionBusy' || code === 'sessionHeld' ? t('routerRefreshBusy')
        : code === 'noWorkspace' ? t('routerRefreshUnbound')
          : failure instanceof Error ? failure.message : String(failure)
      setNotice({ text: nextSession.current === undefined ? message : `${t('openSession')}: ${message}`, error: true })
      if (nextSession.current === undefined) {
        // A timeout or a stale-generation refusal is not proof that nothing committed. Re-read before another attempt.
        currentBinding.current = undefined
        setBinding(undefined)
        ++reads.current
        reread = true
      }
    } finally {
      inFlight.current = false
      if (!signal.aborted) {
        setBusy(false)
        if (reread) reloadBinding.current()
      }
    }
  }, [openSession, sessionId, t])
  if (binding === undefined && !busy && notice === undefined && successor === undefined) return null
  const label = successor === undefined ? t('routerRefreshHeader') : t('openSession')
  return <span className="dsr-header-refresh">
    <button type="button" className="dsr-header-refresh-btn" title={notice?.text ?? label} aria-label={label}
      aria-busy={busy} disabled={busy || navigated || binding === undefined && successor === undefined}
      onClick={() => { void run() }}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.7 2.4v3.2h-3.2" />
      </svg>
    </button>
    {notice === undefined ? null : <span className="dsr-header-refresh-note" role={notice.error ? 'alert' : 'status'}>{notice.text}</span>}
  </span>
}
