/**
 * The watchdog's production wiring: the facts a running dsh-superagent can actually measure, and the durable
 * record that survives the pass that found them.
 *
 * Two things this file refuses to invent.
 *
 * **A timeout is not a missing conversation.** `observe` resolves the conversation through the same
 * `sessionController` the rest of the plugin uses, and every call is bounded. A resolution that is slow, or
 * that fails while the host is busy, answers `unknown` — a verdict the watchdog records but never acts on, so a
 * loaded host cannot be mistaken for a worker that died.
 *
 * **A worker still running is never touched.** `running`, queued messages, and shell jobs that outlive its
 * turn are reported as active. The watchdog's only interventions are a status request to an idle worker and, if
 * that goes unanswered, one resume message. It never cancels, never drains and never re-spawns: a long task that
 * is making progress is exactly the case that must not be interrupted.
 *
 * Completion comes from the hand-off's own committed log: a matching completed turn and its final assistant
 * message. Older answers, interrupted prefixes and commentary while tools run are never a finished hand-off.
 * @module dsh-superagent/src/app/watch-host
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { AbandonedWorkerTurn, WatchObservation, WatchRun } from './worker-watchdog.ts'
import type { WatchOptions } from './worker-watchdog.ts'
import { PATROL_DEFAULTS } from './patrol.ts'
import type { Ticket } from '../core/model.ts'
import type { Settings } from '../policy.ts'
import type { Store } from './store.ts'

/**
 * Whether the Executor has already written this hand-off's authoritative report.
 *
 * A ticket run has no other authority: a sentence on the conversation is not the report, which is why prose alone never
 * closes one. `Assignment.report` is that report, and the one shape that is *not* the worker's word is the `unreported`
 * stand-in the Executor writes when its turn ended with nothing — so that shape is excluded. A report written before the
 * hand-off describes earlier work and says nothing about this run.
 *
 * A non-ticket run never needs this: its evidence is the completed turn and its answer, which the caller checks alone.
 */
export function reportedAssignment(tickets: { get(id: string): Ticket | undefined }, run: WatchRun): boolean {
  if (run.ticketId === undefined) return false
  const ticket = tickets.get(run.ticketId)
  if (ticket === undefined) return false
  // The assignment that carried this hand-off, or — for a hand-off that did not name one — the one on this conversation.
  const candidates = run.assignmentId === undefined
    ? ticket.assignments.filter(assignment => assignment.sessionId === run.sessionId)
    : ticket.assignments.filter(assignment => assignment.id === run.assignmentId)
  return candidates.some(assignment => {
    const report = assignment.report
    if (report === undefined || report.unreported === true) return false
    const at = Date.parse(report.at)
    return Number.isFinite(at) && at >= run.startedAt
  })
}

/**
 * Bounds reply inspection to recent events from the hand-off's snapshot. Turn-start lookup may reach farther back
 * within the same hand-off; a final message outside this window leaves completion unproven.
 */
const TAIL_EVENTS = 400

/** The result of one bounded read of a conversation's state. */
export interface Probed {
  readonly state: WatchObservation['state']
  /** Whether shell jobs of its own outlive the turn, which counts as still running. */
  readonly activeBackground?: boolean
  /** Epoch ms of the newest committed event, when one was seen. */
  readonly lastActivity?: number
  /** Text of the final assistant message of the completed current turn, empty when completion is unproven. */
  readonly answer?: string
  /** Actual DSH turn ordinal backing `answer`; never inferred from a hand-off boundary. */
  readonly turn?: number
  readonly turnCompleted?: boolean
  /** A turn of this hand-off closed without completing, with whatever it left; see `abandonedWorkerTurn`. */
  readonly abandoned?: AbandonedWorkerTurn
  readonly detail?: string
}

/** What the wiring needs to observe, message and notify. All three are already built when the Runtime starts. */
export interface WatchHostDeps {
  readonly context: Context
  readonly store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>
  readonly settings: () => Settings
  /** The one path a message takes into a conversation, idempotent per request id. */
  prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer'): Promise<void>
  /** A durable notice for the Router that owns the run; it waits in the queue while that Router is stopped. */
  notify(routerId: string, name: string, value: Record<string, unknown>, summary: string): void
  /** A ticket's Assignment, ended as failed with this reason. Absent for an ordinary conversation. */
  failTicket?(run: WatchRun, reason: string): void
  stopped(): boolean
  closing(): boolean
  now?: () => number
}

/**
 * Reads one conversation's state from the host, within `timeoutMs`.
 *
 * Distinguishes the four states by what the host itself says, never by absence of evidence:
 * - `missing` — the controller answered with `session/not-found`.
 * - `running` — the live agent's status, or background work of its own still in flight.
 * - `idle` — the agent is known and is not running.
 * - `unknown` — any other failure, and any timeout.
 */
