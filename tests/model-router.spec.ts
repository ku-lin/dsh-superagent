import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ModelRouterConfigSchema } from '../src/model-router.ts'
import type { ModelProfile } from '../src/model-router.ts'
import { extractTaskFeatures, featureBucket, selectModel } from '../src/core/model-router.ts'
import type { ModelCatalog } from '../src/core/model-router.ts'

function profile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    provider: 'magpie', model: 'model-a', transport: null,
    modalities: { input: ['text'], output: ['text'] },
    contextWindow: 32_768, reasoningDepth: 1, multistep: false, structured: false,
    reasoningEfforts: [], p50Ms: null, priceMultiplier: null, successRate: null,
    ...overrides,
  }
}

const fast = profile({
  id: 'fast', model: 'fast-1', contextWindow: 32_768, reasoningDepth: 1,
  reasoningEfforts: ['low'], p50Ms: 250, priceMultiplier: 0.1, successRate: 0.92,
})
const strong = profile({
  id: 'strong', model: 'deep-1', contextWindow: 200_000, reasoningDepth: 3,
  multistep: true, structured: true, reasoningEfforts: ['low', 'medium', 'high'],
  reasoningEffortRanking: ['low', 'medium', 'high'], p50Ms: 8000, priceMultiplier: 8, successRate: 0.95,
})
const vision = profile({
  id: 'vision', model: 'vision-1',
  modalities: { input: ['text', 'image'], output: ['text'] },
  contextWindow: 128_000, reasoningDepth: 2, multistep: true, structured: false,
  reasoningEfforts: ['off', 'high'], p50Ms: 1200, priceMultiplier: 1, successRate: 0.9,
})
const ctfFast = profile({
  id: 'ctf-fast', provider: 'magpie-responses', model: 'ctf-1',
  contextWindow: 128_000, reasoningDepth: 3, multistep: true, structured: true,
  reasoningEfforts: ['low', 'high'], p50Ms: 700, priceMultiplier: 0.6, successRate: 0.9,
})
const forensic = profile({
  id: 'forensic', provider: 'magpie-anthropic', model: 'forensic-1',
  contextWindow: 256_000, reasoningDepth: 3, multistep: true, structured: true,
  reasoningEfforts: ['medium', 'high'], reasoningEffortRanking: ['medium', 'high'],
  p50Ms: 3000, priceMultiplier: 2, successRate: 0.99,
})
const mid = profile({
  id: 'mid', model: 'mid-1', contextWindow: 64_000, reasoningDepth: 2,
  multistep: true, structured: true, reasoningEfforts: ['low', 'high'],
  p50Ms: 2500, priceMultiplier: 1.5, successRate: 0.95,
})

const budget = profile({
  id: 'budget', model: 'budget-1', contextWindow: 32_768, reasoningDepth: 2,
  p50Ms: 2000, priceMultiplier: 1, successRate: 0.9,
})
const premium = profile({
  id: 'premium', model: 'premium-1', contextWindow: 200_000, reasoningDepth: 3,
  multistep: true, structured: true, p50Ms: 6000, priceMultiplier: 6, successRate: 0.97,
})
const ctfEngine = profile({
  id: 'ctf-engine', model: 'ctf-engine-1', contextWindow: 256_000, reasoningDepth: 3,
  multistep: true, structured: true, reasoningEfforts: ['low', 'high'],
  reasoningEffortRanking: ['low', 'high'], p50Ms: 600, priceMultiplier: 0.5, successRate: 0.99,
})
const visionEngine = profile({
  id: 'vision-engine', model: 'vision-engine-1',
  modalities: { input: ['text', 'image'], output: ['text'] },
  contextWindow: 256_000, reasoningDepth: 3, multistep: true, structured: true,
  p50Ms: 6000, priceMultiplier: 3, successRate: 0.99,
})

