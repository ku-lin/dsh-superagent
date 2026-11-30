/**
 * The Router's round iterator: one durable sequence of rounds, each carrying its own acceptance conditions, advanced
 * only by a recorded verdict that every condition passed — never by a session having merely ended.
 *
 * This module is the decision-making half. It owns no timer, no Store and no host API: every function takes the current
 * state and returns the next state, so the same rules are testable without a Runtime, and persistence/revision handling
 * lives in `src/app/round-iterator.ts` (the durable runner) exactly as `RouterRolePlan` does for its fixed T0–T4 plan.
 *
 * Three deliberate rules, because the failure they prevent is expensive:
 *
 * 1. **Ending is not passing.** A round's session can complete its turn, or disappear, and its acceptance conditions can
 *    still be unmet. `observeSessionEnd` therefore never marks a round `passed`; it produces `intervening` and a directive
 *    for the Router, or `blocked` once the round's attempt budget is spent. The only path to `passed` is `recordVerdict`
 *    with one `pass` result and non-empty evidence for *every* declared condition.
 * 2. **The judge is named.** A verdict records who judged it (`verifier` or `router`). The iterator cannot tell whether
 *    that judge was right; it can only refuse a verdict that does not cover the declared conditions, and it never treats
 *    an absent verdict as agreement. "Who judged" is therefore an auditable field, not an inferred one.
 * 3. **Rounds advance in order, on pass.** A later round cannot start until every earlier round is `passed` (or the run
 *    is `blocked` at that earlier round, which ends the run rather than skipping ahead). A stale verdict — one aimed at an
 *    older generation or revision — is rejected instead of being applied to work it did not judge.
 *
 * A round's `attempts` counts how many times it has been put to work. `maxAttempts` bounds automatic recovery; when it is
 * reached, the honest outcome is `blocked`, not another lap. This mirrors the loop guard's single bounded intervention and
 * the watchdog's bounded recovery: a mechanism that keeps retrying is the problem it was built to fix.
 * @module dsh-superagent/src/core/round-iterator
 */

export const ROUND_ITERATOR_VERSION = 1

/** One acceptance condition of one round. `id` is the stable handle a verdict cites; `statement` is what must be true. */
export interface RoundCondition {
  readonly id: string
  readonly statement: string
}

/** A caller-declared round: a title and the conditions that must be met before its successor may start. */
export interface RoundSpec {
  readonly id: string
  readonly title: string
  readonly acceptance: readonly RoundCondition[]
}

/** Where one round is in its lifecycle. `passed` is the only success; `blocked` is the only terminal failure. */
export type RoundPhase = 'pending' | 'active' | 'intervening' | 'passed' | 'blocked'

/** One judge's result for one condition. A `pass` carries what was observed, never an assertion without evidence. */
export interface ConditionResult {
  readonly condition: string
  readonly status: 'pass' | 'fail'
  readonly evidence: string
}

/** A named judge's verdict on one round. `revision` is the plan revision the judge read; an older one is stale. */
export interface RoundVerdict {
  readonly round: string
  readonly generation: string
  readonly revision: number
  readonly judge: 'verifier' | 'router'
  readonly results: readonly ConditionResult[]
  readonly at: string
}

/** One round as persisted. `unmet` names the conditions outstanding when the round was driven into `intervening`. */
export interface RoundRecord {
  readonly id: string
  readonly title: string
  readonly acceptance: readonly RoundCondition[]
  readonly phase: RoundPhase
  readonly attempts: number
  readonly maxAttempts: number
  readonly session?: string
  readonly verdict?: RoundVerdict
  readonly unmet: readonly string[]
  readonly updatedAt: string
}

/** Why the Router was pulled in, and the directive naming what it must resolve. */
export interface Intervention {
  readonly at: string
  readonly round: string
  readonly attempt: number
  readonly reason: 'session-ended-without-acceptance' | 'verdict-failed' | 'blocked'
  readonly unmet: readonly string[]
  readonly directive: string
}

/** The whole run: a goal, one generation of rounds, a monotonic revision and the interventions recorded so far. */
export interface IteratorState {
  readonly version: 1
  readonly runId: string
  readonly goal: string
  readonly generation: string
  readonly revision: number
  readonly retiredGenerations: readonly string[]
  readonly rounds: readonly RoundRecord[]
  readonly interventions: readonly Intervention[]
}