export async function probeAgent(deps: Pick<WatchHostDeps, 'context'>, run: WatchRun, timeoutMs: number): Promise<Probed> {
  const ctx = deps.context
  let timer: ReturnType<typeof setTimeout> | undefined
  // The timeout resolves with its own tag rather than a fabricated observation, so the two outcomes of the race stay
  // distinguishable by type: a real host answer can never be mistaken for "the host did not answer".
  const timeout = new Promise<{ timedOut: true }>(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, timeoutMs))
  })
  try {
    const raced = await Promise.race([
      ctx.sessionController.resolveAgent(run.sessionId as SessionId).then(resolved => ({ timedOut: false as const, resolved })),
      timeout,
    ])
    if (raced.timedOut) return { state: 'unknown', detail: 'the host did not answer in time' }
    const resolved = raced.resolved
    if ('error' in resolved) {
      const code = (resolved.error as { code?: unknown }).code
      return {
        // Only the host's own "no such Session" is `missing`; every other refusal is a host that could not answer.
        state: code === 'session/not-found' ? 'missing' : 'unknown',
        detail: typeof code === 'string' ? code : String(resolved.error),
      }
    }
    const agent = resolved.agent as Agent
    if (agent.status !== 'running' && agent.status !== 'idle') return { state: 'unknown', detail: 'the host returned an invalid agent status' }
    const seen = tailOf(agent, run)
    // A queued hand-off has not entered its turn yet. Leave it alone just like a live turn or shell job.
    const queued = (agent.inbox?.nextTurn.length ?? 0) > 0 || (agent.inbox?.nextStep.length ?? 0) > 0
    const background = backgroundOf(ctx, agent)
    const busy = agent.status === 'running' || queued || background
    return {
      state: busy ? 'running' : 'idle',
      ...background ? { activeBackground: true } : {},
      ...seen.lastActivity === undefined ? {} : { lastActivity: seen.lastActivity },
      answer: busy ? '' : seen.answer,
      ...!busy && seen.turn !== undefined ? { turn: seen.turn } : {},
      turnCompleted: !busy && seen.turnCompleted,
      // A closed turn stays evidence while the worker is busy again: an abandoned hand-off must not need a window in
      // which the conversation happens to look idle before the Router hears about it.
      ...seen.abandoned === undefined ? {} : { abandoned: seen.abandoned },
    }
  } catch (error) {
    // A thrown resolution is a host that could not answer, which is `unknown` and never `missing`.
    return { state: 'unknown', detail: String(error).slice(0, 200) }
  } finally { clearTimeout(timer) }
}

export interface CompletedWorkerTurn { turn: number; answer: string }
/**
 * The newest turn that had already finished when `from` was reached, or -1 when none had.
 *
 * A hand-off registers this as its baseline: everything up to it was delivered by whoever watched it then, so only a
 * later turn can be a completion copy of this hand-off.
 */
export function lastCompletedTurn(events: readonly SessionEvent[], from = events.length): number {
  const limit = Number.isSafeInteger(from) ? Math.min(Math.max(from, 0), events.length) : events.length
  for (let index = limit - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'turn/end' && event.data.reason.kind === 'completed') return event.data.turn
  }
  return -1
}
/**
 * The last plain-text assistant reply bounded by this hand-off and a matching completed DSH turn.
 *
 * A plain assistant reply is not a result on its own. It counts only when all of this holds: the turn that carries it
 * began at or after `from` (or consumed the exact steered input after `from`), ended with `reason.kind === 'completed'`, the reply is the
 * turn's final `assistant/message`, it is not `interrupted`, it carries no tool-call block, and its text is non-empty.
 * `meaningfulWorkerAnswer` then rejects a reply that only announces future work. Everything else — a reply to a later
 * question, a turn that opened before the boundary, an interrupted turn, "I'll start now" — leaves completion unproven.
 * Unproven is *no evidence*, so the watchdog may ask for status; it must never read it as proof of a stall, which is why
 * a run that stays here is retired rather than re-announced when a new deployment takes over.
 */
