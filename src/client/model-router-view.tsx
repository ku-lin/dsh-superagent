/**
 * Presentational intelligent-router preview.
 *
 * The view is controlled: it never saves settings and never performs routing. It calls the same browser-safe
 * `selectModel()` scorer the runtime uses, so the horizontal bar chart, row order and per-profile reasons are the
 * real preview of a configuration. Recent decisions are shown in a separate section because they are history, not
 * a promise about the current slider position.
 * @module dsh-superagent/src/client/model-router-view
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { ModelProfile, ModelRouterConfig, SceneConfig } from '../model-router.ts'
import { selectModel } from '../core/model-router.ts'
import type { ModelCandidate, ModelCatalog, ModelDecision, RouterFeedback } from '../core/model-router.ts'
import styles from './model-router.css?raw'

/** Stylesheet text exported for hosts that prefer to mount it once instead of rendering it inline. */
export const MODEL_ROUTER_STYLES = styles

export type ModelRouterLang = 'zh' | 'en'
type Scope = 'global' | 'stage' | 'subtask'
type Translate = (key: TextKey, params?: Record<string, string | number>) => string

export interface ModelRouterViewProps {
  config: ModelRouterConfig
  catalog: ModelCatalog
  feedback?: RouterFeedback
  recent?: ModelDecision[]
  onChange: (config: ModelRouterConfig) => void
  error?: string
  lang?: ModelRouterLang
}

const EN = {
  title: 'Intelligent router',
  score: 'Score',
  vendor: 'Provider',
  route: 'Route / transport',
  subtitle: 'Choose a scene, set the balance, and compare the models for this task.',
  enabled: 'Enabled',
  disabled: 'Disabled',
  toggle: 'Router enable switch',
  previewOnly: 'Preview only; no actual routing',
  preview: 'Preview',
  scene: 'Scene',
  sceneCtf: 'CTF',
  sceneForensics: 'Forensics',
  sceneMultimodal: 'Multimodal',
  sceneGeneral: 'General',
  sceneCustom: 'Custom',
  scope: 'Scope',
  global: 'Global',
  stage: 'Stage',
  subtask: 'Subtask',
  stageName: 'Stage name',
  subtaskName: 'Subtask name',
  stagePlaceholder: 'Enter a stage name',
  subtaskPlaceholder: 'Enter a subtask name',
  nameRequired: 'Enter a name before adjusting this scope.',
  taskDescription: 'Task description',
  taskPlaceholder: 'Describe the task to preview',
  source: 'Source',
  balance: 'Economy ↔ quality',
  economy: 'Economy',
  quality: 'Quality',
  balanceValue: 'Balance {value}',
  chart: 'Fit score preview',
  chartDisabled: 'Disabled · preview only',
  chartNote: 'Higher scores fit this task better. Click a model for details.',
  previewWinner: 'Preview winner: {model}',
  previewNone: 'Preview: no eligible model for this task.',
  winner: 'Preview winner',
  eligibleLower: 'Eligible, lower score',
  excluded: 'Excluded',
  unknown: 'unknown',
  details: 'Details',
  modalities: 'Modalities',
  inputModalities: 'Input modalities',
  outputModalities: 'Output modalities',
  context: 'Context window',
  p50: 'P50 latency',
  price: 'Price multiplier',
  success: 'Success rate',
  reason: 'Reason',
  recent: 'Recent actual selections',
  recentEmpty: 'No actual selections recorded yet.',
  selectedActual: 'Selected',
  noSelection: 'No selection',
  reasoningEffort: 'reasoning effort',
  routeAlias: 'route alias',
  advanced: 'Advanced: models and scenes',
  advancedHint: 'Edit model capabilities and scene needs, then apply and save.',
  apply: 'Apply',
  advancedInvalid: 'Invalid JSON.',
  taskSampleCtf: 'Solve this multi-step CTF capture-the-flag challenge and explain the exploit chain.',
  taskSampleForensics: 'Build a forensic incident timeline from disk image evidence and produce a structured report.',
  taskSampleMultimodal: 'Read this screenshot and describe the image, then summarize its text.',
  taskSampleGeneral: 'Summarize this note.',
  exclProvider: 'Provider not configured: {value}',
  exclUnknownScene: 'Unknown scene: {value}',
  exclCatalogIncomplete: 'Catalog is incomplete',
  exclCatalogUnavailable: 'Catalog is unavailable',
  exclCatalogFailure: 'Catalog failed for: {value}',
  exclCatalogGroupMissing: 'Catalog group missing: {value}',
  exclNotInCatalog: 'Not in live catalog: {value}',
  exclNotAvailable: 'Not in available models: {value}',
  exclInputModality: 'Missing input modality: {value}',
  exclOutputModality: 'Missing output modality: {value}',
  exclOutputShape: 'Unsupported output shape: {value}',
  exclContext: 'Context requirement: {value}',
  exclReasoning: 'Needs reasoning depth: {value}',
  exclStructured: 'No structured output support',
  exclMultistep: 'No multi-step support',
  exclLatencyUnknown: 'Latency unknown (limit {value} ms)',
  exclLatency: 'Latency too high: {value}',
  exclCostUnknown: 'Price unknown (limit {value}×)',
  exclCost: 'Price too high: {value}',
  exclDisabled: 'Router is disabled',
  exclUnknown: 'Unknown reason',
} as const

