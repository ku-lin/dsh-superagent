/**
 * The Router's trace, as a compact strip inside the task pane.
 *
 * The pane already answers "what step of the work is this". This answers the other half of the same question — "and what is
 * the Router actually doing about it" — from the host's fold of the conversation's own committed events. A row is one tool
 * call: its real name, its arguments verbatim, and whether it finished, failed, or is still running.
 *
 * What it must never become is a second, prettier rendering of the model's code. DSH's process tree draws a call's
 * arguments as Python source, which is where the "the Router is writing Python functions" complaint came from: no Python
 * was ever executed. So a row here shows the tool and its arguments as data, never as a function body, and it says which
 * call is still in flight instead of guessing an outcome.
 * @module dsh-superagent/src/client/router-trace
 */
import { useEffect, useState } from 'react'
import { visiblePoll } from './visible-poll.ts'
import { argumentLine, loadRouterTrace, outcomeOf, type TraceResult } from './router-trace-data.ts'
import type { T } from './text.ts'

/** How often the strip re-reads the fold. The guard itself reacts on events; this only has to keep a page current. */
const POLL_MS = 5_000

/**
 * Render the Router's recent calls, its silent-turn count, and what the automatic help has left.
 *
 * An unreadable trace says so in place: an empty strip would read as "the Router has done nothing", which is the one wrong
 * answer a status surface must not give.
 * @param props - the panel translator.
 * @returns the strip.
 */
export function RouterTrace({ t }: { t: T }) {
  const [trace, setTrace] = useState<TraceResult | undefined>(undefined)
  useEffect(() => {
    let live = true
    const stop = visiblePoll(async () => {
      const next = await loadRouterTrace()
      if (live) setTrace(next)
    }, POLL_MS)
    return () => { live = false; stop() }
  }, [])
  if (trace === undefined) return <div className="dt-trace"><p className="dt-iter-hint">{t('loading')}</p></div>
  const rows = [...trace.actions].reverse()
  const budget = trace.intervention
  return <div className="dt-trace">
    <div className="dt-trace-head">
      <span className="dt-trace-title">{t('routerTraceTitle')}</span>
      {budget === undefined ? null : <span className={budget.exhausted ? 'dt-trace-chip dt-trace-chip-warn' : 'dt-trace-chip'}
        title={budget.retired === true ? t('routerTraceRetiredHint')
          : budget.exhausted ? t('routerTraceSpentHint') : t('routerTraceBudgetTip')}>
        {budget.retired === true ? t('routerTraceRetired')
          : budget.exhausted ? t('routerTraceSpent') : t('routerTraceBudget', { spent: String(budget.spent), budget: String(budget.budget) })}
      </span>}
      {trace.silentTurns > 0 ? <span className="dt-trace-chip dt-trace-chip-warn">
        {t('routerTraceSilent', { count: String(trace.silentTurns) })}</span> : null}
    </div>
    {trace.error === undefined ? null : <p className="dt-iter-error" role="status">{t('routerTraceError', { detail: trace.error })}</p>}
    {rows.length === 0
      ? (trace.error === undefined && <p className="dt-iter-hint">{t('routerTraceEmpty')}</p>)
      : <ol className="dt-trace-list">
        {rows.map((call, index) => {
          const outcome = outcomeOf(call)
          return <li key={`${call.name}-${index}`} className="dt-trace-row" data-outcome={outcome}>
            <span className="dt-trace-tool">{call.name}</span>
            <code className="dt-trace-args" title={call.arguments}>{argumentLine(call.arguments)}</code>
            <span className="dt-trace-outcome">{outcome === 'failed' ? t('routerTraceFailed')
              : outcome === 'running' ? t('routerTraceRunning') : t('routerTraceDone')}</span>
            {call.failure === undefined ? null : <span className="dt-trace-failure" title={call.failure}>{call.failure}</span>}
          </li>
        })}
      </ol>}
  </div>
}