export function completedWorkerTurn(events: readonly SessionEvent[], from: number, dispatched?: string): CompletedWorkerTurn | undefined {
  if (!Number.isSafeInteger(from) || from < 0 || from > events.length) throw new Error('The session snapshot cannot prove the hand-off boundary')
  let start = events.length - 1
  const floor = dispatched ? 0 : from
  while (start >= floor && events[start]!.type !== 'turn/start') start--
  const opened = start >= floor ? events[start] : undefined
  if (opened?.type !== 'turn/start' || opened.seq !== start || !Number.isSafeInteger(opened.data.turn) || opened.data.turn < 0) return undefined
  // A next-step hand-off joins an open turn. Never attribute an unrelated turn to an unread message.
  if (dispatched) {
    const index = events.findLastIndex(event => event.type === 'user/message' && event.data.id === dispatched)
    if (index < from || index <= start) return undefined
    from = index
  }
  const turn = opened.data.turn
  const first = Math.max(from, events.length - TAIL_EVENTS)
  const tail = events.slice(first)
  for (let index = 0; index < tail.length; index++) {
    if (tail[index]!.seq !== first + index) throw new Error('The session snapshot has a discontinuous seq')
  }
  let message: SessionEvent<'assistant/message'> | undefined
  let ended = false
  for (const event of tail) {
    if (event.seq <= opened.seq) continue
    if (event.type === 'assistant/message') {
      message = event.data.turn === turn ? event : undefined
      ended = false
    } else if (event.type === 'turn/end') {
      ended = event.data.turn === turn && event.data.reason.kind === 'completed' && message !== undefined
    } else if (event.type === 'user/message' || event.type === 'step/start' || event.type === 'assistant/attempt'
      || event.type === 'tool/call' || event.type === 'tool/result') {
      message = undefined
      ended = false
    }
  }
  if (!ended || !message || message.data.interrupted || message.data.message.content.some(block => block.type === 'tool-call')) return undefined
  const answer = message.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  return answer ? { turn, answer } : undefined
}

/**
 * The newest turn that had already closed without completing, and whatever it left behind.
 *
 * A turn whose end reason is not `completed` can never satisfy `completedWorkerTurn`, so a hand-off cut short by an
 * abort, a block or a token ceiling has no way to speak again: the watchdog holds such a conversation blind and the run
 * it registered sits at "tracking" for the rest of its life. This is the evidence that closes that gap without touching
 * the hold that keeps the watchdog from resuming the worker.
 *
 * Attribution follows the same proof a completion copy needs — the turn must carry this hand-off's boundary, whether it
 * is a turn this hand-off opened or the open turn its steered input joined — and the answer may be empty, because dying
 * mid-tool is exactly the case where the Router must still hear that the hand-off ended. `superseded` says the
 * conversation has since opened another turn: the hand-off is past its own turn and what happens next belongs to a
 * newer hand-off, so an absence-of-report notice would only add noise.
 */
export function abandonedWorkerTurn(events: readonly SessionEvent[], from: number, dispatched?: string): AbandonedWorkerTurn | undefined {
  if (!Number.isSafeInteger(from) || from < 0 || from > events.length) throw new Error('The session snapshot cannot prove the hand-off boundary')
  // This hand-off's own turn, not the newest one: a turn that later completed belongs to the completion copy.
  let start = -1
  if (dispatched) {
    const consumed = events.findLastIndex(event => event.type === 'user/message' && event.data.id === dispatched)
    if (consumed < from) return undefined
    start = consumed
    while (start >= 0) {
      const event = events[start]
      if (event?.type === 'turn/start' && Number.isSafeInteger(event.data.turn)) break
      start--
    }
  } else {
    start = events.findIndex((event, index) => index >= from && event.type === 'turn/start' && Number.isSafeInteger(event.data.turn))
  }
  const opened = start >= 0 ? events[start] : undefined
  if (opened?.type !== 'turn/start' || opened.seq !== start || !Number.isSafeInteger(opened.data.turn) || opened.data.turn < 0) return undefined
  const turn = opened.data.turn
  const end = events.findIndex(event => event.type === 'turn/end' && event.data.turn === turn && event.seq > start)
  // No closer yet: the hand-off's turn is live work, and nothing may be concluded about it.
  if (end < 0) return undefined
  const closed = events[end]
  // A misplaced ordinal means this is not the canonical log; "no evidence" is the honest answer, not a verdict.
  if (closed?.type !== 'turn/end' || closed.seq !== end || closed.data.reason.kind === 'completed') return undefined
  const first = Math.max(start + 1, end - TAIL_EVENTS)
  const tail = events.slice(first, end)
  for (let index = 0; index < tail.length; index++) {
    if (tail[index]!.seq !== first + index) throw new Error('The session snapshot has a discontinuous seq')
  }
  let message: SessionEvent<'assistant/message'> | undefined
  for (const event of tail) {
    if (event.type === 'assistant/message') message = event.data.turn === turn ? event : undefined
    else if (event.type === 'user/message' || event.type === 'step/start' || event.type === 'assistant/attempt'
      || event.type === 'tool/call' || event.type === 'tool/result') message = undefined
  }
  const answer = message !== undefined && !message.data.interrupted
    && !message.data.message.content.some(block => block.type === 'tool-call')
    ? message.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
  return { turn, answer, reason: String(closed.data.reason.kind),
    superseded: events.slice(end + 1).some(event => event.type === 'turn/start') }
}