type TextKey = keyof typeof EN

const ZH: Record<TextKey, string> = {
  title: '智能路由',
  score: '适配分',
  vendor: '供应商',
  route: '调用线路 / 协议',
  subtitle: '选择场景，拖动滑杆，比较模型。保存后用于后续任务。',
  enabled: '已启用',
  disabled: '未启用',
  toggle: '路由启用开关',
  previewOnly: '仅预览，不执行真实路由',
  preview: '预览',
  scene: '场景',
  sceneCtf: 'CTF 夺旗',
  sceneForensics: '取证',
  sceneMultimodal: '多模态',
  sceneGeneral: '通用',
  sceneCustom: '自定义',
  scope: '作用域',
  global: '全局',
  stage: '阶段',
  subtask: '子任务',
  stageName: '阶段名称',
  subtaskName: '子任务名称',
  stagePlaceholder: '输入阶段名',
  subtaskPlaceholder: '输入子任务名',
  nameRequired: '先填写名称，再调整该作用域的预算。',
  taskDescription: '任务描述',
  taskPlaceholder: '描述要预览的任务',
  source: '来源',
  balance: '省钱 ↔ 质量',
  economy: '省钱',
  quality: '质量',
  balanceValue: '预算 {value}',
  chart: '适配分预览',
  chartDisabled: '未启用 · 仅预览',
  chartNote: '分数越高越适合当前任务。点击模型查看依据。',
  previewWinner: '预览首选：{model}',
  previewNone: '预览：当前任务没有可用模型。',
  winner: '预览首选',
  eligibleLower: '符合条件，得分较低',
  excluded: '已排除',
  unknown: '未知',
  details: '详情',
  modalities: '模态',
  inputModalities: '输入模态',
  outputModalities: '输出模态',
  context: '上下文窗口',
  p50: 'P50 延迟',
  price: '价格倍数',
  success: '成功率',
  reason: '原因',
  recent: '最近实际选择',
  recentEmpty: '还没有实际选择记录。',
  selectedActual: '实际选择',
  noSelection: '未选择',
  reasoningEffort: '推理档位',
  routeAlias: '路由别名',
  advanced: '高级：模型与场景',
  advancedHint: '调整模型能力与场景要求，应用后再保存。',
  apply: '应用',
  advancedInvalid: 'JSON 格式无效。',
  taskSampleCtf: '解决这个多步 CTF 夺旗题目，并解释漏洞利用链。',
  taskSampleForensics: '根据磁盘镜像证据梳理取证事件时间线，并输出结构化报告。',
  taskSampleMultimodal: '识别这张截图里的文字，描述图片内容并总结。',
  taskSampleGeneral: '总结这段笔记。',
  exclProvider: '供应商未配置：{value}',
  exclUnknownScene: '未知场景：{value}',
  exclCatalogIncomplete: '模型目录不完整',
  exclCatalogUnavailable: '模型目录不可用',
  exclCatalogFailure: '模型目录故障：{value}',
  exclCatalogGroupMissing: '目录缺少分组：{value}',
  exclNotInCatalog: '不在实时目录：{value}',
  exclNotAvailable: '不在可用模型列表：{value}',
  exclInputModality: '缺少输入模态：{value}',
  exclOutputModality: '缺少输出模态：{value}',
  exclOutputShape: '不支持输出形态：{value}',
  exclContext: '上下文需求：{value}',
  exclReasoning: '需要推理深度：{value}',
  exclStructured: '不支持结构化输出',
  exclMultistep: '不支持多步任务',
  exclLatencyUnknown: '延迟未知（上限 {value} ms）',
  exclLatency: '延迟过高：{value}',
  exclCostUnknown: '价格未知（上限 {value}×）',
  exclCost: '价格过高：{value}',
  exclDisabled: '路由未启用',
  exclUnknown: '未知原因',
}

