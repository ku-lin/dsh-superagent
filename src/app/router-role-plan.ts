/** Validated, optimistic Store-backed rollout rounds; execution remains the caller's responsibility. */
import { z } from 'zod'
import type { Key } from '../kv.ts'
import { DEFAULT_ROLE_CARDS, roleCardById } from './role-cards.ts'
import type { RoleCard } from './role-cards.ts'

export type { RoleCard } from './role-cards.ts'
/** Compatibility alias, not a second independently maintained catalog. */
export const ROLE_CARDS = DEFAULT_ROLE_CARDS
export const ROLE_CARD_VERSION = '1'
export const ROUND_PLAN_VERSION = 1
export type RouterRole = 'router' | 'scout-planner' | 'implementer' | 'verifier'
export type RouterRound = 'T0' | 'T1' | 'T2' | 'T3' | 'T4'

const text = z.string().trim().min(1).max(2000)
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const role = z.enum(['router', 'scout-planner', 'implementer', 'verifier'])
const round = z.enum(['T0', 'T1', 'T2', 'T3', 'T4'])
const timestamp = z.iso.datetime()
export const RoundUsageSchema = z.object({ inputTokens: integer, toolCalls: integer, outputTokens: integer }).strict()
export type RoundUsage = z.infer<typeof RoundUsageSchema>
const budgetSchema = RoundUsageSchema.extend({ maxAttempts: z.number().int().positive().max(20) }).strict()
const evidenceSchema = z.object({ criterion: text, evidence: text }).strict()
export type RoundEvidence = z.infer<typeof evidenceSchema>
export const RoundStateSchema = z.object({
  version: z.literal(1), round, status: z.enum(['pending', 'active', 'completed', 'blocked']),
  roles: z.array(role).min(1).max(4), goal: text, acceptance: z.array(text).min(1).max(12),
  budget: budgetSchema, usage: RoundUsageSchema, attempts: integer, evidence: z.array(evidenceSchema).max(12), updatedAt: z.union([z.literal(''), timestamp]),
}).strict()
export type RoundState = z.infer<typeof RoundStateSchema>
export const RouterHandoffSchema = z.object({
  version: z.literal(1), taskId: text, generation: text, from: role, to: role, round,
  status: z.enum(['ready', 'blocked', 'complete']), inputs: z.array(text).min(1).max(12),
  outputs: z.array(text).max(12), acceptance: z.array(text).min(1).max(12), createdAt: timestamp,
}).strict()
export type RouterHandoff = z.infer<typeof RouterHandoffSchema>
export interface PlanRevision { generation: string; revision: number }
/** No runtime Store/SQLite dependency. Actual Store structurally implements this interface. */
export interface RouterRoleStore {
  get<T>(key: Key<T>): T | undefined
  set<T>(key: Key<T>, value: T): void
  atomic<T>(operation: () => T): T
}

const zero = (): RoundUsage => ({ inputTokens: 0, toolCalls: 0, outputTokens: 0 })
const plan = (id: RouterRound, roles: RouterRole[], goal: string, acceptance: string[]): RoundState => {
  const cards = roles.map(id => roleCardById(id))
  return {
    version: 1, round: id, status: 'pending', roles, goal, acceptance,
    budget: { inputTokens: cards.reduce((n, c) => n + c.context_budget.input_tokens, 0),
      toolCalls: cards.reduce((n, c) => n + c.context_budget.max_tool_calls, 0),
      outputTokens: cards.reduce((n, c) => n + c.context_budget.max_output_tokens, 0),
      maxAttempts: Math.min(...cards.map(c => c.context_budget.max_rounds)) },
    usage: zero(), attempts: 0, evidence: [], updatedAt: '',
  }
}
export const ROUND_PLANS: readonly RoundState[] = [
  plan('T0', ['router'], 'Validate shared role cards and guards.', ['cards_load', 'denylist_intact']),
  plan('T1', ['router', 'scout-planner'], 'Exercise classification and evidence-backed planning.', ['bounded_route', 'plan_evidence']),
  plan('T2', ['implementer', 'verifier'], 'Verify one scoped implementation chain.', ['changed_paths', 'commands_run', 'verdict']),
  plan('T3', ['scout-planner', 'implementer', 'verifier'], 'Validate disjoint claims before restricted parallel execution.', ['claims_disjoint', 'merge_checked']),
  plan('T4', ['router', 'verifier'], 'Review recorded cost and quality evidence before rollout.', ['budget_checked', 'quality_reviewed']),
]
// The public templates are contracts, not mutable configuration. Reads still return parsed copies.
for (const template of ROUND_PLANS) {
  Object.freeze(template.roles); Object.freeze(template.acceptance); Object.freeze(template.budget)
  Object.freeze(template.usage); Object.freeze(template.evidence); Object.freeze(template)
}
Object.freeze(ROUND_PLANS)