/** A contract violation in an argument or in stored state. Never caught to "repair" state silently. */
export class RoundIteratorError extends Error {
  constructor(message: string) { super(message); this.name = 'RoundIteratorError' }
}

const asText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new RoundIteratorError(`${label} must be a non-empty string`)
  return value.trim()
}
const asRevision = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new RoundIteratorError('revision must be a non-negative safe integer')
  return value
}
const asCount = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new RoundIteratorError(`${label} must be a non-negative safe integer`)
  return value
}
const asTimestamp = (value: unknown, label: string): string => {
  const text = asText(value, label)
  if (Number.isNaN(Date.parse(text))) throw new RoundIteratorError(`${label} must be an ISO timestamp`)
  return text
}

/** The default attempt budget: one attempt, plus one automatic recovery after a session ended or a verdict failed. */
export const DEFAULT_MAX_ATTEMPTS = 2

/** Validate and freeze a caller's round specifications, assigning a `pending` record to each. */
export function defineRounds(specs: readonly RoundSpec[], maxAttempts = DEFAULT_MAX_ATTEMPTS): readonly RoundRecord[] {
  if (!Array.isArray(specs) || specs.length === 0) throw new RoundIteratorError('at least one round is required')
  if (specs.length > 50) throw new RoundIteratorError('at most 50 rounds are allowed')
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new RoundIteratorError('maxAttempts must be an integer in 1..20')
  const seen = new Set<string>()
  return specs.map(spec => {
    const id = asText(spec?.id, 'round id')
    if (seen.has(id)) throw new RoundIteratorError(`duplicate round id: ${id}`)
    seen.add(id)
    const title = asText(spec?.title, `round ${id} title`)
    if (!Array.isArray(spec.acceptance) || spec.acceptance.length === 0) throw new RoundIteratorError(`round ${id} needs at least one acceptance condition`)
    if (spec.acceptance.length > 20) throw new RoundIteratorError(`round ${id} has more than 20 acceptance conditions`)
    const conditions = new Set<string>()
    const acceptance = spec.acceptance.map((condition: RoundCondition) => {
      const conditionId = asText(condition?.id, `round ${id} condition id`)
      if (conditions.has(conditionId)) throw new RoundIteratorError(`round ${id} has a duplicate condition id: ${conditionId}`)
      conditions.add(conditionId)
      return { id: conditionId, statement: asText(condition.statement, `round ${id} condition ${conditionId} statement`) }
    })
    return Object.freeze({ id, title, acceptance: Object.freeze(acceptance), phase: 'pending' as RoundPhase,
      attempts: 0, maxAttempts, unmet: Object.freeze([]) as readonly string[], updatedAt: '' })
  })
}

/** Start a fresh generation of a run at revision 1. `retiredGenerations` is empty for a first open. */
export function createIterator(runId: string, goal: string, generation: string, specs: readonly RoundSpec[], at: string,
  maxAttempts = DEFAULT_MAX_ATTEMPTS): IteratorState {
  asTimestamp(at, 'at') // threaded so a caller uses one clock for create and every transition
  return Object.freeze({ version: ROUND_ITERATOR_VERSION, runId: asText(runId, 'runId'), goal: asText(goal, 'goal'),
    generation: asText(generation, 'generation'), revision: 1, retiredGenerations: Object.freeze([]) as readonly string[],
    rounds: defineRounds(specs, maxAttempts), interventions: Object.freeze([]) as readonly Intervention[] })
}

/** The first round that is neither passed nor blocked: where the iterator currently stands. */
export function currentRound(state: IteratorState): RoundRecord | undefined {
  return state.rounds.find(round => round.phase !== 'passed')
}

/** The round a caller may start next: the first `pending` round whose predecessors are all `passed`. */
export function nextPending(state: IteratorState): RoundRecord | undefined {
  const index = state.rounds.findIndex(round => round.phase === 'pending')
  if (index < 0) return undefined
  return state.rounds.slice(0, index).every(round => round.phase === 'passed') ? state.rounds[index] : undefined
}

/** A detached, JSON-serializable summary for a status tool or a panel; never the mutable records themselves. */
export function summary(state: IteratorState): {
  runId: string; goal: string; revision: number; complete: boolean; blocked: boolean
  rounds: { id: string; title: string; phase: RoundPhase; attempts: number; maxAttempts: number; unmet: readonly string[] }[]
  current?: { id: string; title: string; phase: RoundPhase; acceptance: readonly RoundCondition[] }
} {
  const current = currentRound(state)
  return { runId: state.runId, goal: state.goal, revision: state.revision,
    complete: state.rounds.every(round => round.phase === 'passed'),
    blocked: state.rounds.some(round => round.phase === 'blocked'),
    rounds: state.rounds.map(round => ({ id: round.id, title: round.title, phase: round.phase, attempts: round.attempts,
      maxAttempts: round.maxAttempts, unmet: round.unmet })),
    ...(current === undefined ? {} : { current: { id: current.id, title: current.title, phase: current.phase, acceptance: current.acceptance } }) }
}

