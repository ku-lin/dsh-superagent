/**
 * Browser-safe schema for the pure model router: providers, profiles, scenes, task overrides, and config defaults.
 *
 * The router may only call the configured magpie routes. A different provider name is accepted only when the config
 * documents an explicit `routeAliases` entry that maps it back to one of those routes. New fields default to the
 * historical behavior so older config objects keep parsing.
 */
import { z } from 'zod'

/** Routes the plugin may call directly. Any other provider must be documented as a route alias. */
export const DEFAULT_PROVIDERS = ['magpie', 'magpie-responses', 'magpie-anthropic'] as const

/** The magpie route a provider name ultimately calls. */
export const ProviderSchema = z.enum(DEFAULT_PROVIDERS)
export type Provider = z.infer<typeof ProviderSchema>

export const ModalitySchema = z.enum(['text', 'image', 'video', 'audio', 'pdf'])
export type Modality = z.infer<typeof ModalitySchema>

/** The shape a task wants back; this is separate from the output modality (all of these travel as text). */
export const OutputShapeSchema = z.enum(['text', 'json', 'yaml', 'xml', 'csv', 'table', 'code', 'report', 'markdown'])
export type OutputShape = z.infer<typeof OutputShapeSchema>

export const ReasoningDepthSchema = z.union([z.literal(1), z.literal(2), z.literal(3)])
export type ReasoningDepth = z.infer<typeof ReasoningDepthSchema>

const ModalitiesSchema = z.object({
  input: z.array(ModalitySchema).nullable().default(null),
  output: z.array(ModalitySchema).nullable().default(null),
}).strict()

/** One concrete provider/model pair, with the capabilities the router is allowed to assume. */
export const ModelProfileSchema = z.object({
  id: z.string().min(1).optional(),
  provider: z.string().min(1),
  model: z.string().min(1),
  route: ProviderSchema.optional(),
  transport: z.enum(['chat', 'responses', 'anthropic']).nullable().default(null),
  rawPricing: z.record(z.string(), z.string()).optional(),
  modalities: ModalitiesSchema,
  contextWindow: z.number().int().nonnegative().nullable(),
  reasoningDepth: ReasoningDepthSchema.nullable(),
  multistep: z.boolean().nullable().default(null),
  structured: z.boolean().nullable().default(null),
  reasoningEfforts: z.array(z.string().min(1)).default([]),
  /**
   * Explicit weakest-to-strongest ranking of the reasoning efforts. When omitted, list order is not read as strength;
   * the router keeps the first advertised effort instead of guessing that the last one is strongest.
   */
  reasoningEffortRanking: z.array(z.string().min(1)).optional(),
  /**
   * Structured output shapes this model can reliably produce. When omitted, the legacy `structured` flag decides
   * whether non-text output shapes are accepted.
   */
  supportedOutputShapes: z.array(OutputShapeSchema).optional(),
  p50Ms: z.number().nonnegative().nullable().default(null),
  priceMultiplier: z.number().nonnegative().nullable().default(null),
  successRate: z.number().min(0).max(1).nullable().default(null),
  evidence: z.string().optional(),
  source: z.string().optional(),
}).strict()

const SceneWeightsSchema = z.object({
  quality: z.number().nonnegative().default(0),
  speed: z.number().nonnegative().default(0),
  cost: z.number().nonnegative().default(0),
  reliability: z.number().nonnegative().default(0),
  context: z.number().nonnegative().default(0),
}).strict()

export const SceneConfigSchema = z.object({
  weights: SceneWeightsSchema.optional(),
  minimumReasoning: ReasoningDepthSchema.default(1),
  minimumContext: z.number().int().nonnegative().default(0),
  structured: z.boolean().default(false),
  multistep: z.boolean().default(false),
}).strict().transform(scene => ({
  ...scene,
  weights: scene.weights ?? { quality: 0, speed: 0, cost: 0, reliability: 0, context: 0 },
}))

export type ModelProfile = z.infer<typeof ModelProfileSchema>
export type SceneConfig = z.infer<typeof SceneConfigSchema>

export const DEFAULT_SCENES: Record<string, SceneConfig> = {
  general: {
    weights: { quality: 0.5, speed: 0.18, cost: 0.15, reliability: 0.12, context: 0.05 },
    minimumReasoning: 1, minimumContext: 0, structured: false, multistep: false,
  },
  ctf: {
    weights: { quality: 0.3, speed: 0.32, cost: 0.05, reliability: 0.2, context: 0.13 },
    minimumReasoning: 2, minimumContext: 32_768, structured: false, multistep: true,
  },
  forensics: {
    weights: { quality: 0.33, speed: 0.07, cost: 0.08, reliability: 0.32, context: 0.2 },
    minimumReasoning: 2, minimumContext: 65_536, structured: true, multistep: true,
  },
  multimodal: {
    weights: { quality: 0.4, speed: 0.15, cost: 0.1, reliability: 0.15, context: 0.2 },
    minimumReasoning: 1, minimumContext: 0, structured: false, multistep: false,
  },
}