export const RouterPlanStateSchema = z.object({
  version: z.literal(1), generation: text, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  retiredGenerations: z.array(text).max(1000), rounds: z.array(RoundStateSchema).length(5),
  handoffs: z.array(RouterHandoffSchema).max(1000),
}).strict()
export type RouterPlanState = z.infer<typeof RouterPlanStateSchema>
export const routerRolePlanKey = (routerId: string): Key<RouterPlanState> =>
  `router-role-plan:${encodeURIComponent(text.parse(routerId))}:state` as Key<RouterPlanState>

function validateRounds(input: unknown): RoundState[] {
  const rounds = z.array(RoundStateSchema).length(5).parse(input)
  let unfinished = false
  for (let i = 0; i < rounds.length; i++) {
    const state = rounds[i]!
    const template = ROUND_PLANS[i]!
    if (state.round !== template.round || JSON.stringify(state.roles) !== JSON.stringify(template.roles)
      || JSON.stringify(state.budget) !== JSON.stringify(template.budget)
      || state.goal !== template.goal || JSON.stringify(state.acceptance) !== JSON.stringify(template.acceptance)) {
      throw new Error('round plan contract mismatch')
    }
    if (unfinished && state.status !== 'pending') throw new Error('round prerequisite not completed')
    if (state.status !== 'completed') unfinished = true
    if (state.attempts > state.budget.maxAttempts) throw new Error('round attempt budget exceeded')
    for (const dimension of ['inputTokens', 'toolCalls', 'outputTokens'] as const) {
      if (state.usage[dimension] > state.budget[dimension]) throw new Error(`round ${dimension} budget exceeded`)
    }
    if (state.status === 'completed') {
      if (state.evidence.length !== state.acceptance.length || state.acceptance.some(criterion => state.evidence.filter(item => item.criterion === criterion).length !== 1)) throw new Error('completed round missing acceptance evidence')
    } else if (state.evidence.length) throw new Error('acceptance evidence requires completed round')
    if (state.status === 'pending' && (state.attempts !== 0 || Object.values(state.usage).some(n => n !== 0) || state.updatedAt !== '')) throw new Error('pending round contains execution state')
    if (state.status !== 'pending' && (state.attempts < 1 || !state.updatedAt)) throw new Error('started round missing execution state')
  }
  return rounds
}

function validateHandoff(input: unknown, state: RouterPlanState): RouterHandoff {
  const handoff = RouterHandoffSchema.parse(input)
  if (handoff.generation !== state.generation) throw new Error('stale handoff generation')
  const source = roleCardById(handoff.from)
  if (source.handoff.next_role !== handoff.to) throw new Error('invalid handoff role transition')
  const phase = state.rounds.find(item => item.round === handoff.round)!
  if (!phase.roles.includes(handoff.from) || phase.status === 'pending') throw new Error('handoff round is not started for source role')
  if (handoff.status !== 'blocked' && source.handoff.required_artifacts.some(name => !handoff.outputs.includes(name))) {
    throw new Error('handoff missing required artifacts')
  }
  return handoff
}

export function parseRouterPlanState(input: unknown): RouterPlanState {
  const state = RouterPlanStateSchema.parse(input)
  state.rounds = validateRounds(state.rounds)
  if (new Set(state.retiredGenerations).size !== state.retiredGenerations.length || state.retiredGenerations.includes(state.generation)) throw new Error('invalid generation history')
  if (new Set(state.handoffs.map(h => h.taskId)).size !== state.handoffs.length) throw new Error('duplicate handoff task')
  for (const handoff of state.handoffs) validateHandoff(handoff, state)
  return state
}

const transitions: Record<RoundState['status'], readonly RoundState['status'][]> = {
  pending: ['active'], active: ['completed', 'blocked'], blocked: ['active'], completed: [],
}
function validateTransition(before: RoundState, after: RoundState): void {
  if (JSON.stringify(before) === JSON.stringify(after)) return
  if (!transitions[before.status].includes(after.status)) throw new Error(`invalid round transition: ${before.status} -> ${after.status}`)
  const expectedAttempts = before.attempts + (after.status === 'active' ? 1 : 0)
  if (after.attempts !== expectedAttempts) throw new Error('invalid round attempt counter')
  for (const dimension of ['inputTokens', 'toolCalls', 'outputTokens'] as const) {
    if (after.usage[dimension] < before.usage[dimension]) throw new Error('round usage cannot decrease')
  }
}

