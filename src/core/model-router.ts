/**
 * Pure model-selection core. It reads a task, infers English/Chinese features, applies hard eligibility gates, then
 * scores only the profiles that the live catalog and the configured routes both allow. It performs no network or
 * provider calls; the integration layer executes the returned choice.
 */
import type { Modality, ModelProfile, ModelRouterConfig, OutputShape, RouterOverride, TaskInput } from '../model-router.ts'
import { DEFAULT_SCENES } from '../model-router.ts'
import type { SceneConfig } from '../model-router.ts'

/** Features inferred from a task description plus any explicit overrides. Tolerances are hard limits, not preferences. */
export interface TaskFeatures {
  transport?: TaskInput['transport']
  inputModalities: Modality[]
  outputModalities: Modality[]
  outputShape: OutputShape
  contextTokens: number
  reasoningDepth: 1 | 2 | 3
  multistep: boolean
  structured: boolean
  longChain: boolean
  taskShape: 'single-step' | 'planning' | 'long-chain'
  maxLatencyMs?: number
  maxPriceMultiplier?: number
}

/** One live catalog group; ids are provider names (including documented route aliases). */
export interface CatalogModel {
  id: string
  reasoning?: string[]
}

export interface CatalogGroup {
  id: string
  models: CatalogModel[]
}

/** A live `/models` snapshot. `has_more`/`hasMore` true (or `complete` false) means it is incomplete and unusable. */
export interface ModelCatalog {
  groups: CatalogGroup[]
  failures?: string[] | Record<string, unknown>
  availableModels?: string[]
  hasMore?: boolean
  has_more?: boolean
  complete?: boolean
}

export interface RouterFeedbackRecord {
  provider: string
  model: string
  scene?: string
  bucket?: string
  p50Ms?: number | null
  success?: boolean
  failure?: string
  event?: string
  at?: string | number
}

export interface RouterFeedback {
  records?: RouterFeedbackRecord[]
  window?: number
}

export interface ScoreWeights {
  quality: number
  speed: number
  cost: number
  reliability: number
  context: number
}

export interface ScoreComponents {
  quality: number
  speed: number
  cost: number
  reliability: number
  context: number
  feedback: number
}

export interface ModelCandidate {
  provider: string
  model: string
  profileId: string
  route?: string
  eligible: boolean
  exclusions: string[]
  score: number
  components: ScoreComponents
  reasoningEfforts: string[]
  selectedReasoningEffort?: string
  explanations: string[]
}

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
  route?: string
}

export interface ModelDecision {
  selected: ModelSelection | null
  reason: string[]
  candidates: ModelCandidate[]
  features: TaskFeatures
  scene: string
  balance: number
}

interface FeedbackStats {
  p50Ms?: number
  successRate?: number
  failurePenalty: number
  failures: Record<string, number>
  sampleCount: number
}

type MutableOverride = RouterOverride & { description?: never; source?: never }