/** Per-stage, per-subtask, or per-task overrides. Every field is optional and merges in that order, task last. */
export const RouterOverrideSchema = z.object({
  transport: z.enum(['chat', 'responses', 'anthropic']).optional(),
  scene: z.string().min(1).optional(),
  stage: z.string().min(1).optional(),
  subtaskType: z.string().min(1).optional(),
  balance: z.number().min(0).max(100).optional(),
  inputModalities: z.array(ModalitySchema).optional(),
  outputModalities: z.array(ModalitySchema).optional(),
  /** The requested output shape, not its modality; JSON/report/code still travel as text. */
  outputShape: OutputShapeSchema.optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  reasoningDepth: ReasoningDepthSchema.optional(),
  multistep: z.boolean().optional(),
  structured: z.boolean().optional(),
  longChain: z.boolean().optional(),
  /** Hard latency limit in milliseconds. An unknown p50 is rejected while a limit is set. */
  maxLatencyMs: z.number().positive().optional(),
  /** Hard price-multiplier limit. An unknown price is rejected while a limit is set. */
  maxPriceMultiplier: z.number().nonnegative().optional(),
}).strict()

export type RouterOverride = z.infer<typeof RouterOverrideSchema>

export const TaskInputSchema = z.object({
  description: z.string(),
  source: z.string().optional(),
  ...RouterOverrideSchema.shape,
}).strict()

export type TaskInput = z.infer<typeof TaskInputSchema>

function mergeScenes(input: Record<string, SceneConfig> | undefined): Record<string, SceneConfig> {
  const scenes: Record<string, SceneConfig> = {}
  for (const [name, scene] of Object.entries(DEFAULT_SCENES)) scenes[name] = structuredClone(scene)
  for (const [name, scene] of Object.entries(input ?? {})) scenes[name] = scene
  return scenes
}

export const ModelRouterConfigSchema = z.object({
  enabled: z.boolean().default(false),
  balance: z.number().min(0).max(100).default(50),
  /**
   * Read-only live `/v1/models` endpoint used for authoritative availability. Empty means the plugin reads the host's
   * configured catalog instead and the panel labels that snapshot `config` authority, because a static list cannot see a
   * model being delisted upstream.
   */
  catalogUrl: z.string().trim().default(''),
  providers: z.array(z.string().min(1)).default(() => [...DEFAULT_PROVIDERS]),
  /** Documented aliases: provider name -> magpie route. Required for any non-default provider name. */
  routeAliases: z.record(z.string(), ProviderSchema).default({}),
  profiles: z.array(ModelProfileSchema).default([]),
  scenes: z.record(z.string(), SceneConfigSchema).optional(),
  stages: z.record(z.string(), RouterOverrideSchema).default({}),
  subtasks: z.record(z.string(), RouterOverrideSchema).default({}),
}).strict().superRefine((config, ctx) => {
  const allowed = new Set<string>([...DEFAULT_PROVIDERS, ...Object.keys(config.routeAliases)])
  for (const [index, provider] of config.providers.entries()) {
    if (!allowed.has(provider) && !config.profiles.some(profile => profile.provider === provider && profile.route)) {
      ctx.addIssue({
        code: 'custom', path: ['providers', index],
        message: `provider-not-allowed:${provider}; add routeAliases.${provider} = one of ${DEFAULT_PROVIDERS.join(', ')}`,
      })
    }
  }
  for (const alias of Object.keys(config.routeAliases)) {
    if ((DEFAULT_PROVIDERS as readonly string[]).includes(alias)) {
      ctx.addIssue({ code: 'custom', path: ['routeAliases', alias], message: `route-alias-shadows-default:${alias}` })
    }
  }
  const seen = new Map<string, number>()
  for (const [index, profile] of config.profiles.entries()) {
    if (!allowed.has(profile.provider) && !profile.route) {
      ctx.addIssue({
        code: 'custom', path: ['profiles', index, 'provider'],
        message: `provider-not-allowed:${profile.provider}; add it to providers and routeAliases`,
      })
    }
    const key = `${profile.provider}/${profile.model}`
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['profiles', index], message: `duplicate-profile:${key}` })
    } else {
      seen.set(key, index)
    }
  }
}).transform(config => ({ ...config, scenes: mergeScenes(config.scenes) }))

export type ModelRouterConfig = z.infer<typeof ModelRouterConfigSchema>
export type ModelRouterConfigInput = z.input<typeof ModelRouterConfigSchema>
