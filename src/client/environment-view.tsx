/**
 * The environment page: what this machine can run, what it cannot, and what to do about it.
 *
 * Read-only by construction — the probe runs on the host (`GET environment`), never here, and the page has no action but
 * refreshing. The four "not ready" states stay distinct: 未配置 is a missing setting, 未部署 is a missing or stopped
 * thing, 探测失败 is the probe itself not answering, 未知 is the host being unable to say. Each row carries a status, a
 * reason and a next step; a row that is fine carries none of the last two.
 * @module dsh-superagent/src/client/environment-view
 */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { EnvironmentItem, EnvironmentStatus } from '../app/environment.ts'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'

type View = ApiResponse<'GET environment'>

const STATUS_KEY: Readonly<Record<EnvironmentStatus, DshSuperagentKey>> = {
  ready: 'env.status.ready', partial: 'env.status.partial', unconfigured: 'env.status.unconfigured',
  undeployed: 'env.status.undeployed', failed: 'env.status.failed', unknown: 'env.status.unknown',
}
const ITEM_KEY: Readonly<Record<EnvironmentItem['id'], DshSuperagentKey>> = {
  dsh: 'env.item.dsh', runtime: 'env.item.runtime', kali: 'env.item.kali', lovelymem: 'env.item.lovelymem',
  jadx: 'env.item.jadx', paddleocr: 'env.item.paddleocr', 'module-layer': 'env.item.module-layer',
  proxy: 'env.item.proxy', gh: 'env.item.gh', disk: 'env.item.disk',
}
/** The facts worth showing inline, in the order a person scans them. */
const FACTS: readonly string[] = ['version', 'node', 'python', 'host', 'port', 'url', 'source', 'tools', 'loaded', 'total',
  'junction', 'freeGb', 'totalGb', 'dir', 'missing']

export function EnvironmentViewPage(): React.ReactElement {
  const { t, call } = usePanel()
  const [view, setView] = useState<View>()
  const [failure, setFailure] = useState<Error>()
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    setBusy(true)
    try { setView(await call('GET environment')); setFailure(undefined) } catch (error) {
      setFailure(error instanceof Error ? error : new Error(String(error)))
    } finally { setBusy(false) }
  }, [call])
  useEffect(() => { void load() }, [load])

  return <div className="ev-page">
    <header className="ev-head">
      <h2 className="ev-title">{t('env.title')}</h2>
      <button type="button" className="ev-refresh" disabled={busy} onClick={() => void load()}>{t('env.refresh')}</button>
      {view === undefined ? null : <span className="ev-at">{t('env.checkedAt', { at: when(view.at, t('lang')) })}</span>}
    </header>
    {failure === undefined ? null : <p className="dt-error" role="alert">{errorText(failure)}</p>}
    {view === undefined ? (failure === undefined ? <p className="ev-hint" role="status">{t('loading')}</p> : null)
      : <ul className="ev-items" aria-label={t('env.title')}>
        {view.items.map(item => <li key={item.id} className={`ev-item is-${item.status}`}>
          <span className={`ev-dot is-${item.status}`} aria-hidden="true" />
          <span className="ev-name">{t(ITEM_KEY[item.id])}</span>
          <span className={`ev-status is-${item.status}`}>{t(STATUS_KEY[item.status])}</span>
          <span className="ev-reason">{t(`env.reason.${item.reason.code}` as DshSuperagentKey) === `env.reason.${item.reason.code}`
            ? item.reason.code : t(`env.reason.${item.reason.code}` as DshSuperagentKey)}
            {item.reason.params === undefined ? null : ` · ${Object.entries(item.reason.params)
              .filter(([, value]) => value !== undefined).map(([key, value]) => `${key} ${String(value)}`).join(' · ')}`}</span>
          {item.fix === undefined ? null : <span className="ev-fix">{t(`env.fix.${item.fix.code}` as DshSuperagentKey) === `env.fix.${item.fix.code}`
            ? item.fix.code : t(`env.fix.${item.fix.code}` as DshSuperagentKey)}</span>}
          {item.detail === undefined ? null : <span className="ev-facts">{FACTS.filter(key => item.detail?.[key] !== undefined && item.detail?.[key] !== null)
            .map(key => `${key} ${String(item.detail?.[key])}`).join(' · ')}</span>}
        </li>)}
      </ul>}
    <p className="ev-note">{t('env.note')}</p>
  </div>
}