/** A bounded read of this hand-off's abandoned turn from a snapshot this process already holds. */
export function abandonedEvidenceOf(agent: Agent | undefined, run: WatchRun): AbandonedWorkerTurn | undefined {
  if (agent === undefined) return undefined
  try { return abandonedWorkerTurn(agent.session.snapshotEvents(), run.from, run.expectsAnswer ? run.messageId : undefined) }
  catch { return undefined }
}

/** A single immutable snapshot binds the reply, its turn boundaries and activity to this hand-off's seq. */
function tailOf(agent: Agent, run: WatchRun): { lastActivity?: number; answer: string; turn?: number; turnCompleted: boolean;
  abandoned?: AbandonedWorkerTurn } {
  const events = agent.session.snapshotEvents()
  if (!Number.isSafeInteger(run.from) || run.from < 0 || run.from > events.length)
    throw new Error('The session snapshot cannot prove the hand-off boundary')
  const first = Math.max(run.from, events.length - TAIL_EVENTS)
  const tail = events.slice(first)
  // Session seq is the zero-based log offset. Reject a partial or replaced snapshot instead of borrowing its history.
  for (let index = 0; index < tail.length; index++) {
    if (tail[index]!.seq !== first + index) throw new Error('The session snapshot has a discontinuous seq')
  }
  const last = tail.at(-1)
  const lastActivity = typeof last?.time === 'number' && Number.isFinite(last.time) ? last.time : undefined
  const completed = completedWorkerTurn(events, run.from, run.expectsAnswer ? run.messageId : undefined)
  const abandoned = abandonedWorkerTurn(events, run.from, run.expectsAnswer ? run.messageId : undefined)
  return { ...lastActivity === undefined ? {} : { lastActivity }, answer: completed?.answer ?? '',
    ...completed === undefined ? {} : { turn: completed.turn }, turnCompleted: completed !== undefined,
    ...abandoned === undefined ? {} : { abandoned } }
}

/** A failed read is unknown, not an idle worker. An absent optional jobs service means there are no shell jobs. */
export function backgroundOf(ctx: Context, agent: Agent): boolean {
  // jobs is optional: a Cordis service property throws when this plugin did not inject it.
  const jobs = (typeof ctx.get === 'function' ? ctx.get('jobs') : (ctx as unknown as { jobs?: unknown }).jobs) as
    { list(caller: string): readonly { status?: string }[] } | undefined
  return jobs?.list(agent.id).some(job => job.status === 'running' || job.status === 'stopping') ?? false
}
/** Both completion observers refuse queued input and background work through the same optional-service lookup. */
export function workerIsBusy(ctx: Context, agent: Agent): boolean {
  return agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0 || backgroundOf(ctx, agent)
}

/**
 * The thresholds in force, derived from the settings the deployment already has plus the watchdog's own defaults.
 *
 * The three durations that matter operationally are configurable where an operator already looks — the Executor
 * settings — so nobody has to edit a source file to change a threshold. The two that only bound a probe's own
 * cost are not: a host that cannot answer in ten seconds has a different problem.
 */
export function watchOptions(settings: Settings): WatchOptions {
  const watch = settings.watch
  return {
    ...WATCH_FALLBACKS,
    ...PATROL_ALIGNMENT,
    idleGraceMs: watch.idleGraceMinutes * 60_000,
    quietMs: watch.quietMinutes * 60_000,
  }
}

/** The thresholds that follow the patrol's own, so one operator setting moves both. */
const PATROL_ALIGNMENT = { quietMs: PATROL_DEFAULTS.stallMs }
/** Bounds not exposed as settings, because they describe the probe's own cost rather than the work's patience. */
const WATCH_FALLBACKS = { intervalMs: 15_000, probeTimeoutMs: 10_000, responseMs: 60_000, maxRecoveries: 1 } as const

/**
 * A watched run as the Router reads it in a notice: who stopped, where, and which Ticket it was for.
 *
 * A plain field list rather than the internal record, so a notice never carries the watchdog's own bookkeeping (attempt
 * counters, pending intents) into a model's context.
 */
export function watchedRun(run: WatchRun): Record<string, unknown> {
  return { watch: run.id, session: run.sessionId, title: run.title, ...run.ticketId === undefined ? {} : { ticket_id: run.ticketId },
    ...run.assignmentId === undefined ? {} : { assignment_id: run.assignmentId }, handed_at: new Date(run.startedAt).toISOString() }
}