const TEXT_MODALITY: Modality[] = ['text']
const INPUT_CLUES: Array<[Modality, RegExp]> = [
  ['image', /(?<!disk )(?<!disk-)(?<!磁盘)(?:\bimage\b|\bscreenshot\b|\bphoto\b|\bpicture\b|\bvision\b|\bocr\b|\bpixel\b|\bdiagram\b|\bchart\b|图片|截图|图像|照片|影像|看图|识图|视觉|文字识别|识别(?:图片|截图|图像|照片|文字))/i],
  ['video', /\bvideo\b|\bclip\b|\bframe\b|\bfootage\b|\bmovie\b|视频|影片|短片|录像|视频帧/i],
  ['audio', /\baudio\b|\bsound\b|\bvoice\b|\bspeech\b|\btranscri\w*\b|\brecording\b|\bpodcast\b|音频|声音|语音|录音|转写|播客|语音识别/i],
]
const OUTPUT_CLUES: Array<[Modality, RegExp]> = [
  ['image', /\b(?:generate|create|render|produce|output)\b(?:(?!\bfrom\b|\busing\b|\bbased\s+on\b)[^.])*\bimage\b|\bdraw\b|\bimage generation\b|(?:生成|创建|绘制|画|输出|制作)(?:(?!基于|根据|参考|输入|使用)[^。！？.!?])*(?:图片|图像)|(?:图片|图像)生成(?!.*(?:视频|音频|语音|声音))/i],
  ['video', /\b(?:generate|create|render|produce|output)\b(?:(?!\bfrom\b|\busing\b|\bbased\s+on\b)[^.])*\bvideo\b|\bvideo output\b|(?:生成|创建|渲染|制作|输出)(?:(?!基于|根据|参考|输入|使用)[^。！？.!?])*视频|视频生成/i],
  ['audio', /\b(?:generate|create|render|produce|output)\b(?:(?!\bfrom\b|\busing\b|\bbased\s+on\b)[^.])*\baudio\b|\bvoice output\b|\bspeech output\b|\bspeak\b|(?:生成|合成|输出|制作)(?:(?!基于|根据|参考|输入|使用)[^。！？.!?])*(?:音频|语音|声音)|语音合成|配音|朗读/i],
]
const OUTPUT_SHAPES: Array<[OutputShape, RegExp]> = [
  ['json', /\bjson\b|JSON/],
  ['yaml', /\byaml\b|\byml\b|YAML/],
  ['xml', /\bxml\b|XML/],
  ['csv', /\bcsv\b|CSV|逗号分隔/],
  ['table', /\btable\b|表格|Markdown 表格/i],
  ['report', /\breport\b|\breport template\b|报告|总结报告|分析报告|报告模板/i],
  ['code', /\bcode\b|\bsource code\b|\bfunction\b|代码|写(?:一个|个)?函数|函数实现/i],
  ['markdown', /\bmarkdown\b|\bmd\b|Markdown/],
]
const GENERATED_MEDIA = /\b(?:generate|create|render|draw|produce|output)\b(?:(?!\bfrom\b|\busing\b|\bbased\s+on\b)[^.])*\b(?:image|video|audio)\b|(?:生成|创建|绘制|画|输出|制作|合成|渲染)(?:(?!基于|根据|参考|输入|使用)[^。！？.!?])*(?:图片|图像|视频|音频|语音|声音|影片)/gi
const LONG_CHAIN = /\blong[- ]chain\b|\bdeep reasoning\b|\bchain[- ]of[- ]thought\b|\bend[- ]to[- ]end\b|\bprove\b|\bproof\b|\bcomplex\b|\bexploit chain\b|长链|长链推理|推理链|思维链|端到端|复杂|证明|漏洞利用链|架构/i
const PLANNING = /\bplan\b|\broadmap\b|\bdesign\b|\borchestrat\w*\b|\bpipeline\b|\bworkflow\b|\binvestigat\w*\b|\btriage\b|\bsequence\b|规划|计划|路线图|设计|编排|流程|工作流|调查|研判|分诊|多步/i
const TRIVIAL = /\btrivial\b|\bsimple\b|\bquick\b|\brename\b|\btypo\b|\bformat\b|\bhello\b|\bone[- ]?line\b|\blookup\b|\bcapital\b|\b2 \+ 2\b|简单|快速|重命名|拼写错误|格式化|你好|一行|查一下|首都是|2\s*\+\s*2/i
const STRUCTURED = /\bjson\b|\bschema\b|\bstructured\b|\byaml\b|\bxml\b|\btable\b|\bcsv\b|\boutput format\b|\breport template\b|结构化|表格|输出格式|报告模板|模式/i
const CTF = /\bctf\b|\bcapture the flag\b|\bexploit\b|\bpwn\b|\breverse engineer\w*\b|\bflag\b|夺旗|漏洞利用|逆向|旗标/i
const FORENSICS = /\bforensic\w*\b|\bincident\b|\btimeline\b|\bdisk image\b|\bmalware\b|\bevidence\b|\bmemory dump\b|取证|数字取证|事件|时间线|磁盘镜像|恶意软件|证据|内存转储/i

const clamp = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value))

function uniqueModalities(values: Modality[]): Modality[] {
  const seen = new Set<Modality>()
  const result: Modality[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      result.push(value)
    }
  }
  return result.length ? result : [...TEXT_MODALITY]
}