const DICTIONARY: Record<ModelRouterLang, Record<TextKey, string>> = { en: EN, zh: ZH }
const SCENE_ORDER = ['ctf', 'forensics', 'multimodal', 'general']
const SCENE_LABEL: Record<string, TextKey> = {
  ctf: 'sceneCtf', forensics: 'sceneForensics', multimodal: 'sceneMultimodal', general: 'sceneGeneral',
}

const SAMPLES: Record<ModelRouterLang, Record<string, { description: string; source: string }>> = {
  en: {
    ctf: { description: EN.taskSampleCtf, source: 'ctf' },
    forensics: { description: EN.taskSampleForensics, source: 'forensics' },
    multimodal: { description: EN.taskSampleMultimodal, source: 'chat' },
    general: { description: EN.taskSampleGeneral, source: 'chat' },
  },
  zh: {
    ctf: { description: ZH.taskSampleCtf, source: 'ctf' },
    forensics: { description: ZH.taskSampleForensics, source: 'forensics' },
    multimodal: { description: ZH.taskSampleMultimodal, source: 'chat' },
    general: { description: ZH.taskSampleGeneral, source: 'chat' },
  },
}

function sceneNamesOf(config: ModelRouterConfig): string[] {
  const names = Object.keys(config.scenes ?? {})
  const ordered = SCENE_ORDER.filter(name => names.includes(name))
  return [...ordered, ...names.filter(name => !ordered.includes(name))]
}

function initialScene(config: ModelRouterConfig): string {
  const names = sceneNamesOf(config)
  return names.includes('general') ? 'general' : names[0] ?? 'general'
}

function sampleFor(scene: string, lang: ModelRouterLang): { description: string; source: string } {
  return SAMPLES[lang][scene] ?? { description: SAMPLES[lang].general!.description, source: 'chat' }
}

