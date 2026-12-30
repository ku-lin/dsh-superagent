/**
 * The durable half of the Router's round iterator.
 *
 * `src/core/round-iterator.ts` decides; this file stores the decision under one key per run, inside `Store.atomic`, with
 * the same optimistic `{ generation, revision }` discipline `RouterRolePlan` uses. A stale writer (two clients, or a
 * restart overlapping its predecessor) is rejected rather than allowed to overwrite newer state, and malformed stored
 * state throws on read instead of being replaced with something that looks like progress.
 *
 * The one host-facing action here is the intervention: when a verdict fails or a round's session ends without its
 * acceptance conditions met, the runner delivers the core module's directive to the Router conversation through
 * `notifyRouter`, idempotent per `(runId, round, attempt)`. That is the same delivery path the loop guard and the watchdog
 * use (`Sessions.routerMessage` / `Sessions.prompt`), so a stopped Router holds the directive in its queue instead of
 * being woken by it. The runner never touches a worker, never cancels a turn and never advances a round on its own.
 * @module dsh-superagent/src/app/round-iterator
 */
import { family } from '../kv.ts'
import type { Key } from '../kv.ts'
import type { Store } from './store.ts'
import {
  bindSession, blockRound, createIterator, defineRounds, observeSessionEnd, parseIteratorState, recordVerdict, resumeRound,
  startRound, summary, RoundIteratorError, type IteratorState, type RoundSpec, type RoundVerdict,
} from '../core/round-iterator.ts'

/** One key per run. The run id is stored inside the state as well, so a scan needs no decoding. */
export const roundIteratorKey = family<IteratorState, [runId: string]>('round-iterator:')
export const roundOwner = family<string, [runId: string]>('round-owner:')

export interface RoundHost {
  /** Durable, idempotent delivery of one directive to the Router conversation as an ordinary next turn. */
  notifyRouter?(requestId: string, text: string): void
  /** Shared clock; defaults to `Date.now`. */
  now?: () => number
}

/** A directive the runner emitted, so a caller can also report it inline in a tool answer. */
export interface RoundNotice { readonly requestId: string; readonly text: string; readonly runId: string; readonly round: string }

const shapeOf = (specs: readonly RoundSpec[]): string =>
  JSON.stringify(defineRounds(specs).map(round => ({ id: round.id, title: round.title, acceptance: round.acceptance })))

/** One run's durable, revision-checked controller. Construct it cheaply per call; it holds no live state of its own. */
export class RoundIteratorRun {
  private readonly key: Key<IteratorState>
  private readonly now: () => number
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>, private readonly runId: string,
    private readonly host: RoundHost = {}) {
    this.key = roundIteratorKey(runId)
    this.now = host.now ?? (() => Date.now())
  }
  private iso(): string { return new Date(this.now()).toISOString() }
  snapshot(): IteratorState | undefined {
    const saved = this.store.get(this.key)
    return saved === undefined ? undefined : parseIteratorState(saved)
  }
  status() { const state = this.snapshot(); return state === undefined ? undefined : summary(state) }

  /**
   * Open a new generation, or replay the current one for the same request. A generation id is single-use: reopening the
   * same generation with the same goal and rounds returns the existing state (`replayed: true`); different content under an
   * already-used generation is refused, not silently applied.
   */
  open(goal: string, specs: readonly RoundSpec[], generation: string, expectedRevision?: number):
    { state: IteratorState; replayed: boolean } {
    const shape = shapeOf(specs)
    return this.store.atomic(() => {
      const current = this.snapshot()
      if (current !== undefined && current.generation === generation) {
        if (current.goal !== goal || JSON.stringify(current.rounds.map(round => ({ id: round.id, title: round.title, acceptance: round.acceptance }))) !== shape) {
          throw new RoundIteratorError(`run ${this.runId} already opened generation ${generation} with different rounds`)
        }
        return { state: current, replayed: true }
      }
      const revision = expectedRevision ?? current?.revision ?? 0
      if ((current?.revision ?? 0) !== revision) throw new RoundIteratorError('stale run revision')
      if (current !== undefined && current.retiredGenerations.includes(generation)) throw new RoundIteratorError('generation already used')
      const state = createIterator(this.runId, goal, generation, specs, this.iso())
      const next = current === undefined ? state : Object.freeze({ ...state, revision: current.revision + 1,
        retiredGenerations: Object.freeze([...current.retiredGenerations, current.generation]) })
      this.store.set(this.key, next)
      return { state: next, replayed: false }
    })
  }

  private mutate<T extends Record<string, unknown>>(change: (state: IteratorState) => { state: IteratorState } & T):
    { state: IteratorState } & T {
    return this.store.atomic(() => {
      const state = this.snapshot()
      if (state === undefined) throw new RoundIteratorError(`run ${this.runId} is not open`)
      const result = change(state)
      this.store.set(this.key, parseIteratorState(result.state))
      return result
    })
  }
  private emit(run: IteratorState, roundId: string, directive: string | undefined, reason: string): RoundNotice | undefined {
    if (directive === undefined) return undefined
    const round = run.rounds.find(item => item.id === roundId)
    const requestId = `round-intervene:${this.runId}:${roundId}:${round?.attempts ?? 0}:${reason}`
    this.host.notifyRouter?.(requestId, `Run ${this.runId}, round ${roundId}. ${directive}`)
    return { requestId, text: directive, runId: this.runId, round: roundId }
  }

  /** Activate the next pending round (binding the doing conversation when given) and return it with its conditions. */
  start(session?: string): { state: IteratorState; round: IteratorState['rounds'][number]; notice?: RoundNotice } {
    return this.mutate(state => {
      const started = startRound(state, this.iso())
      const next = session === undefined ? started.state : bindSession(started.state, started.round.id, session, this.iso())
      return { state: next, round: next.rounds.find(round => round.id === started.round.id)! }
    })
  }

  /** Record the judge's verdict. A non-passing verdict leaves the round not advanced and returns the intervention notice. */
  judge(verdict: RoundVerdict): { state: IteratorState; accepted: boolean; unmet: readonly string[]; notice?: RoundNotice } {
    return this.mutate(state => {
      const result = recordVerdict(state, verdict, this.iso())
      const notice = result.accepted ? undefined : this.emit(result.state, verdict.round, result.directive, 'verdict-failed')
      return { ...result, ...(notice === undefined ? {} : { notice }) }
    })
  }

  /**
   * The automatic path: a round's session completed its turn (or disappeared) with no passing verdict. The round does not
   * advance; the Router gets the directive. A round already passed ignores this, so a late completion cannot un-pass work.
   */
  sessionEnded(roundId: string, session?: string): { state: IteratorState; outcome: 'ignored' | 'intervening' | 'blocked'; notice?: RoundNotice } {
    return this.mutate(state => {
      const result = observeSessionEnd(state, roundId, session, this.iso())
      const notice = result.outcome === 'ignored' ? undefined : this.emit(result.state, roundId, result.directive, result.outcome)
      return { ...result, ...(notice === undefined ? {} : { notice }) }
    })
  }

  /** Put an intervening round back to work after the Router's corrective action, consuming the next attempt. */
  resume(): { state: IteratorState; round: IteratorState['rounds'][number] } {
    return this.mutate(state => resumeRound(state, this.iso()))
  }
  /** A replacement is another attempt of the same round, never a fresh retry budget. */
  replace(roundId: string, oldSession: string, nextSession: string) {
    return this.mutate(state => {
      const round = state.rounds.find(item => item.id === roundId)
      if (!round || round.session !== oldSession) throw new RoundIteratorError('Round binding changed')
      const ended = round.phase === 'active' ? observeSessionEnd(state, roundId, oldSession, this.iso()).state : state
      const resumed = resumeRound(ended, this.iso())
      return { state: bindSession(resumed.state, roundId, nextSession, this.iso()) }
    })
  }

  /** End the run at the current round: the honest outcome when no further attempt is wanted. */
  block(reason: string): { state: IteratorState; round: IteratorState['rounds'][number] } {
    return this.mutate(state => blockRound(state, reason, this.iso()))
  }
}