function catalog(models: Array<[string, string, string[]?]>, extra: Partial<ModelCatalog> = {}): ModelCatalog {
  const groups = new Map<string, { id: string; models: Array<{ id: string; reasoning?: string[] }> }>()
  for (const [provider, model, reasoning] of models) {
    let group = groups.get(provider)
    if (!group) {
      group = { id: provider, models: [] }
      groups.set(provider, group)
    }
    group.models.push(reasoning ? { id: model, reasoning } : { id: model })
  }
  return { groups: [...groups.values()], ...extra }
}

function config(overrides: Record<string, unknown> = {}) {
  return ModelRouterConfigSchema.parse({ enabled: true, profiles: [fast, strong], ...overrides })
}

const allCatalog = catalog([
  ['magpie', 'fast-1', ['low']],
  ['magpie', 'deep-1', ['low', 'medium', 'high']],
  ['magpie', 'vision-1', ['off', 'high']],
  ['magpie', 'mid-1', ['low', 'high']],
  ['magpie-responses', 'ctf-1', ['low', 'high']],
  ['magpie-anthropic', 'forensic-1', ['medium', 'high']],
])

describe('source documentation', () => {
  it('starts both modules with a header and documents every exported function', () => {
    let helpers = 0
    for (const path of ['src/model-router.ts', 'src/core/model-router.ts']) {
      const text = readFileSync(join(process.cwd(), path), 'utf8')
      expect(text.trimStart().startsWith('/**'), `${path} has a module header`).toBe(true)
      const exported = [...text.matchAll(/^export (?:async )?function (\w+)/gm)]
      helpers += exported.length
      for (const match of exported) {
        const before = text.slice(0, match.index).trimEnd()
        expect(before.endsWith('*/'), `${path}: ${match[1]!} has JSDoc`).toBe(true)
      }
    }
    expect(helpers).toBeGreaterThan(0)
  })
})

describe('ModelRouterConfigSchema', () => {
  it('rejects duplicate provider/model profiles so the choice is unambiguous', () => {
    expect(() => ModelRouterConfigSchema.parse({ profiles: [profile(), profile()] })).toThrow(/duplicate-profile:magpie\/model-a/)
    expect(() => ModelRouterConfigSchema.parse({ profiles: [profile({ id: 'a' }), profile({ id: 'b' })] })).toThrow(/duplicate-profile/)
    expect(() => ModelRouterConfigSchema.parse({ profiles: [profile(), profile({ model: 'model-b' })] })).not.toThrow()
  })

  it('allows only magpie routes unless a route alias is documented explicitly', () => {
    expect(() => ModelRouterConfigSchema.parse({ providers: ['magpie', 'partner'] })).toThrow(/provider-not-allowed:partner/)
    expect(() => ModelRouterConfigSchema.parse({ profiles: [profile({ provider: 'partner' })] })).toThrow(/provider-not-allowed:partner/)
    const aliased = ModelRouterConfigSchema.parse({ providers: ['magpie', 'partner'], routeAliases: { partner: 'magpie' } })
    expect(aliased.routeAliases).toEqual({ partner: 'magpie' })
    expect(() => ModelRouterConfigSchema.parse({ routeAliases: { partner: 'elsewhere' } })).toThrow()
    expect(() => ModelRouterConfigSchema.parse({ routeAliases: { magpie: 'magpie' } })).toThrow(/route-alias-shadows-default:magpie/)
  })
})