function inferredModalities(text: string, clues: Array<[Modality, RegExp]>, includeText = true): Modality[] {
  const found = clues.filter(([, pattern]) => pattern.test(text)).map(([modality]) => modality)
  return found.length ? uniqueModalities([...(includeText ? TEXT_MODALITY : []), ...found]) : [...TEXT_MODALITY]
}

function inferredOutputShape(text: string): OutputShape {
  return OUTPUT_SHAPES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'text'
}

function definedOverride(value: RouterOverride | undefined): MutableOverride {
  if (!value) return {}
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as MutableOverride
}

function mergeOverrides(...parts: Array<RouterOverride | undefined>): MutableOverride {
  return Object.assign({}, ...parts.map(definedOverride)) as MutableOverride
}

function taskOverride(input: TaskInput): MutableOverride {
  const { description: _description, source: _source, ...rest } = input
  return rest as MutableOverride
}

function mergeTask(input: TaskInput, base?: RouterOverride): TaskInput {
  return {
    description: input.description,
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...mergeOverrides(base, taskOverride(input)),
  }
}

function estimateContext(input: TaskInput, text: string, longChain: boolean): number {
  const source = (input.source ?? '').toLowerCase()
  let estimate = Math.max(1024, Math.ceil(input.description.length / 3))
  if (/github|git|code|repo|ci\b/.test(source)) estimate *= 4
  if (/ctf|forensic|security/.test(source)) estimate *= 8
  if (/feishu|chat|slack/.test(source)) estimate *= 2
  if (/repository|codebase|source tree|monorepo|仓库|代码库|源代码|项目源码/i.test(text)) estimate = Math.max(estimate, 32_768)
  if (/\blogs?\b|\btranscript\w*\b|\bdocument\w*\b|\bdisk image\b|\btimeline\b|\bmemory dump\b|\bmalware\b|\bevidence\b|日志|转录|文档|磁盘镜像|时间线|内存转储|恶意软件|证据/i.test(text)) estimate = Math.max(estimate, 65_536)
  if (/长上下文|大上下文|上下文窗口|large context/i.test(text)) estimate = Math.max(estimate, 65_536)
  if (/上下文|context/i.test(text)) estimate = Math.max(estimate, 16_384)
  if (CTF.test(text)) estimate = Math.max(estimate, 32_768)
  if (longChain) estimate = Math.max(estimate, 16_384)
  if (input.contextTokens !== undefined) estimate = Math.max(estimate, input.contextTokens)
  return Math.ceil(estimate / 1024) * 1024
}

function inferredScene(input: TaskInput, features: TaskFeatures): string {
  if (input.scene) return input.scene
  const source = (input.source ?? '').toLowerCase()
  const text = input.description
  if (/\bctf\b|security/.test(source) || CTF.test(text)) return 'ctf'
  if (/forensic/.test(source) || FORENSICS.test(text)) return 'forensics'
  if (features.inputModalities.some(modality => modality !== 'text')
    || features.outputModalities.some(modality => modality !== 'text')) return 'multimodal'
  return 'general'
}

/**
 * Extract input/output modalities, output shape, context size, reasoning depth, and task shape. Explicit overrides
 * always win; text inference runs only for fields the caller left undefined.
 */
