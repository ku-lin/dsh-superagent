/**
 * Optional intelligent model router: discovers the live model catalog, scores configured profiles per task/scene, and
 * applies the winning route to a Session's prompt assembly before its request. Disabled means no catalog lookup and no
 * per-request change. A live catalog delisting excludes a model even when it is statically configured.
 *
 * The catalog authority is either the host's configured provider/model catalog (`config`) or a live `/v1/models`
 * endpoint named by {@link CATALOG_URL_ENV} (`live`). A live answer is intersected with the host catalog so only exact
 * registered routes are eligible; a paginated (`has_more`) or failed answer is refused instead of trusted partially.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ModelCatalog as HostModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { ModelRouterConfigSchema, RouterOverrideSchema, TaskInputSchema } from '../model-router.ts'
import type { ModelRouterConfig, RouterOverride, TaskInput } from '../model-router.ts'
import type { ModelCatalog, ModelDecision, RouterFeedbackRecord } from '../core/model-router.ts'
import { extractTaskFeatures, featureBucket, sceneNames, selectModel } from '../core/model-router.ts'
import { KV } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import { resolveRoleModel } from './role-models.ts'
import { MagpieState } from './magpie.ts'
import type { Store } from './store.ts'

/** Environment variable naming a live `/v1/models` endpoint. Empty or absent uses the host's configured catalog. */
export const CATALOG_URL_ENV = 'DSH_MODEL_ROUTER_CATALOG_URL'
export const CATALOG_TIMEOUT_MS = 8_000
export const CATALOG_TTL_MS = 20_000
const FEEDBACK_LIMIT = 500
const DECISION_LIMIT = 100

/** Which authority produced a catalog snapshot. */
export type CatalogAuthority = 'live' | 'config'

/** One model in the panel's catalog view. */
export interface RouterModelView { id: string; provider: string; reasoning?: string[] }

/** The catalog portion of the panel payload. */
export interface RouterCatalogView {
  authority: CatalogAuthority
  at: string
  models: RouterModelView[]
  failures: string[]
  incomplete: boolean
}

/** A catalog snapshot plus which authority produced it. */
export interface RouterCatalogSnapshot {
  catalog: ModelCatalog
  authority: CatalogAuthority
  at: string
  failures: string[]
  models: string[]
}

/** A stored routing decision, bounded and attributed to a Session. */
export interface RouterDecisionRecord {
  sessionId: string
  at: string
  scene: string
  balance: number
  selected: { provider: string; model: string; reasoningEffort?: string; route?: string } | null
  reason: string[]
  candidates: ModelDecision['candidates']
  features: ModelDecision['features']
  authority: RouterCatalogSnapshot['authority']
}

/** A per-Session override plus the task text it applied to, so a resumed Session keeps routing the same way. */
export interface RouterOverrideRecord {
  task: string
  source?: string
  override: RouterOverride
  at: string
  /** Explicit hand-back covers only the selection visible at that moment. */
  releasedSeq?: number | null
}

/** Durable evidence that the router itself chose a Session's current route. */
export interface RouterOwnership {
  provider: string
  model: string
  reasoningEffort?: string
  scene: string
  at: string
}

/** Feedback is the core record; the alias names the KV family's value. */
export type RouterFeedbackEntry = RouterFeedbackRecord

/** What the settings panel needs to render the 路由 page without another catalog round-trip. */
export interface ModelRouterPanel {
  enabled: boolean
  balance: number
  stages: ModelRouterConfig['stages']
  subtasks: ModelRouterConfig['subtasks']
  scenes: string[]
  providers: string[]
  profiles: ModelRouterConfig['profiles']
  authority: RouterCatalogSnapshot['authority']
  catalogAt: string
  catalogFailures: string[]
  catalogIncomplete: boolean
  models: { id: string; provider: string; reasoning?: string[] }[]
  feedback: RouterFeedbackEntry[]
  decisions: RouterDecisionRecord[]
  last?: RouterDecisionRecord
}