function withRound(state: IteratorState, index: number, patch: Partial<RoundRecord>, extra: Partial<IteratorState> = {}): IteratorState {
  const rounds = state.rounds.map((round, at) => at === index ? Object.freeze({ ...round, ...patch }) : round)
  return Object.freeze({ ...state, ...extra, revision: state.revision + 1, rounds: Object.freeze(rounds) })
}

function interventionOf(roundId: string, directive: string, attempt: number, reason: Intervention['reason'],
  unmet: readonly string[], at: string): Intervention {
  return Object.freeze({ at, round: roundId, attempt, reason, unmet: Object.freeze([...unmet]), directive })
}

/**
 * The directive that names the unmet conditions and tells the Router what to do. It is worded to be true of the evidence:
 * it names each outstanding condition, says plainly that the round has not passed, and permits (indeed prefers) a blocked
 * report over a silent retry when the attempt budget is spent.
 */
export function directiveFor(record: RoundRecord, unmet: readonly string[], attempt: number): string {
  const names = unmet.length ? unmet.join(', ') : 'none recorded'
  const spent = attempt >= record.maxAttempts
  const head = `Round ${record.id} (${record.title}) has NOT been accepted. Its session finished, but these acceptance ` +
    `conditions are unmet: ${names}. Do not advance to the next round and do not report this round as done.`
  if (spent) {
    return `${head} No attempt remains (${attempt}/${record.maxAttempts}). Report this round as blocked, naming what you tried ` +
      `for each unmet condition and what a person must change; do not start another attempt on the same conditions.`
  }
  return `${head} Resolve this round now, on attempt ${attempt + 1} of ${record.maxAttempts}: send the worker (or take yourself) ` +
    `a corrective instruction that targets each unmet condition, then judge the round again with evidence. If you cannot make ` +
    `progress, report it blocked with what you tried.`
}

/** Activate the next pending round, consuming one attempt. Refuses to skip a round whose predecessor has not passed. */
export function startRound(state: IteratorState, at: string): { state: IteratorState; round: RoundRecord } {
  const index = state.rounds.findIndex(round => round.phase === 'pending')
  if (index < 0) throw new RoundIteratorError('no pending round to start')
  if (!state.rounds.slice(0, index).every(round => round.phase === 'passed')) throw new RoundIteratorError('a previous round has not passed')
  const next = withRound(state, index, { phase: 'active', attempts: 1, updatedAt: asTimestamp(at, 'at') })
  return { state: next, round: next.rounds[index]! }
}

/** Bind the conversation that is doing an active round's work, so a later session-end can be attributed to it. */
export function bindSession(state: IteratorState, roundId: string, session: string, at: string): IteratorState {
  const index = state.rounds.findIndex(round => round.id === roundId)
  if (index < 0) throw new RoundIteratorError(`unknown round: ${roundId}`)
  if (state.rounds[index]!.phase !== 'active') throw new RoundIteratorError(`round ${roundId} is not active`)
  return withRound(state, index, { session: asText(session, 'session'), updatedAt: asTimestamp(at, 'at') })
}

/**
 * Apply a named judge's verdict to an active round.
 *
 * Passing requires exactly one `pass` result, with non-empty evidence, for every declared condition. Anything less drives
 * the round to `intervening` and returns the unmet condition ids plus the directive the Router must act on. A stale
 * generation or revision is rejected before anything changes.
 */