export function extractTaskFeatures(input: TaskInput, base?: RouterOverride): TaskFeatures {
  const merged = mergeTask(input, base)
  const text = merged.description
  const source = (merged.source ?? '').toLowerCase()
  const securitySource = /ctf|forensic|security/.test(source)
  const securityTask = CTF.test(text) || FORENSICS.test(text)
  const longChain = merged.longChain ?? (LONG_CHAIN.test(text) || securitySource || securityTask)
  const multistep = merged.multistep ?? (longChain || PLANNING.test(text) || securitySource)
  const outputShape = merged.outputShape ?? inferredOutputShape(text)
  const structured = merged.structured ?? (outputShape !== 'text' || STRUCTURED.test(text))
  const reasoningDepth = merged.reasoningDepth ?? (longChain ? 3
    : multistep ? 2
      : TRIVIAL.test(text) ? 1 : 2)
  const outputModalities = merged.outputModalities
    ? uniqueModalities(merged.outputModalities) : inferredModalities(text, OUTPUT_CLUES, false)
  const inputText = outputModalities.some(modality => modality !== 'text') ? text.replace(GENERATED_MEDIA, ' ') : text
  const inputModalities = merged.inputModalities
    ? uniqueModalities(merged.inputModalities) : inferredModalities(inputText, INPUT_CLUES)
  return {
    ...(merged.transport !== undefined ? { transport: merged.transport } : {}),
    inputModalities,
    outputModalities,
    outputShape,
    contextTokens: estimateContext(merged, text, longChain),
    reasoningDepth,
    multistep,
    structured,
    longChain,
    taskShape: longChain ? 'long-chain' : multistep ? 'planning' : 'single-step',
    ...(merged.maxLatencyMs !== undefined ? { maxLatencyMs: merged.maxLatencyMs } : {}),
    ...(merged.maxPriceMultiplier !== undefined ? { maxPriceMultiplier: merged.maxPriceMultiplier } : {}),
  }
}

/** One coarse context band so feedback from a large-context task does not leak into a small one. */
function contextBand(tokens: number): string {
  if (tokens <= 8_192) return '8k'
  if (tokens <= 32_768) return '32k'
  if (tokens <= 65_536) return '64k'
  if (tokens <= 131_072) return '128k'
  if (tokens <= 262_144) return '256k'
  return '512k'
}

/** Stable cache/feedback key for one feature combination. */
export function featureBucket(features: TaskFeatures): string {
  const inputs = [...features.inputModalities].sort().join('+')
  const outputs = [...features.outputModalities].sort().join('+')
  return [features.taskShape, `r${features.reasoningDepth}`, features.structured ? 'structured' : 'free',
    features.outputShape, features.multistep ? 'multi' : 'single', inputs, outputs,
    `c${contextBand(features.contextTokens)}`, ...(features.transport ? [`transport=${features.transport}`] : [])].join(':')
}

function failureSet(catalog: ModelCatalog): Set<string> {
  const failures = catalog?.failures
  if (!failures) return new Set()
  if (Array.isArray(failures)) return new Set(failures)
  return new Set(Object.entries(failures).filter(([, value]) => !!value).map(([name]) => name))
}

function liveEfforts(model: CatalogModel): string[] {
  return Array.isArray(model.reasoning) ? model.reasoning.filter(item => typeof item === 'string') : []
}

function reasoningIntersection(profile: ModelProfile, model: CatalogModel | undefined): string[] {
  if (!model) return []
  const live = new Set(liveEfforts(model))
  return [...new Set(profile.reasoningEfforts.filter(effort => live.has(effort)))]
}

/**
 * Choose one advertised effort. Only an explicit `reasoningEffortRanking` is treated as weakest-to-strongest; without
 * it the first advertised effort is kept, because the live list order carries no strength guarantee.
 */
function chooseEffort(profile: ModelProfile, efforts: string[], balance: number,
  reasoningDepth: number): { effort?: string; ranked: boolean } {
  if (!efforts.length) return { ranked: false }
  const rank = profile.reasoningEffortRanking ?? []
  const ranked = rank.filter(effort => efforts.includes(effort))
  if (!ranked.length) return { effort: efforts[0], ranked: false }
  if (ranked.length === 1) return { effort: ranked[0], ranked: true }
  return { effort: balance >= 65 || reasoningDepth >= 3 ? ranked[ranked.length - 1] : ranked[0], ranked: true }
}

/** Median rather than mean: a single slow retry must not redefine the latency of a normally fast route. */
function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

function failurePenaltyOf(failure: string): { group: string; penalty: number } {
  const text = failure.toLowerCase()
  if (text.includes('429')) return { group: '429', penalty: 0.12 }
  if (text.includes('503')) return { group: '503', penalty: 0.15 }
  if (text.includes('empty')) return { group: 'empty-body', penalty: 0.18 }
  return { group: 'other', penalty: 0.06 }
}