/** Alias used by the settings view and the offline API surface. */
export type RouterPanelView = ModelRouterPanel

export interface ModelRouterHost {
  readonly context: Context
  readonly store: Store
  readonly lifetime: AbortSignal
  /** Current validated router block. */
  settings(): ModelRouterConfig
  /** Host's configured catalog, used when no live endpoint is named. */
  catalog(): Promise<HostModelCatalog>
  /** Configured role defaults, so an inherited role route is never mistaken for a manual choice. */
  roleDefaults?(): readonly { provider?: string; model?: string }[]
}

/** Provider's live reasoning metadata, normalized to bare effort ids. */
function hostReasoning(model: { reasoning?: { efforts?: readonly { id: string }[] } }): string[] {
  return (model.reasoning?.efforts ?? []).map(effort => effort.id).filter(id => typeof id === 'string' && id !== '')
}

/** Add configured route-alias groups that clone an already discovered provider group. */
function withAliases(catalog: ModelCatalog, config: ModelRouterConfig): ModelCatalog {
  const groups = new Map(catalog.groups.map(group => [group.id, { id: group.id, models: [...group.models] }]))
  for (const [alias, route] of Object.entries(config.routeAliases)) {
    const source = groups.get(route)
    if (source && !groups.has(alias)) groups.set(alias, { id: alias, models: source.models.map(model => ({ ...model })) })
  }
  return { ...catalog, groups: [...groups.values()] }
}

/** Flatten a provider-grouped host catalog into the router's catalog shape. A failed provider is named so it is skipped. */
export function catalogFromHost(catalog: HostModelCatalog, config?: ModelRouterConfig): ModelCatalog {
  const groups = catalog.groups
    .map(group => ({ id: group.id, models: group.models.map(model => ({ id: model.id,
      ...(hostReasoning(model).length ? { reasoning: hostReasoning(model) } : {}) })) }))
    .filter(group => group.models.length > 0)
  const failures = catalog.failures.map(failure => failure.id)
  const availableModels = groups.flatMap(group => group.models.map(model => model.id))
  const base: ModelCatalog = { groups, ...(failures.length ? { failures } : {}), availableModels }
  return config ? withAliases(base, config) : base
}

/** Rows from a live `/v1/models` answer, accepting either the OpenAI envelope or a bare array. */
export function liveRows(payload: unknown): unknown[] {
  const root = payload as { data?: unknown } | undefined
  return Array.isArray(root?.data) ? root.data : Array.isArray(payload) ? payload : []
}

/** Whether a live answer is paginated and therefore incomplete; such an answer is never trusted partially. */
export function liveIncomplete(payload: unknown): boolean {
  const root = payload as { has_more?: unknown; hasMore?: unknown; complete?: unknown } | undefined
  return root?.has_more === true || root?.hasMore === true || root?.complete === false
}

/**
 * Project a live `/v1/models` answer into the router's catalog by intersecting exact model IDs with the host catalog.
 * A model that is not an exact registered route is never eligible; no vendor or family inference is made. An
 * incomplete (`has_more`) answer is marked unusable rather than trusted partially.
 */