export function recordVerdict(state: IteratorState, verdict: RoundVerdict, at: string):
  { state: IteratorState; accepted: boolean; unmet: readonly string[]; directive?: string } {
  const index = state.rounds.findIndex(round => round.id === verdict.round)
  if (index < 0) throw new RoundIteratorError(`unknown round: ${verdict.round}`)
  const round = state.rounds[index]!
  if (round.phase !== 'active') throw new RoundIteratorError(`round ${round.id} is ${round.phase}, not active`)
  if (verdict.generation !== state.generation) throw new RoundIteratorError('stale verdict generation')
  if (asRevision(verdict.revision) !== state.revision) throw new RoundIteratorError('stale verdict revision')
  if (verdict.judge !== 'verifier' && verdict.judge !== 'router') throw new RoundIteratorError('verdict judge must be verifier or router')
  const byCondition = new Map<string, ConditionResult>()
  for (const result of verdict.results) {
    const id = asText(result?.condition, 'result condition')
    if (byCondition.has(id)) throw new RoundIteratorError(`duplicate result for condition: ${id}`)
    if (!round.acceptance.some(condition => condition.id === id)) throw new RoundIteratorError(`result for undeclared condition: ${id}`)
    if (result.status !== 'pass' && result.status !== 'fail') throw new RoundIteratorError(`result status must be pass or fail: ${id}`)
    byCondition.set(id, Object.freeze({ condition: id, status: result.status,
      evidence: typeof result.evidence === 'string' ? result.evidence.trim() : '' }))
  }
  const unmet = round.acceptance.filter(condition => byCondition.get(condition.id)?.status !== 'pass'
    || (byCondition.get(condition.id)?.evidence ?? '') === '').map(condition => condition.id)
  const checked = Object.freeze({ ...verdict, results: Object.freeze([...verdict.results].map(result => Object.freeze({ ...result }))),
    at: asTimestamp(verdict.at, 'verdict.at') })
  if (unmet.length === 0) {
    return { state: withRound(state, index, { phase: 'passed', verdict: checked,
      unmet: Object.freeze([]) as readonly string[], updatedAt: asTimestamp(at, 'at') }), accepted: true, unmet: [] }
  }
  const spent = round.attempts >= round.maxAttempts
  const intervention = interventionOf(round.id, directiveFor(round, unmet, round.attempts), round.attempts,
    'verdict-failed', unmet, asTimestamp(at, 'at'))
  const phase: RoundPhase = spent ? 'blocked' : 'intervening'
  return { state: withRound(state, index, { phase, verdict: checked, unmet: Object.freeze(unmet), updatedAt: asTimestamp(at, 'at') },
    { interventions: Object.freeze([...state.interventions, intervention]) }), accepted: false, unmet, directive: intervention.directive }
}

/**
 * A round's session ended (turn completed, or the conversation disappeared) without a passing verdict.
 *
 * This is the rule the whole module exists for: completion is not acceptance. A passed round ignores the event; an
 * unstarted round is a caller error; an active round becomes `intervening` (or `blocked` when its attempts are spent) and
 * the returned directive is what the Router must resolve. `session` is recorded so a later reader can say which
 * conversation ended.
 */
export function observeSessionEnd(state: IteratorState, roundId: string, session: string | undefined, at: string):
  { state: IteratorState; outcome: 'ignored' | 'intervening' | 'blocked'; directive?: string } {
  const index = state.rounds.findIndex(round => round.id === roundId)
  if (index < 0) throw new RoundIteratorError(`unknown round: ${roundId}`)
  const round = state.rounds[index]!
  if (round.phase === 'passed' || round.phase === 'blocked' || round.phase === 'intervening') return { state, outcome: 'ignored' }
  if (round.phase !== 'active') throw new RoundIteratorError(`round ${round.id} has not started`)
  const unmet = round.acceptance.map(condition => condition.id)
  const spent = round.attempts >= round.maxAttempts
  const intervention = interventionOf(round.id, directiveFor(round, unmet, round.attempts), round.attempts,
    spent ? 'blocked' : 'session-ended-without-acceptance', unmet, asTimestamp(at, 'at'))
  const phase: RoundPhase = spent ? 'blocked' : 'intervening'
  return { state: withRound(state, index, { phase, session: session === undefined ? round.session : asText(session, 'session'),
    unmet: Object.freeze(unmet), updatedAt: asTimestamp(at, 'at') }, { interventions: Object.freeze([...state.interventions, intervention]) }),
    outcome: spent ? 'blocked' : 'intervening', directive: intervention.directive }
}

/** Put an `intervening` round back to work after the Router's corrective action, consuming the next attempt. */
export function resumeRound(state: IteratorState, at: string): { state: IteratorState; round: RoundRecord } {
  const index = state.rounds.findIndex(round => round.phase === 'intervening')
  if (index < 0) throw new RoundIteratorError('no intervening round to resume')
  const round = state.rounds[index]!
  if (round.attempts >= round.maxAttempts) throw new RoundIteratorError(`round ${round.id} has no attempt remaining`)
  const next = withRound(state, index, { phase: 'active', attempts: round.attempts + 1,
    unmet: Object.freeze([]) as readonly string[], updatedAt: asTimestamp(at, 'at') })
  return { state: next, round: next.rounds[index]! }
}

