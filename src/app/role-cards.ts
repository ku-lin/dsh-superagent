import { z } from 'zod'

/** Versioned, deliberately small contract used to build a worker's task context. */
export const RoleCardSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  version: z.string().min(1),
  mission: z.string().min(1).max(800),
  in_scope: z.array(z.string().min(1)).max(12),
  out_scope: z.array(z.string().min(1)).max(12),
  allowed_tools: z.array(z.string().min(1)).max(8),
  forbidden_tools: z.array(z.string().min(1)).max(24),
  context_budget: z.object({
    input_tokens: z.number().int().positive().max(100_000),
    max_tool_calls: z.number().int().nonnegative().max(100),
    max_rounds: z.number().int().positive().max(20),
    max_output_tokens: z.number().int().positive().max(32_000),
  }).strict(),
  handoff: z.object({ next_role: z.string().min(1), required_artifacts: z.array(z.string().min(1)).max(12) }).strict(),
  failure_policy: z.enum(['retry', 'escalate', 'stop']),
}).strict()

export type RoleCard = z.infer<typeof RoleCardSchema>

export const DEFAULT_ROLE_CARDS: readonly RoleCard[] = [
  {
    id: 'router', version: '1', mission: 'Classify, budget, and route work without doing domain analysis.',
    in_scope: ['classification', 'task decomposition', 'handoff validation'], out_scope: ['domain execution', 'document authoring', 'binary analysis'],
    allowed_tools: ['read', 'skill', 'read_image'], forbidden_tools: ['rea.*', 'genoffice.*', 'ssh.*'],
    context_budget: { input_tokens: 1500, max_tool_calls: 3, max_rounds: 2, max_output_tokens: 2000 },
    handoff: { next_role: 'scout-planner', required_artifacts: ['task-contract'] }, failure_policy: 'escalate',
  },
  {
    id: 'scout-planner', version: '1', mission: 'Read-only reconnaissance and plan construction.',
    in_scope: ['repository navigation', 'configuration audit', 'acceptance planning'], out_scope: ['source edits', 'deployment', 'external side effects'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image'], forbidden_tools: ['rea.*', 'genoffice.write', 'bash.write'],
    context_budget: { input_tokens: 6000, max_tool_calls: 8, max_rounds: 3, max_output_tokens: 4000 },
    handoff: { next_role: 'implementer', required_artifacts: ['findings', 'implementation-plan'] }, failure_policy: 'retry',
  },
  {
    id: 'implementer', version: '1', mission: 'Implement only the assigned change within the declared scope.',
    in_scope: ['scoped source edits', 'focused tests'], out_scope: ['unrelated refactors', 'deployment', 'credential changes'],
    allowed_tools: ['read', 'edit', 'write', 'glob', 'grep', 'pwsh', 'bash', 'job_output'], forbidden_tools: ['rea.*', 'genoffice.*', 'ssh.*'],
    context_budget: { input_tokens: 12000, max_tool_calls: 12, max_rounds: 4, max_output_tokens: 6000 },
    handoff: { next_role: 'verifier', required_artifacts: ['changed-paths', 'commands-run'] }, failure_policy: 'escalate',
  },
  {
    id: 'verifier', version: '1', mission: 'Review source and supplied test evidence without changing code; do not claim to run tests without a constrained test adapter.',
    in_scope: ['diff review', 'acceptance evidence', 'test evidence review'], out_scope: ['source edits', 'retries that mutate state', 'deployment'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image'], forbidden_tools: ['write', 'edit', 'rea.execute', 'genoffice.write'],
    context_budget: { input_tokens: 10000, max_tool_calls: 10, max_rounds: 3, max_output_tokens: 5000 },
    handoff: { next_role: 'router', required_artifacts: ['verdict', 'commands-run', 'residual-risks'] }, failure_policy: 'stop',
  },
]
for (const card of DEFAULT_ROLE_CARDS) {
  Object.freeze(card.in_scope); Object.freeze(card.out_scope)
  Object.freeze(card.allowed_tools); Object.freeze(card.forbidden_tools)
  Object.freeze(card.context_budget); Object.freeze(card.handoff.required_artifacts)
  Object.freeze(card.handoff); Object.freeze(card)
}
Object.freeze(DEFAULT_ROLE_CARDS)

export function parseRoleCard(input: unknown): RoleCard {
  return RoleCardSchema.parse(input)
}

export function roleCardById(id: string, cards: readonly RoleCard[] = DEFAULT_ROLE_CARDS): RoleCard {
  const card = cards.find(card => card.id === id)
  if (!card) throw new Error(`unknown role card: ${id}`)
  // Return a validated copy; callers cannot silently widen the process-wide catalog.
  return parseRoleCard(card)
}

export function filterAllowedTools(card: RoleCard, available: Iterable<string>): string[] {
  const valid = parseRoleCard(card)
  const matches = (pattern: string, name: string): boolean => pattern === name
    || pattern.endsWith('.*') && name.startsWith(pattern.slice(0, -1))
  return [...new Set(available)].filter(name => valid.allowed_tools.some(pattern => matches(pattern, name))
    && !valid.forbidden_tools.some(pattern => matches(pattern, name)))
}

export type RoundState = { planId: string; generation: string; revision: number; round: number; maxRounds: number; roleId: string; status: 'ready' | 'running' | 'completed' | 'failed' }

export function nextRound(state: RoundState): RoundState {
  if (!Number.isSafeInteger(state.round) || state.round < 0
    || !Number.isSafeInteger(state.maxRounds) || state.maxRounds < 1
    || !Number.isSafeInteger(state.revision) || state.revision < 1
    || !state.generation || !state.planId) throw new Error('invalid round state')
  if (state.status === 'completed' || state.status === 'failed') throw new Error('terminal round state')
  if (state.round >= state.maxRounds) throw new Error(`round budget exceeded: ${state.round}/${state.maxRounds}`)
  return { ...state, round: state.round + 1, status: 'running' }
}
