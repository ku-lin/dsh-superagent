/** Versioned router settings, catalog refresh and controlled ranking preview. */
import { useMemo, useState } from 'react'
import { ModelRouterConfigSchema } from '../model-router.ts'
import type { ModelCatalog } from '../core/model-router.ts'
import { SaveBar } from './draft.tsx'
import { Fields, useBlockDraft, useSettings } from './settings-kit.tsx'
import { useAction, usePanel } from './provider.tsx'
import { ModelRouterView } from './model-router-view.tsx'

export function ModelRouterSettings() {
  const { settings, reload } = useSettings()
  const { t, call } = usePanel()
  const lang = t('lang') === 'zh' ? 'zh' : 'en'
  const zh = lang === 'zh'
  const saved = settings.blocks.router
  const draft = useBlockDraft('router', saved.value, saved.revision)
  const panel = settings.modelRouter
  const catalog = useMemo<ModelCatalog>(() => {
    const groups = new Map<string, ModelCatalog['groups'][number]>()
    for (const model of panel?.models ?? []) {
      if (!groups.has(model.provider)) groups.set(model.provider, { id: model.provider, models: [] })
      groups.get(model.provider)!.models.push({ id: model.id, ...(model.reasoning ? { reasoning: model.reasoning } : {}) })
    }
    return { groups: [...groups.values()], failures: panel?.catalogFailures ?? [], complete: !panel?.catalogIncomplete }
  }, [panel])
  const refresh = useAction(async () => {
    const result = await call('POST model-router/refresh')
    await reload()
    if (result.error) throw new Error(result.error)
  })
  const [json, setJson] = useState('')
  const [invalid, setInvalid] = useState('')
  const apply = () => {
    try { draft.edit(ModelRouterConfigSchema.parse(JSON.parse(json))); setInvalid('') }
    catch { setInvalid(zh ? '配置格式不正确，请检查字段和值。' : 'Check the configuration fields and values.') }
  }
  return <form onSubmit={draft.submit}>
    <Fields disabled={draft.busy}>
      <ModelRouterView config={draft.value} catalog={catalog} feedback={{ records: panel?.feedback ?? [] }}
        recent={panel?.decisions ?? []} onChange={draft.edit} lang={lang}
        {...draft.value.enabled && panel?.catalogFailures.length ? { error: zh ? '模型目录暂时不可用，请重新读取。' : 'Catalog unavailable. Refresh to try again.' } : {}} />
      <label className="dt-model-router-field"><span>{zh ? '模型目录地址（可选）' : 'Catalog URL (optional)'}</span>
        <input className="dt-model-router-input" aria-label={zh ? '模型目录地址' : 'Catalog URL'} value={draft.value.catalogUrl}
          placeholder="https://…/v1/models" onChange={event => draft.edit({ ...draft.value, catalogUrl: event.target.value })} />
      </label>
      <p className="dt-model-router-note">{zh ? '留空时读取宿主配置的模型。修改地址后先保存，再重新读取。' : 'Leave blank to use host models. Save URL changes before refreshing.'}</p>
      <button type="button" className="dt-model-router-apply" disabled={refresh.busy || draft.dirty} onClick={() => void refresh.run()}>
        {zh ? '重新读取模型目录' : 'Refresh model catalog'}
      </button>
      {panel?.catalogAt && <p className="dt-model-router-note">{zh ? '目录时间：' : 'Catalog time: '}{panel.catalogAt}</p>}
      <details className="dt-model-router-advanced" onToggle={event => { if (event.currentTarget.open) setJson(JSON.stringify(draft.value, null, 2)) }}>
        <summary>{zh ? '高级：完整路由配置' : 'Advanced: full router configuration'}</summary>
        <textarea className="dt-model-router-textarea dt-model-router-json" aria-label={zh ? '完整路由配置' : 'Full router configuration'}
          rows={14} value={json} onChange={event => setJson(event.target.value)} />
        {invalid && <p role="alert" className="dt-model-router-error">{invalid}</p>}
        <button type="button" className="dt-model-router-apply" onClick={apply}>{zh ? '应用配置' : 'Apply configuration'}</button>
      </details>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}