describe('extractTaskFeatures', () => {
  it('extracts image input from clues and keeps explicit requirements higher', () => {
    const inferred = extractTaskFeatures({ description: 'Read this screenshot and describe the image', source: 'chat' })
    expect(inferred.inputModalities).toEqual(['text', 'image'])
    expect(inferred.outputModalities).toEqual(['text'])
    const explicit = extractTaskFeatures({
      description: 'Read this screenshot', inputModalities: ['video'], outputModalities: ['audio'], contextTokens: 1,
    })
    expect(explicit.inputModalities).toEqual(['video'])
    expect(explicit.outputModalities).toEqual(['audio'])
    expect(explicit.contextTokens).toBeGreaterThan(1)
    const generation = extractTaskFeatures({ description: 'Generate an image of a cat' })
    expect(generation.inputModalities).toEqual(['text'])
    expect(generation.outputModalities).toEqual(['image'])
  })

  it('extracts Chinese media, recognition, planning, reasoning, forensics, and context clues', () => {
    const screenshot = extractTaskFeatures({ description: '请识别这张截图里的文字' })
    expect(screenshot.inputModalities).toEqual(['text', 'image'])
    expect(screenshot.outputModalities).toEqual(['text'])
    expect(extractTaskFeatures({ description: '总结这段音频' }).inputModalities).toEqual(['text', 'audio'])
    expect(extractTaskFeatures({ description: '分析这个视频里的画面' }).inputModalities).toEqual(['text', 'video'])
    const disk = extractTaskFeatures({ description: '分析磁盘镜像并完成取证', source: 'forensics' })
    expect(disk.inputModalities).toEqual(['text'])
    expect(disk.taskShape).toBe('long-chain')
    expect(disk.contextTokens).toBeGreaterThanOrEqual(65_536)
    expect(extractTaskFeatures({ description: 'Examine the disk-image evidence' }).inputModalities).toEqual(['text'])
    expect(extractTaskFeatures({ description: '简单判断这个变量名' }).taskShape).toBe('single-step')
    expect(extractTaskFeatures({ description: '请做多步规划' }).taskShape).toBe('planning')
    expect(extractTaskFeatures({ description: '长链推理分析这个漏洞' }).taskShape).toBe('long-chain')
    expect(extractTaskFeatures({ description: '阅读整个代码库的上下文' }).contextTokens).toBeGreaterThanOrEqual(32_768)
  })

  it('keeps output shape separate from output modality', () => {
    const json = extractTaskFeatures({ description: 'Return the audit as JSON' })
    expect(json.outputShape).toBe('json')
    expect(json.structured).toBe(true)
    expect(json.outputModalities).toEqual(['text'])
    const report = extractTaskFeatures({ description: '整理结论并输出报告', outputShape: 'report' })
    expect(report.outputShape).toBe('report')
    expect(report.structured).toBe(true)
    expect(report.outputModalities).toEqual(['text'])
    expect(extractTaskFeatures({ description: '生成一张图片' }).outputModalities).toEqual(['image'])
  })

  it('distinguishes one-step, planning and long-chain work', () => {
    expect(extractTaskFeatures({ description: 'Rename this variable' }).taskShape).toBe('single-step')
    expect(extractTaskFeatures({ description: 'Plan the release workflow' }).taskShape).toBe('planning')
    const chain = extractTaskFeatures({ description: 'Plan a long-chain multi-step migration across the codebase', source: 'github' })
    expect(chain.taskShape).toBe('long-chain')
    expect(chain.reasoningDepth).toBe(3)
    expect(chain.contextTokens).toBeGreaterThanOrEqual(32_768)
  })

  it('keeps explicit media, shape and limits while still inferring context', () => {
    const explicit = extractTaskFeatures({
      description: '识别截图并生成视频', inputModalities: ['audio'], outputModalities: ['video'], outputShape: 'json',
      maxLatencyMs: 1000, maxPriceMultiplier: 2,
    })
    expect(explicit.inputModalities).toEqual(['audio'])
    expect(explicit.outputModalities).toEqual(['video'])
    expect(explicit.outputShape).toBe('json')
    expect(explicit.maxLatencyMs).toBe(1000)
    expect(explicit.maxPriceMultiplier).toBe(2)
  })

  it('treats source media after a from/based-on marker as input and generated media as output', () => {
    const english = extractTaskFeatures({ description: 'Generate a video from this image' })
    expect(english.inputModalities).toEqual(['text', 'image'])
    expect(english.outputModalities).toEqual(['video'])
    const reverse = extractTaskFeatures({ description: 'Create an image from this video' })
    expect(reverse.inputModalities).toEqual(['text', 'video'])
    expect(reverse.outputModalities).toEqual(['image'])
    const chinese = extractTaskFeatures({ description: '根据这张图片生成一段视频' })
    expect(chinese.inputModalities).toEqual(['text', 'image'])
    expect(chinese.outputModalities).toEqual(['video'])
    const chineseSourceLast = extractTaskFeatures({ description: '生成一段视频，基于这张图片' })
    expect(chineseSourceLast.inputModalities).toEqual(['text', 'image'])
    expect(chineseSourceLast.outputModalities).toEqual(['video'])
  })

  it('does not treat catalog or dialog as a long-context log clue', () => {
    expect(extractTaskFeatures({ description: 'List the catalog entries' }).contextTokens).toBeLessThan(16_384)
    expect(extractTaskFeatures({ description: 'Show this dialog box' }).contextTokens).toBeLessThan(16_384)
  })
})