/** Every run in the store, newest revision first. Corrupt records are reported, never silently dropped or repaired. */
export function listRuns(store: Pick<Store, 'get' | 'keys'>): { runs: IteratorState[]; corrupt: { key: string; error: string }[] } {
  const runs: IteratorState[] = []
  const corrupt: { key: string; error: string }[] = []
  for (const name of store.keys(roundIteratorKey.prefix).sort()) {
    const raw = store.get(name as Key<unknown>)
    try { runs.push(parseIteratorState(raw)) } catch (error) { corrupt.push({ key: name, error: error instanceof Error ? error.message : String(error) }) }
  }
  return { runs, corrupt }
}

/**
 * The automatic completion path a host wires into its watchdog: for each run with an `active` round bound to `sessionId`,
 * end that round and return the directives to deliver. An empty array means nothing was bound to that session (an ordinary
 * worker whose answer the Router already handles), not that the round passed.
 */
export function sessionCompleted(store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>, host: RoundHost,
  sessionId: string, review = false): RoundNotice[] {
  const notices: RoundNotice[] = []
  for (const run of listRuns(store).runs) {
    const bound = run.rounds.find(round => round.phase === 'active' && round.session === sessionId)
    if (bound === undefined) continue
    // A result is ready to judge, not a failed attempt. Even the final attempt must get its evidence review.
    if (review && store.get(roundOwner(run.runId))) {
      const requestId = `round-review:${run.runId}:${bound.id}:${bound.attempts}`
      const text = `Worker ${sessionId} returned. Judge run ${run.runId}, round ${bound.id} via orchestrator_round now. Check evidence for ${bound.acceptance.map(c => c.id).join(', ')}. Advance only on pass; otherwise correct unmet items within budget.`
      host.notifyRouter?.(requestId, text)
      notices.push({ requestId, text, runId: run.runId, round: bound.id })
      continue
    }
    try { const result = new RoundIteratorRun(store, run.runId, host).sessionEnded(bound.id, sessionId); if (result.notice) notices.push(result.notice) }
    catch { /* A concurrent writer owns this revision; its own pass will see the completion. */ }
  }
  return notices
}

export function openRounds(store: Pick<Store, 'get' | 'keys'>, project: string) {
  return listRuns(store).runs.filter(run => store.get(roundOwner(run.runId)) === project).flatMap(run => {
    const round = run.rounds.find(item => item.phase !== 'passed')
    return round ? [{ run: run.runId, goal: run.goal.slice(0, 120), round: round.id, phase: round.phase,
      ...(round.session && { session: round.session }), attempts: round.attempts, limit: round.maxAttempts, unmet: round.unmet }] : []
  }).sort((a, b) => Number(a.phase === 'blocked') - Number(b.phase === 'blocked'))
}

export function roundHandoff(store: Pick<Store, 'get' | 'keys'>, project: string): string {
  const rows = openRounds(store, project)
  return rows.length ? `Unfinished iterations (${rows.length}; recheck orchestrator_round status):\n${rows.slice(0, 4)
    .map(r => `${r.run} ${r.round} ${r.phase} ${r.attempts}/${r.limit} ${r.session ?? ''} ${r.goal}`).join('\n').slice(0, 900)}` : ''
}