function feedbackStats(feedback: RouterFeedback | undefined, provider: string, model: string,
  scene: string, bucket: string): FeedbackStats {
  const records = feedback?.records ?? []
  const window = Math.max(1, Math.floor(feedback?.window ?? 10))
  const matching = records.filter(record => record.provider === provider && record.model === model
    && (record.scene === undefined || record.scene === scene)
    && (record.bucket === undefined || record.bucket === bucket))
  const ordered = matching.some(record => record.at !== undefined)
    ? matching.map((record, index) => ({ record, index })).sort((left, right) => {
      const leftTime = typeof left.record.at === 'number' ? left.record.at
        : typeof left.record.at === 'string' ? Date.parse(left.record.at) : 0
      const rightTime = typeof right.record.at === 'number' ? right.record.at
        : typeof right.record.at === 'string' ? Date.parse(right.record.at) : 0
      return leftTime - rightTime || left.index - right.index
    }).map(item => item.record)
    : matching
  const recent = ordered.slice(-window)
  const p50s: number[] = []
  let successes = 0
  let successCount = 0
  let failurePenalty = 0
  const failures: Record<string, number> = {}
  for (const record of recent) {
    if (typeof record.p50Ms === 'number' && Number.isFinite(record.p50Ms) && record.p50Ms >= 0) p50s.push(record.p50Ms)
    if (typeof record.success === 'boolean') {
      successCount += 1
      if (record.success) successes += 1
    }
    if (record.failure) {
      const { group, penalty } = failurePenaltyOf(record.failure)
      failures[group] = (failures[group] ?? 0) + 1
      failurePenalty += penalty
    }
  }
  return {
    ...(p50s.length ? { p50Ms: median(p50s) } : {}),
    ...(successCount ? { successRate: successes / successCount } : {}),
    failurePenalty: Math.min(0.6, failurePenalty),
    failures,
    sampleCount: recent.length,
  }
}

function effectiveWeights(scene: SceneConfig, balance: number): ScoreWeights {
  const raw = scene.weights
  const sum = raw.quality + raw.speed + raw.cost + raw.reliability + raw.context
  const normalized = sum > 0
    ? {
      quality: raw.quality / sum, speed: raw.speed / sum, cost: raw.cost / sum,
      reliability: raw.reliability / sum, context: raw.context / sum,
    }
    : { quality: 0.2, speed: 0.2, cost: 0.2, reliability: 0.2, context: 0.2 }
  const qualityBias = clamp(balance / 100)
  const economyBias = 1 - qualityBias
  const adjusted = {
    quality: normalized.quality * (0.4 + 0.8 * qualityBias),
    speed: normalized.speed * (0.4 + 0.8 * economyBias),
    cost: normalized.cost * (0.4 + 0.8 * economyBias),
    reliability: normalized.reliability * (0.7 + 0.3 * qualityBias),
    context: normalized.context,
  }
  const adjustedSum = adjusted.quality + adjusted.speed + adjusted.cost + adjusted.reliability + adjusted.context
  return adjustedSum > 0
    ? {
      quality: adjusted.quality / adjustedSum, speed: adjusted.speed / adjustedSum,
      cost: adjusted.cost / adjustedSum, reliability: adjusted.reliability / adjustedSum,
      context: adjusted.context / adjustedSum,
    }
    : { quality: 0.2, speed: 0.2, cost: 0.2, reliability: 0.2, context: 0.2 }
}