/** End the run at the round currently active or intervening: the honest outcome when no further attempt is wanted. */
export function blockRound(state: IteratorState, reason: string, at: string): { state: IteratorState; round: RoundRecord } {
  const index = state.rounds.findIndex(round => round.phase === 'active' || round.phase === 'intervening')
  if (index < 0) throw new RoundIteratorError('no active or intervening round to block')
  const round = state.rounds[index]!
  const text = asText(reason, 'reason')
  const intervention = interventionOf(round.id, `Round ${round.id} (${round.title}) is blocked: ${text}`, round.attempts,
    'blocked', round.unmet, asTimestamp(at, 'at'))
  const next = withRound(state, index, { phase: 'blocked', updatedAt: asTimestamp(at, 'at') },
    { interventions: Object.freeze([...state.interventions, intervention]) })
  return { state: next, round: next.rounds[index]! }
}

const PHASES: readonly RoundPhase[] = ['pending', 'active', 'intervening', 'passed', 'blocked']
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown, label: string): readonly string[] => {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim() === '')) {
    throw new RoundIteratorError(`${label} must be an array of non-empty strings`)
  }
  return Object.freeze(value.map(item => (item as string).trim()))
}

/**
 * Parse stored or caller-supplied state strictly. Malformed or version-mismatched state throws; it is never replaced with
 * a success-shaped default, because that would turn a corrupt record into an apparent pass.
 */
