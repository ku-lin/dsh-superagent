/**
 * Whether a workspace's module allows work to start, decided once for both doors.
 *
 * A module is the isolation boundary a workspace belongs to (dsh-module-layer). Work must not start in a workspace whose
 * module is not loaded — but the judgement of "loaded" is not one field: a `scope` module is loaded only when it says
 * `running`, a `process` module is never `running` and is loaded when its port answers (`listening`), and an answer we
 * cannot read is `unknown`, which — deliberately — lets the work through. One broken plugin must not stop the workbench.
 *
 * This module is pure: it takes a reading and returns a judgement. The wiring (the Executor's launch, the direct-worker
 * create) will call it once the host has a channel to the module layer; until then it is the contract those call sites
 * and their tests are written against.
 * @module dsh-superagent/src/app/module-gate
 */

export type ModuleIsolation = 'scope' | 'process' | 'invalid'

/** What the module layer says about one module. Every field is what that layer reports, never a derived guess. */
export interface ModuleReading {
  readonly id: string
  readonly name?: string
  readonly isolation?: ModuleIsolation
  readonly state?: string
  readonly listening?: boolean
  /** When the reading was taken, ISO 8601; absent if the layer did not say. */
  readonly updatedAt?: string
}

/** The judgement: `loaded` is what a gate decides on; `state` is the word a person reads in the refusal. */
export interface ModuleJudgement {
  readonly loaded: boolean
  readonly state: 'running' | 'loading' | 'degraded' | 'failed' | 'not-loaded' | 'unknown'
}

/**
 * The one judgement.
 *
 * - `scope` + `running` → loaded. Any other state is not loaded and keeps its own word (`loading`, `degraded`, …).
 * - `process` → loaded exactly when `listening === true`; `state` is never `running` for these and is not consulted.
 * - an unreadable or unrecognised answer → `unknown` and **loaded** (fail-open).
 */
export function judgeModule(reading: ModuleReading | undefined): ModuleJudgement {
  if (reading === undefined) return { loaded: true, state: 'unknown' }
  if (reading.isolation === 'process') {
    return reading.listening === true ? { loaded: true, state: 'running' } : { loaded: false, state: 'not-loaded' }
  }
  if (reading.isolation !== 'scope') return { loaded: true, state: 'unknown' }
  switch (reading.state) {
    case 'running': return { loaded: true, state: 'running' }
    case 'loading': return { loaded: false, state: 'loading' }
    case 'degraded': return { loaded: false, state: 'degraded' }
    case 'failed': return { loaded: false, state: 'failed' }
    case 'not-loaded': return { loaded: false, state: 'not-loaded' }
    default: return { loaded: true, state: 'unknown' }
  }
}

/** The refusal a caller acts on; `reason` is the sentence written into the row or the failure record. */
export interface ModuleRefusal {
  readonly refused: true
  readonly moduleId: string
  readonly state: ModuleJudgement['state']
  readonly reason: string
}

export type ModuleGateResult = { readonly refused: false } | ModuleRefusal

/** The sentence every caller uses, so a person reads one wording: 「模块 X 未加载（state）」. */
export function moduleRefusal(reading: ModuleReading | undefined, judgement: ModuleJudgement = judgeModule(reading)): string {
  const name = reading?.name ?? reading?.id ?? 'unknown'
  return `模块 ${name} 未加载（${judgement.state}）`
}

/** Decides whether a launch may proceed, and gives the refusal when it may not. */
export function gateModule(reading: ModuleReading | undefined): ModuleGateResult {
  const judgement = judgeModule(reading)
  if (judgement.loaded) return { refused: false }
  return { refused: true, moduleId: reading?.id ?? 'unknown', state: judgement.state,
    reason: moduleRefusal(reading, judgement) }
}

/**
 * What a refusal must do, stated as a contract the call sites share once they are wired.
 *
 * - **A worker row**: `RouterTasks.touchSession(sessionId, 'blocked')`, and the row keeps the refusal in
 *   `blocked_reason` once the migration lands. No session is created and no message is delivered.
 * - **A ticket**: the launch is abandoned through the Engine's own failure path (never a thrown turn), with the same
 *   `reason`; the ticket reads as blocked and explains why. The Engine's retry path is what resumes it once the module
 *   reports loaded again — no person clicks anything.
 * - **Unknown** never reaches this contract: `judgeModule` lets it through.
 *
 * `moduleGateRefusal` exists so tests and call sites agree on the shape rather than on a sentence typed twice.
 */