function scoreProfile(profile: ModelProfile, features: TaskFeatures, scene: SceneConfig,
  balance: number, stats: FeedbackStats): { score: number; components: ScoreComponents; explanations: string[] } {
  const weights = effectiveWeights(scene, balance)
  const requiredContext = Math.max(features.contextTokens, scene.minimumContext)
  const requiredReasoning = Math.max(features.reasoningDepth, scene.minimumReasoning)
  const contextRatio = requiredContext > 0 ? (profile.contextWindow ?? 0) / requiredContext : 1
  const context = clamp(0.5 + Math.log2(Math.max(1, contextRatio)) / 4)
  const profileSuccess = profile.successRate ?? 0.5
  const feedbackSuccess = stats.successRate ?? profileSuccess
  const reliability = clamp(profileSuccess * 0.6 + feedbackSuccess * 0.4 - stats.failurePenalty * 0.5)
  const p50 = stats.p50Ms ?? profile.p50Ms
  const speed = p50 === null || p50 === undefined
    ? (features.maxLatencyMs !== undefined ? 0 : 0.35)
    : features.maxLatencyMs !== undefined
      ? clamp(1 - p50 / (2 * features.maxLatencyMs))
      : 1 / (1 + p50 / 1500)
  const price = profile.priceMultiplier
  const cost = price === null || price === undefined
    ? (features.maxPriceMultiplier !== undefined ? 0 : 0.35)
    : features.maxPriceMultiplier !== undefined
      ? features.maxPriceMultiplier > 0 ? clamp(1 - price / (2 * features.maxPriceMultiplier)) : price === 0 ? 1 : 0
      : 1 / (1 + price)
  const depthFit = clamp((profile.reasoningDepth ?? 0) / requiredReasoning)
  const absoluteDepth = (profile.reasoningDepth ?? 0) / 3
  const longChainFit = features.longChain ? clamp(((profile.reasoningDepth ?? 0) - 1) / 2) : 0
  const quality = clamp(0.3 * depthFit + 0.2 * absoluteDepth + 0.1 * longChainFit + 0.1 * context
    + 0.1 * (profile.multistep ? 1 : 0) + 0.1 * (profile.structured ? 1 : 0) + 0.1 * profileSuccess)
  const feedback = clamp(1 - stats.failurePenalty)
  const weighted = weights.quality * quality + weights.speed * speed + weights.cost * cost
    + weights.reliability * reliability + weights.context * context
  const score = 100 * clamp(weighted) * (1 - 0.35 * stats.failurePenalty)
  const explanations = [
    `quality=${quality.toFixed(3)}x${weights.quality.toFixed(3)}`,
    `speed=${speed.toFixed(3)}x${weights.speed.toFixed(3)}`,
    `cost=${cost.toFixed(3)}x${weights.cost.toFixed(3)}`,
    `reliability=${reliability.toFixed(3)}x${weights.reliability.toFixed(3)}`,
    `context=${context.toFixed(3)}x${weights.context.toFixed(3)}`,
    `feedback=${feedback.toFixed(3)}`,
  ]
  if (features.maxLatencyMs !== undefined) explanations.push(`latency-limit=${features.maxLatencyMs}ms`)
  if (features.maxPriceMultiplier !== undefined) explanations.push(`cost-limit=${features.maxPriceMultiplier}x`)
  if (Object.keys(stats.failures).length) {
    explanations.push(`feedback-failures=${Object.entries(stats.failures).map(([name, count]) => `${name}:${count}`).join(',')}`)
  }
  return {
    score,
    components: { quality, speed, cost, reliability, context, feedback },
    explanations,
  }
}

function catalogAvailable(catalog: ModelCatalog, failures: Set<string>): boolean {
  return (catalog?.groups ?? []).some(group => (group.models?.length ?? 0) > 0 && !failures.has(group.id))
}

function catalogIncomplete(catalog: ModelCatalog): boolean {
  return catalog?.hasMore === true || catalog?.has_more === true || catalog?.complete === false
}

function inAvailableModels(catalog: ModelCatalog, provider: string, model: string): boolean {
  const available = catalog?.availableModels
  if (!available) return true
  return available.includes(model) || available.includes(`${provider}/${model}`)
}

function looksUnknownScene(config: ModelRouterConfig, scene: string): boolean {
  return !Object.prototype.hasOwnProperty.call(config.scenes, scene) || !config.scenes[scene]
}

/**
 * Select one configured profile or return an explicit refusal. Every hard gate (route allow-list, scene, live catalog,
 * pagination completeness, modalities, output shape, limits, context, depth, multistep) is evaluated before scoring.
 */