export function parseIteratorState(input: unknown): IteratorState {
  if (!isObject(input)) throw new RoundIteratorError('iterator state must be an object')
  if (input.version !== ROUND_ITERATOR_VERSION) throw new RoundIteratorError('unsupported iterator state version')
  const revision = asRevision(input.revision)
  if (revision < 1) throw new RoundIteratorError('revision must be at least 1')
  const generation = asText(input.generation, 'generation')
  const retiredGenerations = strings(input.retiredGenerations ?? [], 'retiredGenerations')
  if (retiredGenerations.includes(generation)) throw new RoundIteratorError('generation appears in its own retired list')
  if (new Set(retiredGenerations).size !== retiredGenerations.length) throw new RoundIteratorError('retiredGenerations has duplicates')
  if (!Array.isArray(input.rounds) || input.rounds.length === 0) throw new RoundIteratorError('rounds must be a non-empty array')
  let locked = false
  let active = 0
  const rounds = input.rounds.map((raw, index): RoundRecord => {
    if (!isObject(raw)) throw new RoundIteratorError(`round ${index} is not an object`)
    const phase = raw.phase as RoundPhase
    if (!PHASES.includes(phase)) throw new RoundIteratorError(`round ${index} has an invalid phase`)
    const attempts = asCount(raw.attempts, `round ${index} attempts`)
    const maxAttempts = asCount(raw.maxAttempts, `round ${index} maxAttempts`)
    if (maxAttempts < 1 || attempts > maxAttempts) throw new RoundIteratorError(`round ${index} attempt counter is out of range`)
    if (phase === 'pending' && attempts !== 0) throw new RoundIteratorError(`pending round ${index} has attempts`)
    if (phase !== 'pending' && attempts < 1) throw new RoundIteratorError(`started round ${index} has no attempt`)
    if (phase === 'active' || phase === 'intervening') active += 1
    // No later round may have started once an earlier one has not passed.
    if (locked && phase !== 'pending') throw new RoundIteratorError(`round ${index} started before its predecessor passed`)
    if (phase !== 'passed') locked = true
    const acceptance = raw.acceptance
    if (!Array.isArray(acceptance) || acceptance.length === 0) throw new RoundIteratorError(`round ${index} has no acceptance conditions`)
    const conditions = new Set<string>()
    const parsedAcceptance = acceptance.map(condition => {
      if (!isObject(condition)) throw new RoundIteratorError(`round ${index} acceptance is malformed`)
      const id = asText(condition.id, `round ${index} condition id`)
      if (conditions.has(id)) throw new RoundIteratorError(`round ${index} has duplicate condition ${id}`)
      conditions.add(id)
      return Object.freeze({ id, statement: asText(condition.statement, `round ${index} condition ${id} statement`) })
    })
    const unmet = strings(raw.unmet ?? [], `round ${index} unmet`)
    if (unmet.some(id => !conditions.has(id))) throw new RoundIteratorError(`round ${index} unmet names an undeclared condition`)
    let verdict: RoundVerdict | undefined
    if (raw.verdict !== undefined) {
      if (!isObject(raw.verdict)) throw new RoundIteratorError(`round ${index} verdict is malformed`)
      const v = raw.verdict
      if (v.round !== raw.id) throw new RoundIteratorError(`round ${index} verdict names another round`)
      if (v.generation !== generation) throw new RoundIteratorError(`round ${index} verdict names another generation`)
      const verdictRevision = asRevision(v.revision)
      if (verdictRevision > revision) throw new RoundIteratorError(`round ${index} verdict revision is ahead of the state`)
      if (v.judge !== 'verifier' && v.judge !== 'router') throw new RoundIteratorError(`round ${index} verdict has an invalid judge`)
      if (!Array.isArray(v.results)) throw new RoundIteratorError(`round ${index} verdict results are malformed`)
      const results = v.results.map(result => {
        if (!isObject(result)) throw new RoundIteratorError(`round ${index} verdict result is malformed`)
        const condition = asText(result.condition, 'verdict condition')
        if (!conditions.has(condition)) throw new RoundIteratorError(`round ${index} verdict cites undeclared condition ${condition}`)
        if (result.status !== 'pass' && result.status !== 'fail') throw new RoundIteratorError(`round ${index} verdict status is invalid`)
        return Object.freeze({ condition, status: result.status as 'pass' | 'fail',
          evidence: typeof result.evidence === 'string' ? result.evidence.trim() : '' })
      })
      verdict = Object.freeze({ round: asText(v.round, 'verdict round'), generation, revision: verdictRevision,
        judge: v.judge as 'verifier' | 'router', results: Object.freeze(results), at: asTimestamp(v.at, 'verdict.at') })
    }
    if (phase === 'passed') {
      if (verdict === undefined || verdict.results.length !== parsedAcceptance.length) throw new RoundIteratorError(`passed round ${index} lacks a complete verdict`)
      const passed = new Set(verdict.results.filter(result => result.status === 'pass' && result.evidence !== '').map(result => result.condition))
      if (parsedAcceptance.some(condition => !passed.has(condition.id))) throw new RoundIteratorError(`passed round ${index} has an unmet condition`)
      if (unmet.length !== 0) throw new RoundIteratorError(`passed round ${index} carries unmet conditions`)
    }
    return Object.freeze({ id: asText(raw.id, `round ${index} id`), title: asText(raw.title, `round ${index} title`),
      acceptance: Object.freeze(parsedAcceptance), phase, attempts, maxAttempts,
      ...(raw.session === undefined ? {} : { session: asText(raw.session, `round ${index} session`) }),
      ...(verdict === undefined ? {} : { verdict }), unmet: Object.freeze(unmet),
      updatedAt: phase === 'pending' ? (raw.updatedAt === '' ? '' : asTimestamp(raw.updatedAt, 'updatedAt')) : asTimestamp(raw.updatedAt, 'updatedAt') })
  })
  if (new Set(rounds.map(round => round.id)).size !== rounds.length) throw new RoundIteratorError('duplicate round ids')
  if (active > 1) throw new RoundIteratorError('more than one round is active or intervening')
  if (!Array.isArray(input.interventions)) throw new RoundIteratorError('interventions must be an array')
  const interventions = input.interventions.map((raw): Intervention => {
    if (!isObject(raw)) throw new RoundIteratorError('intervention is malformed')
    if (!['session-ended-without-acceptance', 'verdict-failed', 'blocked'].includes(String(raw.reason))) throw new RoundIteratorError('intervention reason is invalid')
    return Object.freeze({ at: asTimestamp(raw.at, 'intervention.at'), round: asText(raw.round, 'intervention round'),
      attempt: asCount(raw.attempt, 'intervention attempt'), reason: raw.reason as Intervention['reason'],
      unmet: strings(raw.unmet ?? [], 'intervention unmet'), directive: asText(raw.directive, 'intervention directive') })
  })
  return Object.freeze({ version: ROUND_ITERATOR_VERSION, runId: asText(input.runId, 'runId'), goal: asText(input.goal, 'goal'),
    generation, revision, retiredGenerations, rounds: Object.freeze(rounds), interventions: Object.freeze(interventions) })
}