describe('selectModel', () => {
  it('selects an image-capable model for multimodal tasks and never silently falls back', () => {
    const task = { description: 'Read this screenshot and describe the image', source: 'chat' }
    const decision = selectModel(config({ profiles: [fast, strong, vision] }), task, allCatalog)
    expect(decision.scene).toBe('multimodal')
    expect(decision.selected).toEqual({ provider: 'magpie', model: 'vision-1', reasoningEffort: 'off' })
    expect(decision.candidates.find(item => item.model === 'fast-1')?.exclusions).toContain('input-modality:image')

    const noVision = selectModel(config({ profiles: [fast, strong] }), task, allCatalog)
    expect(noVision.selected).toBeNull()
    expect(noVision.reason).toContain('no-selection:no-eligible-model')
  })

  it('chooses a cheap fast model for a trivial text task', () => {
    const decision = selectModel(config({ profiles: [fast, mid, strong] }), { description: 'Rename this variable', source: 'chat' }, allCatalog)
    expect(decision.selected?.model).toBe('fast-1')
    expect(decision.selected?.reasoningEffort).toBe('low')
  })

  it('chooses a strong model for a long-chain codebase task', () => {
    const decision = selectModel(config({ profiles: [fast, mid, strong] }),
      { description: 'Plan a long-chain multi-step migration across the repository', source: 'github' }, allCatalog)
    expect(decision.features.taskShape).toBe('long-chain')
    expect(decision.selected?.model).toBe('deep-1')
  })

  it('chooses a fast multistep model in the ctf scene', () => {
    const decision = selectModel(config({ profiles: [fast, mid, strong, ctfFast] }),
      { description: 'Solve this CTF challenge', source: 'ctf' }, allCatalog)
    expect(decision.scene).toBe('ctf')
    expect(decision.selected?.model).toBe('ctf-1')
    expect(decision.candidates.find(item => item.model === 'fast-1')?.exclusions).toContain('reasoning-depth:3')
  })

  it('chooses a stable structured long-context model in the forensics scene', () => {
    const decision = selectModel(config({ profiles: [ctfFast, forensic, strong] }),
      { description: 'Build a forensic incident timeline from disk image evidence', source: 'forensics' }, allCatalog)
    expect(decision.scene).toBe('forensics')
    expect(decision.selected?.model).toBe('forensic-1')
    expect(decision.selected?.reasoningEffort).toBe('high')
  })

  it('skips a profile whose model was removed from the live catalog', () => {
    const gone = profile({ id: 'gone', model: 'gone-1', reasoningDepth: 2 })
    const decision = selectModel(config({ profiles: [gone] }), { description: 'Do work' },
      catalog([['magpie', 'other-1']]))
    expect(decision.selected).toBeNull()
    expect(decision.reason).toContain('no-selection:no-eligible-model')
    expect(decision.candidates[0]?.exclusions).toContain('not-in-catalog:gone-1')
  })

  it('returns no selection when disabled', () => {
    const decision = selectModel(config({ enabled: false }), { description: 'Rename this variable' }, allCatalog)
    expect(decision.selected).toBeNull()
    expect(decision.reason).toContain('disabled')
    expect(decision.candidates.every(item => !item.eligible)).toBe(true)
    expect(decision.candidates[0]?.exclusions).toContain('disabled')
  })

  it('lets feedback failures lower the affected model score and change the winner', () => {
    const a = profile({ id: 'a', model: 'fb-a', contextWindow: 128_000, reasoningDepth: 2, multistep: true,
      structured: true, p50Ms: 1000, priceMultiplier: 1, successRate: 0.95 })
    const b = profile({ id: 'b', model: 'fb-b', contextWindow: 128_000, reasoningDepth: 2, multistep: true,
      structured: true, p50Ms: 1200, priceMultiplier: 1, successRate: 0.9 })
    const task = { description: 'Summarize this note', source: 'chat' }
    const live = catalog([['magpie', 'fb-a'], ['magpie', 'fb-b']])
    const plain = selectModel(config({ profiles: [a, b] }), task, live)
    expect(plain.selected?.model).toBe('fb-a')
    const features = extractTaskFeatures(task)
    const bucket = featureBucket(features)
    const feedback = { records: [
      { provider: 'magpie', model: 'fb-a', scene: 'general', bucket, failure: '429' },
      { provider: 'magpie', model: 'fb-a', scene: 'general', bucket, failure: '503' },
      { provider: 'magpie', model: 'fb-a', scene: 'general', bucket, failure: 'empty-body' },
    ] }
    const affected = selectModel(config({ profiles: [a, b] }), task, live, feedback)
    expect(affected.selected?.model).toBe('fb-b')
    expect(affected.candidates.find(item => item.model === 'fb-a')?.components.feedback).toBeLessThan(1)
  })

  it('accepts scenes added through configuration and rejects unknown scenes', () => {
    const extended = config({
      profiles: [fast, strong],
      scenes: { 'vision-heavy': { weights: { quality: 0.7, speed: 0.1, cost: 0.05, reliability: 0.1, context: 0.05 } } },
    })
    expect(selectModel(extended, { description: 'Do work', scene: 'vision-heavy' }, allCatalog).scene).toBe('vision-heavy')
    const unknown = selectModel(extended, { description: 'Do work', scene: 'mystery' }, allCatalog)
    expect(unknown.selected).toBeNull()
    expect(unknown.reason).toContain('unknown-scene:mystery')
    expect(unknown.candidates.every(item => item.exclusions.includes('unknown-scene:mystery'))).toBe(true)
  })

  it('applies stage then subtask then task overrides, with the task last', () => {
    const staged = config({
      profiles: [fast, ctfFast, forensic],
      stages: { triage: { scene: 'ctf', balance: 0 } },
      subtasks: { deep: { scene: 'forensics', balance: 100 } },
    })
    const stage = selectModel(staged, { description: 'Do work', stage: 'triage' }, allCatalog)
    expect([stage.scene, stage.balance]).toEqual(['ctf', 0])
    const subtask = selectModel(staged, { description: 'Do work', stage: 'triage', subtaskType: 'deep' }, allCatalog)
    expect([subtask.scene, subtask.balance]).toEqual(['forensics', 100])
    const task = selectModel(staged, {
      description: 'Do work', stage: 'triage', subtaskType: 'deep', scene: 'general', balance: 50,
    }, allCatalog)
    expect([task.scene, task.balance]).toEqual(['general', 50])
  })

  it('uses only the exact live catalog/profile reasoning effort intersection', () => {
    const task = { description: 'Plan a long-chain multi-step migration', source: 'github' }
    const decision = selectModel(config({ profiles: [strong] }), task,
      catalog([['magpie', 'deep-1', ['low', 'high']]]))
    expect(decision.selected).toEqual({ provider: 'magpie', model: 'deep-1', reasoningEffort: 'high' })
    expect(decision.candidates[0]?.reasoningEfforts).toEqual(['low', 'high'])
  })

  it('does not treat the order of advertised efforts as strength without an explicit ranking', () => {
    const unranked = profile({ id: 'unranked', model: 'unranked-1', contextWindow: 128_000, reasoningDepth: 3,
      multistep: true, structured: true, reasoningEfforts: ['high', 'low'], p50Ms: 1000, priceMultiplier: 1, successRate: 0.9 })
    const task = { description: 'Plan a long-chain multi-step migration', source: 'github' }
    const decision = selectModel(config({ profiles: [unranked], balance: 100 }), task,
      catalog([['magpie', 'unranked-1', ['high', 'low']]]))
    expect(decision.selected?.reasoningEffort).toBe('high')
    expect(decision.candidates[0]?.explanations).toContain('reasoning-effort-rank:unknown')
  })

  it('uses an explicit weakest-to-strongest ranking when the profile supplies one', () => {
    const ranked = profile({ id: 'ranked', model: 'ranked-1', contextWindow: 128_000, reasoningDepth: 3,
      multistep: true, structured: true, reasoningEfforts: ['high', 'low'], reasoningEffortRanking: ['low', 'high'],
      p50Ms: 1000, priceMultiplier: 1, successRate: 0.9 })
    const task = { description: 'Plan a long-chain multi-step migration', source: 'github' }
    const decision = selectModel(config({ profiles: [ranked] }), task,
      catalog([['magpie', 'ranked-1', ['high', 'low']]]))
    expect(decision.selected?.reasoningEffort).toBe('high')
    expect(decision.candidates[0]?.explanations).toContain('reasoning-effort-rank:explicit')
  })

  it('fails closed when a paginated live /models snapshot is incomplete', () => {
    const task = { description: 'Rename this variable' }
    const live = catalog([['magpie', 'fast-1'], ['magpie', 'deep-1']])
    for (const extra of [{ hasMore: true }, { has_more: true }, { complete: false }] as Partial<ModelCatalog>[]) {
      const decision = selectModel(config(), task, { ...live, ...extra })
      expect(decision.selected).toBeNull()
      expect(decision.reason).toContain('catalog-incomplete')
      expect(decision.reason).toContain('no-selection:catalog-incomplete')
      expect(decision.candidates.every(item => item.exclusions.includes('catalog-incomplete'))).toBe(true)
    }
    expect(selectModel(config(), task, { ...live, hasMore: false }).selected?.model).toBe('fast-1')
  })

  it('exposes the documented route for an alias provider', () => {
    const aliased = config({
      providers: ['partner'],
      routeAliases: { partner: 'magpie' },
      profiles: [profile({ id: 'partner-fast', provider: 'partner', model: 'fast-1', reasoningDepth: 1 })],
    })
    const decision = selectModel(aliased, { description: 'Rename this variable' }, catalog([['partner', 'fast-1']]))
    expect(decision.selected).toEqual({ provider: 'partner', model: 'fast-1', route: 'magpie' })
    expect(decision.reason).toContain('route-alias:partner->magpie')
  })

  it('enforces hard latency and cost limits and rejects unknown values', () => {
    const fastKnown = profile({ id: 'fast-known', model: 'fast-known-1', p50Ms: 200, priceMultiplier: 0.5 })
    const slowKnown = profile({ id: 'slow-known', model: 'slow-known-1', p50Ms: 5000, priceMultiplier: 0.5 })
    const expensive = profile({ id: 'expensive', model: 'expensive-1', p50Ms: 200, priceMultiplier: 5 })
    const unknown = profile({ id: 'unknown', model: 'unknown-1', p50Ms: null, priceMultiplier: null })
    const live = catalog([['magpie', 'fast-known-1'], ['magpie', 'slow-known-1'], ['magpie', 'expensive-1'], ['magpie', 'unknown-1']])
    const decision = selectModel(config({ profiles: [fastKnown, slowKnown, expensive, unknown] }),
      { description: 'Rename this variable', maxLatencyMs: 1000, maxPriceMultiplier: 1 }, live)
    const candidate = (model: string) => decision.candidates.find(item => item.model === model)!
    expect(candidate('slow-known-1').exclusions).toContain('latency:5000>1000')
    expect(candidate('expensive-1').exclusions).toContain('cost:5>1')
    expect(candidate('unknown-1').exclusions).toContain('latency-unknown:1000')
    expect(candidate('unknown-1').exclusions).toContain('cost-unknown:1')
    expect(candidate('fast-known-1').eligible).toBe(true)
    expect(decision.selected?.model).toBe('fast-known-1')
  })

  it('uses the hard limits in speed and cost scoring', () => {
    const limited = profile({ id: 'limited', model: 'limited-1', p50Ms: 1000, priceMultiplier: 1 })
    const live = catalog([['magpie', 'limited-1']])
    const plain = selectModel(config({ profiles: [limited] }), { description: 'Rename this variable' }, live)
    const capped = selectModel(config({ profiles: [limited] }),
      { description: 'Rename this variable', maxLatencyMs: 2000, maxPriceMultiplier: 2 }, live)
    expect(capped.features.maxLatencyMs).toBe(2000)
    expect(capped.candidates[0]?.components.speed).toBeCloseTo(0.75)
    expect(capped.candidates[0]?.components.cost).toBeCloseTo(0.75)
    expect(plain.candidates[0]?.components.speed).toBeCloseTo(0.6)
    expect(plain.candidates[0]?.components.cost).toBeCloseTo(0.5)
  })

  it('keeps output shape as a hard capability separate from output modality', () => {
    const legacy = profile({ id: 'legacy-shape', model: 'legacy-shape-1', reasoningDepth: 2, structured: true })
    const textOnly = profile({ id: 'text-shape', model: 'text-shape-1', reasoningDepth: 2, structured: true, supportedOutputShapes: ['text'] })
    const jsonCapable = profile({ id: 'json-shape', model: 'json-shape-1', reasoningDepth: 2, structured: true, supportedOutputShapes: ['text', 'json'] })
    const live = catalog([['magpie', 'legacy-shape-1'], ['magpie', 'text-shape-1'], ['magpie', 'json-shape-1']])
    const decision = selectModel(config({ profiles: [legacy, textOnly, jsonCapable] }),
      { description: 'Return the audit as JSON', outputShape: 'json' }, live)
    expect(decision.features.outputShape).toBe('json')
    expect(decision.features.outputModalities).toEqual(['text'])
    expect(decision.candidates.find(item => item.model === 'text-shape-1')?.exclusions).toContain('output-shape:json')
    expect(decision.candidates.find(item => item.model === 'legacy-shape-1')?.eligible).toBe(true)
    expect(decision.selected?.model).toBe('json-shape-1')
  })

  it('returns no stale selection for empty or failing catalogs', () => {
    const empty = selectModel(config(), { description: 'Do work' }, catalog([]))
    expect(empty.selected).toBeNull()
    expect(empty.reason).toContain('catalog-unavailable')
    expect(empty.candidates.every(item => item.exclusions.includes('catalog-unavailable'))).toBe(true)
    const failing = selectModel(config(), { description: 'Do work' },
      catalog([['magpie', 'fast-1'], ['magpie', 'deep-1']], { failures: { magpie: '503' } }))
    expect(failing.selected).toBeNull()
    expect(failing.reason).toContain('catalog-unavailable')
    expect(failing.candidates.every(item => item.exclusions.some(reason => reason.startsWith('catalog-failure:')))).toBe(true)
  })

  it('treats an explicit empty supportedOutputShapes list as rejecting every non-text shape', () => {
    const none = profile({ id: 'none-shape', model: 'none-shape-1', reasoningDepth: 2, structured: true, supportedOutputShapes: [] })
    const legacy = profile({ id: 'legacy-shape', model: 'legacy-shape-1', reasoningDepth: 2, structured: true })
    const live = catalog([['magpie', 'none-shape-1'], ['magpie', 'legacy-shape-1']])
    const decision = selectModel(config({ profiles: [none, legacy] }),
      { description: 'Return the audit as JSON', outputShape: 'json' }, live)
    expect(decision.candidates.find(item => item.model === 'none-shape-1')?.exclusions).toContain('output-shape:json')
    expect(decision.selected?.model).toBe('legacy-shape-1')
  })

  it('breaks a score tie toward the cheaper model instead of the more expensive one', () => {
    const cheap = profile({ id: 'cheap', model: 'cheap-1', reasoningDepth: 2, priceMultiplier: 1 })
    const pricey = profile({ id: 'pricey', model: 'pricey-1', reasoningDepth: 2, priceMultiplier: 9 })
    const live = catalog([['magpie', 'cheap-1'], ['magpie', 'pricey-1']])
    const qualityOnly = config({
      profiles: [cheap, pricey],
      scenes: { 'quality-only': { weights: { quality: 1, speed: 0, cost: 0, reliability: 0, context: 0 } } },
    })
    const decision = selectModel(qualityOnly, { description: 'Do work', scene: 'quality-only' }, live)
    const score = (model: string) => decision.candidates.find(item => item.model === model)?.score ?? Number.NaN
    expect(score('cheap-1')).toBeCloseTo(score('pricey-1'))
    expect(decision.selected?.model).toBe('cheap-1')
  })

  it('keeps feedback from a large-context task away from a small latency-limited task', () => {
    const quick = profile({ id: 'fb-quick', model: 'fb-quick-1', p50Ms: 100, priceMultiplier: 1 })
    const live = catalog([['magpie', 'fb-quick-1']])
    const largeFeatures = extractTaskFeatures({ description: 'Rename this variable', contextTokens: 200_000 })
    const smallFeatures = extractTaskFeatures({ description: 'Rename this variable', maxLatencyMs: 1000 })
    expect(featureBucket(largeFeatures)).not.toBe(featureBucket(smallFeatures))
    const feedback = { records: [{ provider: 'magpie', model: 'fb-quick-1', scene: 'general',
      bucket: featureBucket(largeFeatures), p50Ms: 20_000 }] }
    const decision = selectModel(config({ profiles: [quick] }),
      { description: 'Rename this variable', maxLatencyMs: 1000 }, live, feedback)
    expect(decision.selected?.model).toBe('fb-quick-1')
    expect(decision.candidates[0]?.components.speed).toBeCloseTo(0.95)
  })

  it('resolves a stage-provided subtask selector and still lets the task override it', () => {
    const staged = config({
      profiles: [fast],
      stages: { s: { subtaskType: 'deep' } },
      subtasks: { deep: { maxPriceMultiplier: 0 }, shallow: { maxPriceMultiplier: 5 } },
    })
    const fromStage = selectModel(staged, { description: 'Do work', stage: 's' }, allCatalog)
    expect(fromStage.features.maxPriceMultiplier).toBe(0)
    const fromTask = selectModel(staged, { description: 'Do work', stage: 's', subtaskType: 'shallow' }, allCatalog)
    expect(fromTask.features.maxPriceMultiplier).toBe(5)
  })
})