/**
 * The Router's role plan over a durable store: roles, rounds, handoffs and plan revisions, with the round usage and
 * evidence a plan accumulates, saved under an optimistic revision so a stale writer is refused rather than
 * overwriting newer state.
 */
export class RouterRolePlan {
  private readonly key: Key<RouterPlanState>
  constructor(private readonly store: RouterRoleStore, routerId: string) { this.key = routerRolePlanKey(routerId) }
  cards(): readonly RoleCard[] { return DEFAULT_ROLE_CARDS }
  cardForTask(task: string): RoleCard {
    const lower = text.parse(task).toLowerCase()
    return roleCardById(/test|verify/.test(lower) ? 'verifier' : /plan|inspect|audit/.test(lower) ? 'scout-planner' : 'implementer')
  }
  snapshot(): RouterPlanState | undefined {
    const saved = this.store.get(this.key)
    return saved === undefined ? undefined : parseRouterPlanState(saved)
  }
  /** Starts a fresh generation. Revision remains monotonic across generations. */
  initialize(generation: string, expectedRevision = 0): RouterPlanState {
    generation = text.parse(generation)
    integer.parse(expectedRevision)
    return this.store.atomic(() => {
      const current = this.snapshot()
      if ((current?.revision ?? 0) !== expectedRevision) throw new Error('stale plan revision')
      if (current && (generation === current.generation || current.retiredGenerations.includes(generation))) throw new Error('generation already used')
      const next = parseRouterPlanState({ version: 1, generation, revision: expectedRevision + 1,
        retiredGenerations: current ? [...current.retiredGenerations, current.generation] : [],
        rounds: ROUND_PLANS, handoffs: [] })
      this.store.set(this.key, next)
      return next
    })
  }
  rounds(): RoundState[] { return this.snapshot()?.rounds ?? validateRounds(ROUND_PLANS) }
  private mutate(expected: PlanRevision, change: (state: RouterPlanState) => void): RouterPlanState {
    const token = z.object({ generation: text, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().parse(expected)
    return this.store.atomic(() => {
      const state = this.snapshot()
      if (!state) throw new Error('plan is not initialized')
      if (state.generation !== token.generation) throw new Error('stale plan generation')
      if (state.revision !== token.revision) throw new Error('stale plan revision')
      change(state)
      state.revision++
      const next = parseRouterPlanState(state)
      this.store.set(this.key, next)
      return next
    })
  }
  /** Replaces snapshots only if every changed round makes one valid transition. */
  saveRounds(input: readonly RoundState[], expected: PlanRevision): RouterPlanState {
    return this.mutate(expected, state => {
      const next = validateRounds(input)
      for (let i = 0; i < next.length; i++) validateTransition(state.rounds[i]!, next[i]!)
      if (next.filter((item, i) => JSON.stringify(item) !== JSON.stringify(state.rounds[i])).length !== 1) throw new Error('exactly one round transition required')
      state.rounds = next
    })
  }
  updateRound(id: RouterRound, status: RoundState['status'], expected: PlanRevision, usage: RoundUsage = zero(), evidence: readonly RoundEvidence[] = []): RoundState {
    round.parse(id)
    const delta = RoundUsageSchema.parse(usage)
    const next = this.mutate(expected, state => {
      const previous = state.rounds.find(item => item.round === id)!
      const updated: RoundState = { ...previous, status, evidence: z.array(evidenceSchema).parse(evidence), updatedAt: new Date().toISOString(),
        attempts: previous.attempts + (status === 'active' ? 1 : 0),
        usage: { inputTokens: previous.usage.inputTokens + delta.inputTokens, toolCalls: previous.usage.toolCalls + delta.toolCalls,
          outputTokens: previous.usage.outputTokens + delta.outputTokens } }
      validateTransition(previous, updated)
      state.rounds = state.rounds.map(item => item.round === id ? updated : item)
    })
    return next.rounds.find(item => item.round === id)!
  }
  saveHandoff(input: RouterHandoff, expected: PlanRevision): RouterPlanState {
    return this.mutate(expected, state => {
      const handoff = validateHandoff(input, state)
      const phase = state.rounds.find(item => item.round === handoff.round)!
      if (phase.status !== 'active') throw new Error('handoff requires active round')
      if (state.handoffs.some(item => item.taskId === handoff.taskId)) throw new Error('handoff task already saved')
      state.handoffs.push(handoff)
    })
  }
  handoff(taskId: string): RouterHandoff | undefined {
    text.parse(taskId)
    return this.snapshot()?.handoffs.find(item => item.taskId === taskId)
  }
}