function clampBalance(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function compareCandidates(left: ModelCandidate, right: ModelCandidate): number {
  if (right.score !== left.score) return right.score - left.score
  if (left.eligible !== right.eligible) return left.eligible ? -1 : 1
  return `${left.provider}/${left.model}`.localeCompare(`${right.provider}/${right.model}`)
}

function humanizeExclusion(raw: string, t: Translate): string {
  if (!raw) return t('exclUnknown')
  const [code = '', ...rest] = raw.split(':')
  const value = rest.join(':')
  switch (code) {
    case 'provider-not-configured': return t('exclProvider', { value })
    case 'unknown-scene': return t('exclUnknownScene', { value })
    case 'catalog-incomplete': return t('exclCatalogIncomplete')
    case 'catalog-unavailable': return t('exclCatalogUnavailable')
    case 'catalog-failure': return t('exclCatalogFailure', { value })
    case 'catalog-group-missing': return t('exclCatalogGroupMissing', { value })
    case 'not-in-catalog': return t('exclNotInCatalog', { value })
    case 'not-in-available-models': return t('exclNotAvailable', { value })
    case 'input-modality': return t('exclInputModality', { value })
    case 'output-modality': return t('exclOutputModality', { value })
    case 'output-shape': return t('exclOutputShape', { value })
    case 'context': return t('exclContext', { value })
    case 'reasoning-depth': return t('exclReasoning', { value })
    case 'structured': return t('exclStructured')
    case 'multistep': return t('exclMultistep')
    case 'latency-unknown': return t('exclLatencyUnknown', { value })
    case 'latency': return t('exclLatency', { value })
    case 'cost-unknown': return t('exclCostUnknown', { value })
    case 'cost': return t('exclCost', { value })
    case 'disabled': return t('exclDisabled')
    default: return t('exclUnknown')
  }
}

function candidateLine(candidate: ModelCandidate, winner: boolean, t: Translate): string {
  if (!candidate.eligible) return `${t('excluded')}: ${humanizeExclusion(candidate.exclusions[0] ?? '', t)}`
  const parts = candidate.components
  const labels = { quality: t('quality'), speed: t('p50'), cost: t('economy'), reliability: t('success'), context: t('context') }
  const strongest = (Object.keys(labels) as Array<keyof typeof labels>).sort((a, b) => parts[b] - parts[a])[0]!
  return `${winner ? t('winner') : t('eligibleLower')} · ${labels[strongest]}`
}

function actualReason(reason: string[], t: Translate): string {
  return reason.map(item => {
    const [code = '', ...rest] = item.split(':')
    const value = rest.join(':')
    switch (code) {
      case 'selected': return `${t('selectedActual')} ${value}`
      case 'disabled': return t('disabled')
      case 'unknown-scene': return t('exclUnknownScene', { value })
      case 'catalog-incomplete': return t('exclCatalogIncomplete')
      case 'catalog-unavailable': return t('exclCatalogUnavailable')
      case 'no-selection':
        if (value === 'disabled') return t('exclDisabled')
        if (value === 'unknown-scene') return t('exclUnknownScene', { value: '' })
        if (value === 'catalog-incomplete') return t('exclCatalogIncomplete')
        if (value === 'catalog-unavailable') return t('exclCatalogUnavailable')
        if (value === 'no-eligible-model') return t('previewNone')
        return t('noSelection')
      case 'reasoning-effort': return `${t('reasoningEffort')}: ${value}`
      case 'route-alias': return `${t('routeAlias')}: ${value}`
      default: return item
    }
  }).join(' · ')
}

function formatNumber(value: number, lang: ModelRouterLang): string {
  return new Intl.NumberFormat(lang === 'zh' ? 'zh-CN' : 'en-US').format(value)
}

function profileOf(config: ModelRouterConfig, candidate: ModelCandidate): ModelProfile | undefined {
  return config.profiles.find(profile => profile.provider === candidate.provider && profile.model === candidate.model)
}

function useRankAnimation(): (model: string) => (node: HTMLLIElement | null) => void {
  const rows = useRef(new Map<string, HTMLLIElement>())
  const positions = useRef(new Map<string, number>())
  const frames = useRef<number[]>([])
  const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
  useIsomorphicLayoutEffect(() => {
    const next = new Map<string, number>()
    for (const [model, node] of rows.current) next.set(model, node.getBoundingClientRect().top)
    const reduce = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (!reduce) {
      for (const [model, node] of rows.current) {
        const before = positions.current.get(model)
        const after = next.get(model)
        if (before === undefined || after === undefined || before === after) continue
        const delta = before - after
        node.style.transition = 'none'
        node.style.transform = `translateY(${delta}px)`
        void node.offsetHeight
        const frame = window.requestAnimationFrame(() => {
          node.style.transition = ''
          node.style.transform = ''
        })
        frames.current.push(frame)
      }
    }
    positions.current = next
  })
  useEffect(() => () => {
    for (const frame of frames.current) window.cancelAnimationFrame(frame)
  }, [])
  return useCallback((model: string) => (node: HTMLLIElement | null) => {
    if (node) rows.current.set(model, node)
    else rows.current.delete(model)
  }, [])
}

export function ModelRouterView(props: ModelRouterViewProps): ReactElement {
  const { config, catalog, feedback, recent, onChange, error, lang = 'zh' } = props
  const t = useCallback<Translate>((key, params) => {
    const template = DICTIONARY[lang][key]
    return params
      ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
      : template
  }, [lang])

  const scenes = useMemo(() => sceneNamesOf(config), [config])
  const [scene, setScene] = useState(() => initialScene(config))
  const [scope, setScope] = useState<Scope>('global')
  const [stageName, setStageName] = useState(() => Object.keys(config.stages ?? {})[0] ?? '')
  const [subtaskName, setSubtaskName] = useState(() => Object.keys(config.subtasks ?? {})[0] ?? '')
  const [description, setDescription] = useState(() => sampleFor(initialScene(config), lang).description)
  const [source, setSource] = useState(() => sampleFor(initialScene(config), lang).source)
  const [advancedDraft, setAdvancedDraft] = useState(() => JSON.stringify({
    profiles: config.profiles,
    scenes: config.scenes,
  }, null, 2))
  const [advancedError, setAdvancedError] = useState('')
  const refFor = useRankAnimation()

  const advancedValue = useMemo(() => JSON.stringify({
    profiles: config.profiles,
    scenes: config.scenes,
  }, null, 2), [config.profiles, config.scenes])
  useEffect(() => { setAdvancedDraft(advancedValue) }, [advancedValue])

  useEffect(() => {
    const knownSamples = Object.values(SAMPLES).flatMap(entries => Object.values(entries))
    setDescription(previous => knownSamples.some(sample => sample.description === previous)
      ? sampleFor(scene, lang).description : previous)
    setSource(previous => knownSamples.some(sample => sample.source === previous)
      ? sampleFor(scene, lang).source : previous)
  }, [lang, scene])

  const activeName = scope === 'stage' ? stageName.trim() : scope === 'subtask' ? subtaskName.trim() : ''
  const canAdjust = scope === 'global' || activeName.length > 0
  const balance = scope === 'global'
    ? config.balance
    : scope === 'stage'
      ? config.stages?.[activeName]?.balance ?? config.balance
      : config.subtasks?.[activeName]?.balance ?? config.balance
  const sliderValue = clampBalance(balance)

  const previewConfig = useMemo<ModelRouterConfig>(() => config.enabled ? config : { ...config, enabled: true },
    [config])
  const task = useMemo(() => ({
    description,
    ...(source.trim() ? { source: source.trim() } : {}),
    scene,
    ...(scope === 'stage' && activeName ? { stage: activeName } : {}),
    ...(scope === 'subtask' && activeName ? { subtaskType: activeName } : {}),
  }), [description, source, scene, scope, activeName])
  const decision = useMemo(() => selectModel(previewConfig, task, catalog ?? { groups: [] }, feedback),
    [previewConfig, task, catalog, feedback])
  const candidates = useMemo(() => [...decision.candidates].sort(compareCandidates), [decision])
  const winnerModel = decision.selected === null ? undefined : `${decision.selected.provider}/${decision.selected.model}`

  const changeScene = (next: string) => {
    setScene(next)
    const sample = sampleFor(next, lang)
    setDescription(sample.description)
    setSource(sample.source)
  }
  const changeScope = (next: Scope) => {
    setScope(next)
    if (next === 'stage' && !stageName.trim()) setStageName(Object.keys(config.stages ?? {})[0] ?? '')
    if (next === 'subtask' && !subtaskName.trim()) setSubtaskName(Object.keys(config.subtasks ?? {})[0] ?? '')
  }
  const changeBalance = (value: number) => {
    const next = clampBalance(value)
    if (scope === 'global') {
      onChange({ ...config, balance: next })
      return
    }
    if (!activeName) return
    if (scope === 'stage') {
      onChange({
        ...config,
        stages: { ...config.stages, [activeName]: { ...config.stages?.[activeName], balance: next } },
      })
      return
    }
    onChange({
      ...config,
      subtasks: { ...config.subtasks, [activeName]: { ...config.subtasks?.[activeName], balance: next } },
    })
  }
  const applyAdvanced = () => {
    try {
      const parsed = JSON.parse(advancedDraft) as { profiles?: ModelProfile[]; scenes?: Record<string, SceneConfig> }
      if (parsed === null || typeof parsed !== 'object') throw new Error('object')
      const next: ModelRouterConfig = { ...config }
      if (Array.isArray(parsed.profiles)) next.profiles = parsed.profiles
      if (parsed.scenes && typeof parsed.scenes === 'object' && !Array.isArray(parsed.scenes)) next.scenes = parsed.scenes
      setAdvancedError('')
      onChange(next)
    } catch {
      setAdvancedError(t('advancedInvalid'))
    }
  }

  return <section className="dt-model-router" data-lang={lang}>
    <style>{MODEL_ROUTER_STYLES}</style>
    <header className="dt-model-router-head">
      <div>
        <h2 className="dt-model-router-title">{t('title')}</h2>
        <p className="dt-model-router-subtitle">{t('subtitle')}</p>
      </div>
      <button type="button" role="switch" aria-checked={config.enabled} aria-label={t('toggle')}
        className="dt-model-router-switch" onClick={() => onChange({ ...config, enabled: !config.enabled })}>
        <span className="dt-model-router-switch-track" aria-hidden="true"><span className="dt-model-router-switch-thumb" /></span>
        <span>{config.enabled ? t('enabled') : t('disabled')}</span>
      </button>
    </header>

    {config.enabled ? null : <p className="dt-model-router-banner" role="status">
      {t('disabled')} · {t('previewOnly')}
    </p>}
    {error !== undefined && config.enabled ? <p className="dt-model-router-error" role="alert">{error}</p> : null}

    <div className="dt-model-router-controls">
      <label className="dt-model-router-field">
        <span>{t('scene')}</span>
        <select className="dt-model-router-select" aria-label={t('scene')} value={scene}
          onChange={event => changeScene(event.target.value)}>
          {scenes.map(name => <option key={name} value={name}>
            {SCENE_LABEL[name] === undefined ? `${t('sceneCustom')} · ${name}` : t(SCENE_LABEL[name]!)}
          </option>)}
        </select>
      </label>
      <label className="dt-model-router-field">
        <span>{t('scope')}</span>
        <select className="dt-model-router-select" aria-label={t('scope')} value={scope}
          onChange={event => changeScope(event.target.value as Scope)}>
          <option value="global">{t('global')}</option>
          <option value="stage">{t('stage')}</option>
          <option value="subtask">{t('subtask')}</option>
        </select>
      </label>
      {scope === 'stage' ? <label className="dt-model-router-field">
        <span>{t('stageName')}</span>
        <input className="dt-model-router-input" aria-label={t('stageName')} value={stageName}
          placeholder={t('stagePlaceholder')} onChange={event => setStageName(event.target.value)} />
      </label> : null}
      {scope === 'subtask' ? <label className="dt-model-router-field">
        <span>{t('subtaskName')}</span>
        <input className="dt-model-router-input" aria-label={t('subtaskName')} value={subtaskName}
          placeholder={t('subtaskPlaceholder')} onChange={event => setSubtaskName(event.target.value)} />
      </label> : null}
      <label className="dt-model-router-field dt-model-router-task">
        <span>{t('taskDescription')}</span>
        <textarea className="dt-model-router-textarea" aria-label={t('taskDescription')} value={description}
          placeholder={t('taskPlaceholder')} rows={2} onChange={event => setDescription(event.target.value)} />
      </label>
      <label className="dt-model-router-field">
        <span>{t('source')}</span>
        <input className="dt-model-router-input" aria-label={t('source')} value={source}
          onChange={event => setSource(event.target.value)} />
      </label>
    </div>

    <div className="dt-model-router-balance">
      <label className="dt-model-router-slider-label">
        <span>{t('balance')} <output>{sliderValue}</output></span>
        <input type="range" min={0} max={100} step={1} value={sliderValue} disabled={!canAdjust}
          aria-label={t('balance')} onInput={event => changeBalance(Number(event.currentTarget.value))} onChange={() => {}} />
        <span className="dt-model-router-slider-ends"><span>{t('economy')}</span><span>{t('quality')}</span></span>
      </label>
      <span className="dt-model-router-balance-value">{t('balanceValue', { value: sliderValue })}</span>
      {canAdjust ? null : <span className="dt-model-router-hint">{t('nameRequired')}</span>}
    </div>

    <section className="dt-model-router-chart" data-kind="preview" aria-label={t('chart')}>
      <div className="dt-model-router-chart-head">
        <h3 className="dt-model-router-heading">{t('chart')}</h3>
        <span className="dt-model-router-badge">{config.enabled ? t('preview') : t('chartDisabled')}</span>
      </div>
      <p className="dt-model-router-note">{t('chartNote')}</p>
      <p className="dt-model-router-decision" aria-live="polite">
        {decision.selected === null
          ? t('previewNone')
          : t('previewWinner', { model: `${decision.selected.provider}/${decision.selected.model}` })}
      </p>
      <ol className="dt-model-router-rows" aria-label={t('chart')}>
        {candidates.map((candidate, index) => {
          const key = `${candidate.provider}/${candidate.model}`
          const winner = key === winnerModel
          const profile = profileOf(config, candidate)
          const width = Math.max(0, Math.min(100, candidate.score)) / 100
          return <li key={key} ref={refFor(key)} className="dt-model-router-row"
            data-model-id={key} data-score={candidate.score.toFixed(2)}
            data-eligible={candidate.eligible ? 'true' : 'false'} data-winner={winner ? 'true' : 'false'}>
            <details className="dt-model-router-item">
              <summary className="dt-model-router-summary">
                <span className="dt-model-router-row-head">
                  <span className="dt-model-router-rank" aria-hidden="true">{index + 1}</span>
                  <span className="dt-model-router-model">{key}</span>
                  <span className="dt-model-router-score" aria-label={t('score')}>{candidate.score.toFixed(2)}</span>
                </span>
                <span className="dt-model-router-bar" aria-hidden="true">
                  <svg viewBox="0 0 100 10" preserveAspectRatio="none">
                    <rect className="dt-model-router-fill" x="0" y="0" width="100" height="10"
                      style={{ transform: `scaleX(${width})` }} />
                  </svg>
                </span>
                <span className="dt-model-router-row-reason">{candidateLine(candidate, winner, t)}</span>
              </summary>
              <div className="dt-model-router-detail">
                <dl className="dt-model-router-kv">
                  <dt>{t('vendor')}</dt><dd>{candidate.provider}</dd>
                  <dt>{t('route')}</dt><dd>{candidate.route ?? config.routeAliases[candidate.provider] ?? candidate.provider} / {('transport' in (profile ?? {}) ? (profile as ModelProfile & { transport?: string }).transport : undefined) ?? ({ 'magpie-responses': 'responses', 'magpie-anthropic': 'anthropic', magpie: 'chat-completions' } as Record<string, string>)[candidate.route ?? config.routeAliases[candidate.provider] ?? candidate.provider] ?? t('unknown')}</dd>
                  <dt>{t('inputModalities')}</dt>
                  <dd>{profile?.modalities?.input?.length ? profile.modalities.input.join(' + ') : t('unknown')}</dd>
                  <dt>{t('outputModalities')}</dt>
                  <dd>{profile?.modalities?.output?.length ? profile.modalities.output.join(' + ') : t('unknown')}</dd>
                  <dt>{t('context')}</dt>
                  <dd className="dt-model-router-mono">{profile?.contextWindow == null ? t('unknown') : formatNumber(profile.contextWindow, lang)}</dd>
                  <dt>{t('p50')}</dt>
                  <dd className="dt-model-router-mono">{profile?.p50Ms === null || profile?.p50Ms === undefined
                    ? t('unknown') : `${Math.round(profile.p50Ms)} ms`}</dd>
                  <dt>{t('price')}</dt>
                  <dd className="dt-model-router-mono">{profile?.priceMultiplier === null || profile?.priceMultiplier === undefined
                    ? t('unknown') : `${profile.priceMultiplier}×`}</dd>
                  <dt>{t('success')}</dt>
                  <dd className="dt-model-router-mono">{profile?.successRate === null || profile?.successRate === undefined
                    ? t('unknown') : `${Math.round(profile.successRate * 100)}%`}</dd>
                </dl>
                {candidate.exclusions.length === 0 ? null : <div className="dt-model-router-why">
                  <span>{t('reason')}</span>
                  <ul>{candidate.exclusions.map(reason => <li key={reason}>{humanizeExclusion(reason, t)}</li>)}</ul>
                </div>}
              </div>
            </details>
          </li>
        })}
      </ol>
    </section>

    <section className="dt-model-router-recent" data-kind="actual" aria-label={t('recent')}>
      <h3 className="dt-model-router-heading">{t('recent')}</h3>
      {recent === undefined || recent.length === 0 ? <p className="dt-model-router-note">{t('recentEmpty')}</p>
        : <ol className="dt-model-router-recent-list">
          {recent.slice(-5).reverse().map((item, index) => <li key={`${item.scene}-${item.balance}-${index}`}
            className="dt-model-router-recent-item">
            <span className="dt-model-router-mono">{item.selected === null
              ? t('noSelection') : `${item.selected.provider}/${item.selected.model}`}</span>
            <span className="dt-model-router-recent-meta">{item.scene} · {item.balance} · {actualReason(item.reason, t)}</span>
          </li>)}
        </ol>}
    </section>

    <details className="dt-model-router-advanced">
      <summary>{t('advanced')}</summary>
      <p className="dt-model-router-note">{t('advancedHint')}</p>
      <textarea className="dt-model-router-textarea dt-model-router-json" aria-label={t('advanced')}
        rows={10} value={advancedDraft} onChange={event => setAdvancedDraft(event.target.value)} />
      {advancedError ? <p className="dt-model-router-error" role="alert">{advancedError}</p> : null}
      <button type="button" className="dt-model-router-apply" onClick={applyAdvanced}>{t('apply')}</button>
    </details>
  </section>
}