export function catalogFromLive(payload: unknown, host: HostModelCatalog, config: ModelRouterConfig): ModelCatalog {
  const root = payload as { data?: unknown; has_more?: unknown; hasMore?: unknown } | undefined
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(payload) ? payload : []
  const incomplete = liveIncomplete(payload)
  const hostGroups = host.groups
  const byModel = new Map<string, Set<string>>()
  for (const group of hostGroups) {
    for (const model of group.models) {
      const set = byModel.get(model.id) ?? new Set<string>()
      set.add(group.id)
      byModel.set(model.id, set)
    }
  }
  const groups = new Map<string, { id: string; models: { id: string; reasoning?: string[] }[] }>()
  const listed = new Set<string>()
  for (const row of rows) {
    const item = row as { id?: unknown; reasoning_levels?: unknown; supported_reasoning_levels?: unknown }
    if (typeof item?.id !== 'string' || item.id === '') continue
    const routes = byModel.get(item.id)
    if (!routes || routes.size === 0) continue
    const levels = Array.isArray(item.reasoning_levels) ? item.reasoning_levels
      : Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : []
    const reasoning = levels.filter((level): level is string => typeof level === 'string')
    // The route is a real registered provider; a configured alias sharing that route also receives the model.
    const providers = new Set<string>(routes)
    for (const provider of config.providers) if (config.routeAliases[provider] && routes.has(config.routeAliases[provider]!)) providers.add(provider)
    for (const provider of providers) {
      if (!config.providers.includes(provider) && !routes.has(provider)) continue
      const group = groups.get(provider) ?? { id: provider, models: [] }
      group.models.push({ id: item.id, ...(reasoning.length ? { reasoning } : {}) })
      groups.set(provider, group)
    }
    listed.add(item.id)
  }
  const values = [...groups.values()]
  return { groups: values, availableModels: [...listed], failures: host.failures.map(failure => failure.id), ...(incomplete ? { has_more: true } : {}) }
}

/** Extract the most recent human text from a Session's durable events, used to infer scene and task features. */
export function taskTextOf(agent: Agent): string {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index] as { type?: string; data?: { content?: { type?: string; text?: string }[] } }
    if (event?.type !== 'user/message') continue
    const text = (event.data?.content ?? []).filter(block => block?.type === 'text' || block?.text !== undefined)
      .map(block => block.text ?? '').join('\n').trim()
    if (text) return text
  }
  return ''
}

/** The routing hooks this service installs on one Session. */
interface Attachment {
  agent: Agent
  dispose(): void
}

// DSH's public selectModel also changes the deployment default. Keep the version-specific
// session-only bridge here; fail closed if a future controller no longer provides it.
interface LocalSelections {
  serializeImageAdmission<T>(agent: Agent, operation: () => Promise<T>): Promise<T>
  selectForNextRequest(agent: Agent, selection: ModelSelection): void
}

/** Concise failure text for the feedback log: status/code first, then a bounded message. */
function failureText(failure: unknown): string {
  const value = failure as { status?: unknown; code?: unknown; message?: unknown; type?: unknown } | null
  const status = typeof value?.status === 'number' ? String(value.status) : ''
  const code = typeof value?.code === 'string' ? value.code : typeof value?.type === 'string' ? value.type : ''
  const message = typeof value?.message === 'string' ? value.message.slice(0, 160) : ''
  return [status, code, message].filter(Boolean).join(' ') || 'request-failed'
}

/**
 * Owns catalog discovery, scoring previews, durable feedback and per-Session route application.
 *
 * One selection is made per prompt assembly, before `next()` so downstream prompt/context assembly sees the same route.
 * A live read is refreshed per assembly with a short TTL; a failed or incomplete read refuses the request rather than
 * sending it to a stale route. Explicit manual choices are preserved; an inherited role default is routable.
 */
export class ModelRouter {
  private snapshotValue: RouterCatalogSnapshot | undefined
  private loadedAt = 0
  private warm: Promise<RouterCatalogSnapshot> | undefined
  private readonly attachments = new Map<string, Attachment>()
  private readonly last = new Map<string, RouterDecisionRecord>()

  readonly magpie: MagpieState
  private generation = 0
  constructor(private readonly host: ModelRouterHost) {
    this.magpie = new MagpieState(host.context, host.lifetime, () => {
      this.generation++
      this.snapshotValue = undefined
      this.warm = undefined
    })
  }

  /** The last catalog snapshot, or undefined before the first successful load. */
  snapshot(): RouterCatalogSnapshot | undefined { return this.snapshotValue }

  /** Whether configured routing is on. Disabled means no catalog lookup and no per-request change. */
  enabled(): boolean { return this.host.settings().enabled }