export function selectModel(config: ModelRouterConfig, task: TaskInput, catalog: ModelCatalog,
  feedback?: RouterFeedback): ModelDecision {
  const stage = task.stage ? config.stages[task.stage] : undefined
  const subtaskType = task.subtaskType ?? stage?.subtaskType
  const subtask = subtaskType ? config.subtasks[subtaskType] : undefined
  const merged = mergeTask(task, mergeOverrides(stage, subtask))
  const features = extractTaskFeatures(merged)
  const scene = inferredScene(merged, features)
  const balance = merged.balance ?? config.balance
  const sceneConfig = config.scenes[scene]
  const unknownScene = looksUnknownScene(config, scene)
  const incompleteCatalog = catalogIncomplete(catalog)
  const failures = failureSet(catalog)
  const hasCatalog = !incompleteCatalog && catalogAvailable(catalog, failures)
  const groups = new Map((catalog?.groups ?? []).map(group => [group.id, group]))
  const bucket = featureBucket(features)

  const reason: string[] = []
  if (!config.enabled) reason.push('disabled')
  if (unknownScene) reason.push(`unknown-scene:${scene}`)
  if (incompleteCatalog) reason.push('catalog-incomplete')
  else if (!hasCatalog) reason.push('catalog-unavailable')
  if (!config.profiles.length) reason.push('no-profiles')

  const candidates: ModelCandidate[] = config.profiles.map(profile => {
    const exclusions: string[] = []
    const route = profile.route ?? config.routeAliases[profile.provider]
    if (!config.enabled) exclusions.push('disabled')
    if (!config.providers.includes(profile.provider)) exclusions.push(`provider-not-configured:${profile.provider}`)
    if (unknownScene) exclusions.push(`unknown-scene:${scene}`)
    if (incompleteCatalog) exclusions.push('catalog-incomplete')
    else if (!hasCatalog) exclusions.push('catalog-unavailable')
    if (failures.has(profile.provider)) exclusions.push(`catalog-failure:${profile.provider}`)
    const executable = route ?? profile.provider
    if (executable !== profile.provider && failures.has(executable)) exclusions.push(`catalog-failure:${executable}`)
    const group = profile.route ? groups.get(profile.route) : groups.get(profile.provider)
    const liveModel = group?.models?.find(model => model.id === profile.model)
    if (!group) exclusions.push(`catalog-group-missing:${profile.provider}`)
    else if (!liveModel) exclusions.push(`not-in-catalog:${profile.model}`)
    if (!inAvailableModels(catalog, profile.provider, profile.model)) {
      exclusions.push(`not-in-available-models:${profile.model}`)
    }
    const routeTransport = executable === 'magpie' ? 'chat' : executable === 'magpie-responses' ? 'responses' : executable === 'magpie-anthropic' ? 'anthropic' : undefined
    const transport = profile.transport ?? routeTransport
    if (profile.transport && routeTransport && profile.transport !== routeTransport) exclusions.push('transport-route-mismatch')
    if (merged.transport !== undefined && transport !== merged.transport) exclusions.push(`transport:${merged.transport}`)
    const stats = feedbackStats(feedback, profile.provider, profile.model, scene, bucket)
    const requiredContext = Math.max(features.contextTokens, sceneConfig?.minimumContext ?? 0)
    const requiredReasoning = Math.max(features.reasoningDepth, sceneConfig?.minimumReasoning ?? 1)
    const requiredStructured = features.structured || !!sceneConfig?.structured
    const requiredMultistep = features.multistep || !!sceneConfig?.multistep
    const profileInputs = profile.modalities?.input ?? []
    const profileOutputs = profile.modalities?.output ?? []
    for (const modality of features.inputModalities) {
      if (!profileInputs.includes(modality)) exclusions.push(`input-modality:${modality}`)
    }
    for (const modality of features.outputModalities) {
      if (!profileOutputs.includes(modality)) exclusions.push(`output-modality:${modality}`)
    }
    if (features.outputShape !== 'text') {
      const supportedShapes = profile.supportedOutputShapes
      if (supportedShapes === undefined ? !profile.structured : !supportedShapes.includes(features.outputShape)) {
        exclusions.push(`output-shape:${features.outputShape}`)
      }
    }
    if (profile.contextWindow === null || profile.contextWindow < requiredContext) {
      exclusions.push(`context:${requiredContext}>${profile.contextWindow}`)
    }
    if (profile.reasoningDepth === null || profile.reasoningDepth < requiredReasoning) exclusions.push(`reasoning-depth:${requiredReasoning}`)
    if (requiredStructured && !profile.structured) exclusions.push('structured')
    if (requiredMultistep && !profile.multistep) exclusions.push('multistep')
    const effectiveP50 = stats.p50Ms ?? profile.p50Ms
    if (features.maxLatencyMs !== undefined) {
      if (effectiveP50 === null || effectiveP50 === undefined) exclusions.push(`latency-unknown:${features.maxLatencyMs}`)
      else if (effectiveP50 > features.maxLatencyMs) exclusions.push(`latency:${effectiveP50}>${features.maxLatencyMs}`)
    }
    if (features.maxPriceMultiplier !== undefined) {
      if (profile.priceMultiplier === null || profile.priceMultiplier === undefined) {
        exclusions.push(`cost-unknown:${features.maxPriceMultiplier}`)
      } else if (profile.priceMultiplier > features.maxPriceMultiplier) {
        exclusions.push(`cost:${profile.priceMultiplier}>${features.maxPriceMultiplier}`)
      }
    }
    const efforts = reasoningIntersection(profile, liveModel)
    const chosen = chooseEffort(profile, efforts, balance, features.reasoningDepth)
    const eligible = exclusions.length === 0 && !!sceneConfig
    const scored = eligible && sceneConfig
      ? scoreProfile(profile, features, sceneConfig, balance, stats)
      : { score: 0, components: { quality: 0, speed: 0, cost: 0, reliability: 0, context: 0, feedback: 0 }, explanations: [] }
    const explanations = [
      ...scored.explanations,
      `reasoning-effort-rank:${chosen.ranked ? 'explicit' : 'unknown'}`,
      ...exclusions.map(item => `excluded:${item}`),
    ]
    return {
      provider: profile.provider,
      model: profile.model,
      profileId: profile.id ?? `${profile.provider}/${profile.model}`,
      ...(route !== undefined ? { route } : {}),
      eligible,
      exclusions,
      score: scored.score,
      components: scored.components,
      reasoningEfforts: efforts,
      ...(chosen.effort !== undefined ? { selectedReasoningEffort: chosen.effort } : {}),
      explanations,
    }
  })

  const ranked = candidates.filter(candidate => candidate.eligible).sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    const reliability = right.components.reliability - left.components.reliability
    if (reliability) return reliability
    const quality = right.components.quality - left.components.quality
    if (quality) return quality
    const cost = right.components.cost - left.components.cost
    if (cost) return cost
    return `${left.provider}/${left.model}`.localeCompare(`${right.provider}/${right.model}`)
  })
  const winner = ranked[0]
  if (!config.enabled) {
    reason.push('no-selection:disabled')
  } else if (unknownScene) {
    reason.push('no-selection:unknown-scene')
  } else if (incompleteCatalog) {
    reason.push('no-selection:catalog-incomplete')
  } else if (!hasCatalog) {
    reason.push('no-selection:catalog-unavailable')
  } else if (!winner) {
    reason.push('no-selection:no-eligible-model')
  } else {
    reason.push(`selected:${winner.provider}/${winner.model}`)
    if (winner.selectedReasoningEffort) reason.push(`reasoning-effort:${winner.selectedReasoningEffort}`)
    if (winner.route) reason.push(`route-alias:${winner.provider}->${winner.route}`)
  }
  const selected: ModelSelection | null = winner
    ? {
      provider: winner.provider,
      model: winner.model,
      ...(winner.selectedReasoningEffort !== undefined ? { reasoningEffort: winner.selectedReasoningEffort } : {}),
      ...(winner.route !== undefined ? { route: winner.route } : {}),
    }
    : null
  return { selected, reason, candidates, features, scene, balance }
}

/** Names of the default and config-added scenes. */
export function sceneNames(config: ModelRouterConfig): string[] {
  return Object.keys(config.scenes)
}

/** A copy of the built-in scenes, safe for callers to mutate. */
export function defaultScenes(): Record<string, SceneConfig> {
  return structuredClone(DEFAULT_SCENES)
}