export interface ModuleGateRefusalContract {
  readonly touchSession: 'blocked'
  readonly blockedReason: string
  readonly resume: 'automatic'
}
export function moduleGateRefusal(result: ModuleRefusal): ModuleGateRefusalContract {
  return { touchSession: 'blocked', blockedReason: result.reason, resume: 'automatic' }
}
/** The DSH service module-layer registers (ctx.get('moduleLayer')), exactly as its line published it. */
export interface ModuleLayerService {
  states(): Promise<Record<string, { isolation?: string; state?: string; listening?: boolean; updatedAt?: string }>>
  stateOfWorkspace(workspaceId: string): Promise<{ workspaceId: string; moduleIds: readonly string[]; loaded: boolean; reason?: string }>
  /**
   * Mount every not-loaded scope module of the workspace. Optional: an older module-layer does not provide it, and the
   * gate then keeps its plain refusal. Process modules are never mounted here; `failed` modules are not retried.
   */
  ensureWorkspaceLoaded?(workspaceId: string, options?: { timeoutMs?: number }): Promise<{
    ok: boolean
    workspaceId: string
    moduleIds: readonly string[]
    mounted: readonly string[]
    elapsedMs: number
    error?: string
  }>
}

/**
 * The gate over the service: absent service or absent workspace id → pass (fail-open); a rejected read → pass (fail-open);
 * a loaded answer → pass; a not-loaded answer → the refusal, whose sentence names the module(s) and state.
 */
export async function gateWorkspace(service: ModuleLayerService | undefined, workspaceId: string | undefined): Promise<ModuleGateResult> {
  if (service === undefined || workspaceId === undefined || workspaceId === '') return { refused: false }
  let answer: Awaited<ReturnType<ModuleLayerService['stateOfWorkspace']>>
  try { answer = await service.stateOfWorkspace(workspaceId) } catch { return { refused: false } }
  if (answer.loaded) return { refused: false }
  const allIds = answer.moduleIds.length > 0 ? [...answer.moduleIds] : ['unknown']
  // The module layer's reason names the exact owners that are not ready. A workspace may be shared by a resident
  // (plain) module and a project scope module (ctf); judging only the first owner would hide the latter's refusal.
  const missingIds = answer.reason?.startsWith('module-not-loaded:')
    ? answer.reason.slice('module-not-loaded:'.length).split(',').filter(Boolean)
    : allIds
  const ids = missingIds.length > 0 ? missingIds : allIds
  let states: Awaited<ReturnType<ModuleLayerService['states']>> = {}
  try { states = await service.states() } catch { /* the reason still explains; the state word falls back to unknown */ }
  const readings = ids.map(id => {
    const state = states[id]
    return { id, ...(state?.isolation === 'scope' || state?.isolation === 'process' ? { isolation: state.isolation } : {}),
      ...state?.state === undefined ? {} : { state: state.state },
      ...state?.listening === undefined ? {} : { listening: state.listening } } satisfies ModuleReading
  })
  const judged = readings.map(reading => judgeModule(reading))
  const state = (['failed', 'loading', 'degraded', 'not-loaded'] as const).find(word => judged.some(item => item.state === word)) ?? 'unknown'
  const reading: ModuleReading = { id: ids[0] ?? 'unknown', name: ids.join(', '), ...readings[0] }
  const reason = answer.reason !== undefined && !answer.reason.startsWith('module-not-loaded')
    ? `模块 ${ids.join(', ')} 未就绪（${answer.reason}）`
    : `模块 ${ids.join(', ')} 未加载（${state}）`
  return { refused: true, moduleId: ids.join(','), state, reason }
}

/**
 * The gate with one automatic recovery: a recoverable `not-loaded` workspace asks module-layer to mount its missing
 * scope modules, then the gate is re-evaluated once. `failed` is final; process modules are not mounted in-process, so
 * their refusal keeps the mount error in the sentence. An absent service or an older module-layer without
 * `ensureWorkspaceLoaded` keeps the plain refusal (fail-closed, unchanged).
 */
export async function gateWithAutoMount(
  service: ModuleLayerService | undefined,
  workspaceId: string | undefined,
  options: { timeoutMs?: number; log?: (message: string) => void } = {},
): Promise<ModuleGateResult> {
  const first = await gateWorkspace(service, workspaceId)
  if (!first.refused) return first
  if (first.state !== 'not-loaded' && first.state !== 'loading' && first.state !== 'degraded') return first
  if (service === undefined || workspaceId === undefined || workspaceId === '') return first
  const ensure = service.ensureWorkspaceLoaded
  if (typeof ensure !== 'function') return first
  let result: Awaited<ReturnType<NonNullable<ModuleLayerService['ensureWorkspaceLoaded']>>>
  try {
    result = await ensure.call(service, workspaceId, { timeoutMs: options.timeoutMs ?? 10_000 })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ...first, reason: `${first.reason}；自动挂载失败：${detail}` }
  }
  if (result?.ok !== true) {
    return { ...first, reason: `${first.reason}；自动挂载失败：${result?.error ?? 'unknown'}` }
  }
  for (const id of result.mounted ?? []) {
    options.log?.(`module gate: auto-mounted ${id} for ${workspaceId} in ${result.elapsedMs}ms`)
  }
  return gateWorkspace(service, workspaceId)
}