  /** Load the catalog now. A live endpoint failure is reported, never replaced by a stale list. */
  async refresh(): Promise<RouterCatalogSnapshot> {
    const generation = this.generation
    const config = this.host.settings()
    const url = config.catalogUrl.trim()
    if (url === '') {
      const catalog = catalogFromHost(await this.bounded(this.host.catalog()), config)
      return this.commit(generation, { catalog, authority: 'config', at: new Date().toISOString(),
        failures: (catalog.failures as string[] | undefined) ?? [], models: catalog.availableModels ?? [] })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS)
    try {
      const host = await this.bounded(this.host.catalog())
      const response = await fetch(url, { signal: AbortSignal.any([controller.signal, this.host.lifetime]), headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`catalog answered ${response.status}`)
      const catalog = catalogFromLive(await response.json(), host, config)
      if (catalog.has_more === true || catalog.hasMore === true) {
        throw new Error('catalog is incomplete (has_more); configure pagination or a complete endpoint')
      }
      if (!catalog.groups.length) throw new Error('catalog listed no registered models')
      return this.commit(generation, { catalog, authority: 'live', at: new Date().toISOString(), failures: [],
        models: catalog.availableModels ?? [] })
    } catch (error) {
      // Delisting is authoritative: a failed live read leaves no usable catalog, so enabled routing refuses rather than
      // silently falling back to a static list that may no longer exist.
      if (generation === this.generation) {
        this.snapshotValue = undefined
        this.loadedAt = 0
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /** Bound a host call so a stuck catalog read cannot hold a prompt assembly indefinitely. */
  private async bounded<T>(value: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([value, new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('catalog read timed out')), CATALOG_TIMEOUT_MS)
      })])
    } finally { if (timer) clearTimeout(timer) }
  }

  private commit(generation: number, snapshot: RouterCatalogSnapshot): RouterCatalogSnapshot {
    if (generation !== this.generation) throw new Error('catalog configuration changed; refresh required')
    this.snapshotValue = snapshot
    this.loadedAt = Date.now()
    return snapshot
  }

  /** Refresh only when the cached snapshot is older than the TTL; concurrent assemblies share one read. */
  async ensureCatalog(): Promise<RouterCatalogSnapshot> {
    if (this.snapshotValue && Date.now() - this.loadedAt < CATALOG_TTL_MS) return this.snapshotValue
    if (this.warm) return this.warm
    const pending = this.warm = this.refresh()
    try { return await pending } finally { if (this.warm === pending) this.warm = undefined }
  }

  /** The durable per-Session override, when one was set by the routing tool or panel. */
  overrideOf(sessionId: string): RouterOverrideRecord | undefined {
    return this.host.store.get(KV.modelRouter.override(sessionId))
  }

  /** Persist a per-Session task/override so a resumed conversation keeps routing the same way. */
  setOverride(sessionId: string, task: string, value: RouterOverride, source?: string): RouterOverrideRecord {
    const parsed = RouterOverrideSchema.parse(value)
    const record: RouterOverrideRecord = { task, ...(source ? { source } : {}), override: parsed, at: new Date().toISOString() }
    this.host.store.set(KV.modelRouter.override(sessionId), record)
    return record
  }

  /** Remove a per-Session override. */
  clearOverride(sessionId: string): void {
    this.host.store.delete(KV.modelRouter.override(sessionId))
  }

  /**
   * Rebind an existing plugin-owned conversation to a new scene/stage/subtask. The change takes effect at the next
   * prompt assembly; a previously manual route is released so the router governs it again.
   */
  rebind(agent: Agent, task: string, value: RouterOverride, nextRequest = false): RouterOverrideRecord {
    if (!this.attachments.has(agent.id)) throw new Error('The conversation is not owned by this model router')
    if (agent.status === 'running' && !nextRequest) throw new Error('Wait until the conversation is idle before changing its routing phase')
    if (this.attachments.get(agent.id)?.agent !== agent) throw new Error('Conversation was reloaded')
    const releasedSeq = agent.session.snapshotEvents().findLast(event => event.type === 'model/selection')?.seq ?? null
    const record = { task: task || taskTextOf(agent), source: 'model_route', override: RouterOverrideSchema.parse(value),
      at: new Date().toISOString(), releasedSeq }
    this.host.store.set(KV.modelRouter.override(agent.id), record)
    this.host.store.delete(KV.modelRouter.manual(agent.id))
    return record
  }

  /** Same validation and per-agent admission queue as the web picker, without saving a global default. */
  async select(agent: Agent, model: RoleModel, check: () => void): Promise<ModelSelection> {
    const ctx = this.host.context
    const local = (ctx.sessionController as unknown as { agents?: LocalSelections }).agents
    if (typeof local?.serializeImageAdmission !== 'function' || typeof local.selectForNextRequest !== 'function')
      throw new Error('DSH session-local model selection unavailable; global default unchanged')
    if (!ctx.llm.listProviders().some(p => p.id === model.provider)) throw new Error('Unknown provider; read models')
    return local.serializeImageAdmission(agent, async () => {
      check()
      const models = await this.bounded(ctx.llm.listModels(model.provider))
      if (!models.some(item => item.id === model.model)) throw new Error(`Unknown model; read models/${model.provider}`)
      // resolveCallConfig validates effort against this exact model and applies its native default.
      const selected = await this.bounded(resolveRoleModel(ctx, model))
      check()
      local.selectForNextRequest(agent, selected)
      this.markManual(agent.id)
      try { await ctx.sessionPersistence.flush() } catch {
        throw new Error('Model changed in memory; session persistence unconfirmed')
      }
      return selected
    })
  }

  /** Append bounded, deduplicated feedback attributed to an exact route, scene and feature bucket. */
  recordFeedback(record: RouterFeedbackRecord): void {
    const records = this.host.store.get(KV.modelRouter.feedback) ?? []
    const identity = (value: RouterFeedbackRecord) => [value.provider, value.model, value.scene ?? '', value.bucket ?? '',
      value.event ? '' : value.at ?? '', value.event ?? '', value.failure ?? '', value.success === undefined ? '' : String(value.success)].join('|')
    const id = identity(record)
    if (records.some(existing => identity(existing) === id)) return
    const next = [...records, { ...record, at: record.at ?? new Date().toISOString() }].slice(-FEEDBACK_LIMIT)
    this.host.store.set(KV.modelRouter.feedback, next)
  }

  /** Recent feedback, newest last, used by previews and selection. */
  feedback(): { records: RouterFeedbackRecord[] } {
    return { records: this.host.store.get(KV.modelRouter.feedback) ?? [] }
  }

  /** Score one task without applying it; the panel calls this synchronously on every slider input. */
  preview(input: { task?: string; scene?: string; balance?: number; override?: RouterOverride } = {}): { decision: ModelDecision; authority: RouterCatalogSnapshot['authority'] } {
    const config = this.host.settings()
    const snapshot = this.snapshotValue ?? { catalog: { groups: [] }, authority: 'config' as const, at: '', failures: [], models: [] }
    const override = input.override ?? (input.scene ? { scene: input.scene } : {})
    const task: TaskInput = TaskInputSchema.parse({ description: input.task ?? '', ...override,
      ...(input.balance === undefined ? {} : { balance: input.balance }) })
    const effective: ModelRouterConfig = input.balance === undefined ? config : { ...config, balance: input.balance }
    return { decision: selectModel(effective, task, snapshot.catalog, this.feedback()), authority: snapshot.authority }
  }

  /** The settings page payload: catalog state, exact model IDs, profiles, and recent decisions. */
  panel(): ModelRouterPanel {
    const config = this.host.settings()
    const snapshot = this.snapshotValue
    const decisions = this.host.store.get(KV.modelRouter.decisions) ?? []
    const models = (snapshot?.catalog.groups ?? []).flatMap(group => group.models.map(model => ({ id: model.id,
      provider: group.id, ...(model.reasoning?.length ? { reasoning: model.reasoning } : {}) })))
    return { enabled: config.enabled, balance: config.balance, stages: config.stages, subtasks: config.subtasks,
      scenes: sceneNames(config), providers: [...config.providers], profiles: config.profiles,
      authority: snapshot?.authority ?? 'config', catalogAt: snapshot?.at ?? '',
      catalogFailures: snapshot?.failures ?? [], catalogIncomplete: snapshot?.catalog.has_more === true || snapshot?.catalog.hasMore === true,
      models, feedback: this.feedback().records, decisions,
      ...(decisions.at(-1) ? { last: decisions.at(-1)! } : {}) }
  }

  /** A durable Session was explicitly routed by a person, so the router must never take it over. */
  private manual(sessionId: string): boolean { return this.host.store.get(KV.modelRouter.manual(sessionId)) === true }

  private markManual(sessionId: string): void { this.host.store.set(KV.modelRouter.manual(sessionId), true) }

  private owned(sessionId: string): RouterOwnership | undefined { return this.host.store.get(KV.modelRouter.owned(sessionId)) }

  private markOwned(sessionId: string, selection: { provider: string; model: string; reasoningEffort?: string }, scene: string): void {
    this.host.store.set(KV.modelRouter.owned(sessionId), { provider: selection.provider, model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }), scene,
      at: new Date().toISOString() } satisfies RouterOwnership)
  }

  /** Whether a selection matches the route the router itself applied. */
  private sameRoute(selection: { provider?: string; model?: string; reasoningEffort?: string } | undefined,
    owned: RouterOwnership | undefined): boolean {
    return !!selection && !!owned && selection.provider === owned.provider && selection.model === owned.model
      && (selection.reasoningEffort ?? '') === (owned.reasoningEffort ?? '')
  }

  /** A configured role default is inherited configuration, not a person's manual choice. */
  private roleDefault(selection: { provider?: string; model?: string } | undefined): boolean {
    if (!selection?.provider || !selection.model) return false
    return (this.host.roleDefaults?.() ?? []).some(role => role.provider === selection.provider && role.model === selection.model)
  }

  /**
   * Whether this Session is governed by the router. An explicit manual choice (a selection that is neither the router's
   * own nor an inherited role default) is preserved. A request header or durable selection the router applied, or one
   * matching a configured role default, stays routable so resume/phase changes keep working.
   */
  routes(agent: Agent): boolean {
    if (!this.host.settings().enabled) return false
    const id = agent.id
    if (this.manual(id)) return false
    try {
      const last = agent.session.snapshotEvents().findLast(event => event.type === 'model/selection')
      const released = this.overrideOf(id)?.releasedSeq
      if (released !== undefined) return released === (last?.seq ?? null)
      if (last) return this.sameRoute(last.data, this.owned(id)) || this.roleDefault(last.data)
    } catch { return false }
    return true
  }

  /** Backwards-compatible name used by `Sessions` when deciding whether a fresh Session needs a role default. */
  shouldRoute(agent: Agent): boolean { return this.routes(agent) }

  private refuse(sessionId: string, decision: ModelDecision, authority: RouterCatalogSnapshot['authority']): RouterDecisionRecord {
    const record = this.remember(sessionId, decision, authority)
    this.last.set(sessionId, record)
    return record
  }

  /**
   * Install routing on one owned Session. Hooks are installed even while disabled so enabling later takes effect; the
   * assembly gate decides per request. The selection is computed before `next()` and written to both the assembly's
   * variables and the request config, so prompt and request agree.
   */
  attach(agent: Agent, options: { manual?: boolean } = {}): Attachment | undefined {
    // A caller-named explicit route is a person's choice; record it durably so no later assembly takes it over.
    if (options.manual === true) this.markManual(agent.id)
    const existing = this.attachments.get(agent.id)
    if (existing?.agent === agent) return existing
    existing?.dispose()
    let assembled: ModelSelection | undefined
    let startedAt: number | undefined
    let requestRecord: RouterDecisionRecord | undefined
    let attempt: ReturnType<MagpieState['begin']>
    const disposeAssembly = agent.ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const config = this.host.settings()
      if (!config.enabled || !this.routes(agent)) { assembled = undefined; return next() }
      const override = this.overrideOf(agent.id)
      const task = override?.task || taskTextOf(agent)
      const input = TaskInputSchema.parse({ description: task, ...(override?.override ?? {}) })
      let snapshot: RouterCatalogSnapshot
      try {
        snapshot = await this.ensureCatalog()
      } catch (error) {
        if (!this.routes(agent)) { assembled = undefined; return next() }
        // Enabled and no authoritative catalog: refuse transparently instead of continuing a stale resolved route.
        const decision = selectModel(config, input, { groups: [], failures: ['catalog-unavailable'] }, this.feedback())
        this.refuse(agent.id, decision, 'config')
        throw new Error(`model-router catalog unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
      // A user or Router can pin a model while the automatic catalog read is pending.
      if (!this.routes(agent)) { assembled = undefined; return next() }
      const decision = selectModel(config, input, snapshot.catalog, this.feedback())
      const record = this.remember(agent.id, decision, snapshot.authority)
      this.last.set(agent.id, record)
      if (!decision.selected) {
        // Enabled, but no configured profile is eligible: refusing is safer than selecting a wrong model.
        throw new Error(`model-router found no eligible model: ${decision.reason.join(', ')}`)
      }
      const selection: ModelSelection = { provider: decision.selected.route ?? decision.selected.provider, model: decision.selected.model,
        ...(decision.selected.reasoningEffort === undefined ? {} : { reasoningEffort: decision.selected.reasoningEffort as ModelSelection["reasoningEffort"] }) }
      assembled = selection
      this.markOwned(agent.id, selection, decision.scene)
      // Downstream assembly sees the chosen route; the returned variables keep it authoritative after the waterfall.
      assembly.variables = { ...assembly.variables, provider: assembled.provider, model: assembled.model }
      const result = await next()
      return { ...result, variables: { ...result.variables, provider: assembled.provider, model: assembled.model } }
    }, { prepend: true })
    let requestSignal: AbortSignal | undefined
    const disposeRequest = agent.ctx.on('agent/request', async (payload, next) => {
      const resolved = await next()
      requestSignal = payload.signal
      if (!assembled || !this.enabled() || !this.routes(agent)) {
        attempt = this.magpie.begin(resolved.provider)
        assembled = undefined; requestRecord = undefined; startedAt = undefined; return resolved
      }
      attempt = this.magpie.begin(assembled.provider)
      requestRecord = this.last.get(agent.id)
      startedAt = Date.now()
      const { reasoningEffort: _inherited, ...rest } = resolved
      return { ...rest, provider: assembled.provider, model: assembled.model,
        ...(assembled.reasoningEffort === undefined ? {} : { reasoningEffort: assembled.reasoningEffort }) }
    }, { prepend: true })
    const disposeStream = agent.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject.id !== agent.id || frame.type !== 'end') return
      // DSH commits failed attempts before emitting request-error. A cancelled partial message also commits.
      if (frame.outcome.kind !== 'committed' || requestSignal?.aborted) { attempt = undefined; startedAt = undefined; return }
      if (frame.outcome.eventType === 'assistant/attempt') return
      this.magpie.finish(attempt)
      attempt = undefined
      if (startedAt === undefined) return
      const record = requestRecord
      if (!record?.selected) { startedAt = undefined; return }
      const p50Ms = startedAt === undefined ? undefined : Math.max(0, Date.now() - startedAt)
      startedAt = undefined
      this.recordFeedback({ provider: record.selected.provider, model: record.selected.model, scene: record.scene,
        bucket: featureBucket(record.features), success: true, ...(p50Ms === undefined ? {} : { p50Ms }),
        at: new Date().toISOString(), event: `stream:${agent.id}:${frame.outcome.seq}` })
    })
    const disposeError = agent.ctx.on('agent/request-error', async (payload, next) => {
      // A user cancel is not a model failure.
      if (payload.signal?.aborted) return next()
      const magpie = attempt?.provider === payload.provider
      if (magpie) { this.magpie.finish(attempt, payload.failure); attempt = undefined }
      if (startedAt === undefined) return next()
      const record = requestRecord
      const route = record?.selected?.route ?? record?.selected?.provider
      if (!record?.selected || (payload.provider !== route && payload.provider !== record.selected.provider)) return next()
      this.recordFeedback({ provider: record.selected.provider, model: record.selected.model, scene: record.scene,
        bucket: featureBucket(record.features), success: false,
        failure: magpie ? failureText({ status: payload.failure.status }) : failureText(payload.failure),
        at: new Date().toISOString(), event: `error:${agent.id}:${payload.turn}:${payload.step}` })
      return next()
    }, { prepend: true })
    const attachment: Attachment = {
      agent,
      dispose: () => {
        if (this.attachments.get(agent.id) !== attachment) return
        this.host.lifetime.removeEventListener('abort', attachment.dispose)
        disposeAssembly()
        disposeRequest()
        disposeStream()
        disposeError()
        this.attachments.delete(agent.id)
      },
    }
    this.attachments.set(agent.id, attachment)
    this.host.lifetime.addEventListener('abort', attachment.dispose, { once: true })
    return attachment
  }

  detach(agent: Agent): void {
    const current = this.attachments.get(agent.id)
    if (current?.agent === agent) current.dispose()
  }

  /** The last decision recorded for a Session. */
  decisionFor(sessionId: string): RouterDecisionRecord | undefined { return this.last.get(sessionId) }

  private remember(sessionId: string, decision: ModelDecision, authority: RouterCatalogSnapshot['authority']): RouterDecisionRecord {
    const record: RouterDecisionRecord = { sessionId, at: new Date().toISOString(), scene: decision.scene,
      balance: decision.balance,
      selected: decision.selected === null ? null : { provider: decision.selected.provider, model: decision.selected.model,
        ...(decision.selected.reasoningEffort === undefined ? {} : { reasoningEffort: decision.selected.reasoningEffort }),
        ...(decision.selected.route === undefined ? {} : { route: decision.selected.route }) },
      reason: decision.reason, candidates: decision.candidates, features: decision.features, authority }
    const records = [...(this.host.store.get(KV.modelRouter.decisions) ?? []), record].slice(-DECISION_LIMIT)
    this.host.store.set(KV.modelRouter.decisions, records)
    return record
  }

  /** Warm the catalog once when routing is enabled. Attachments themselves are installed per decorated Session. */
  install(): void {
    this.magpie.install()
    if (!this.enabled()) return
    void this.ensureCatalog().catch(error => this.host.context.logger.warn('model router catalog refresh failed: %s', String(error)))
  }

  /** Release every installed attachment, for shutdown or a live reload. */
  dispose(): void {
    this.magpie.dispose()
    for (const attachment of [...this.attachments.values()]) attachment.dispose()
    this.attachments.clear()
  }
}

/** Parse the stored router block, defaulting the whole block so an older settings snapshot still opens. */
export function routerConfigOf(value: unknown): ModelRouterConfig {
  return ModelRouterConfigSchema.parse(value ?? {})
}

/** Feature extraction for the panel's sample definitions. */
export function featuresOf(task: string, override: RouterOverride = {}) {
  return extractTaskFeatures(TaskInputSchema.parse({ description: task, ...override }))
}