describe('acceptance bar', () => {
  const genericLive = catalog([['magpie', 'budget-1'], ['magpie', 'premium-1']])
  const genericWinners = [10, 50, 90].map(balance => selectModel(
    config({ profiles: [budget, premium], balance }), { description: 'Summarize this note' }, genericLive).selected?.model)

  it('moves from economy to quality across the 10/50/90 slider', () => {
    expect(genericWinners).toEqual(['budget-1', 'premium-1', 'premium-1'])
    expect(genericWinners[0]).not.toBe(genericWinners[2])
  })

  const crossLive = catalog([['magpie', 'ctf-engine-1'], ['magpie', 'vision-engine-1']])

  it('picks different ctf and multimodal winners at the same slider position', () => {
    for (const balance of [10, 50, 90]) {
      const ctf = selectModel(config({ profiles: [ctfEngine, visionEngine], balance }),
        { description: 'Solve this CTF challenge', source: 'ctf' }, crossLive)
      const multimodal = selectModel(config({ profiles: [ctfEngine, visionEngine], balance }),
        { description: '请识别这张截图里的文字' }, crossLive)
      expect(ctf.scene).toBe('ctf')
      expect(multimodal.scene).toBe('multimodal')
      expect(ctf.selected?.model).toBe('ctf-engine-1')
      expect(multimodal.selected?.model).toBe('vision-engine-1')
      expect(ctf.selected?.model).not.toBe(multimodal.selected?.model)
    }
  })
})
