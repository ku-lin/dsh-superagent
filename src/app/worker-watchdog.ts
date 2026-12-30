/** Durable, independent supervision of worker runs; no worker is interrupted by this component. */
import { family, type Key } from '../kv.ts'
import type { Store } from './store.ts'
import { meaningfulWorkerAnswer } from './worker-completion.ts'

export interface WatchOptions {
  intervalMs: number
  idleGraceMs: number
  quietMs: number
  probeTimeoutMs: number
  responseMs: number
  maxRecoveries: number
}
export const WATCH_DEFAULTS: WatchOptions = {
  intervalMs: 15_000, idleGraceMs: 30_000, quietMs: 20 * 60_000,
  probeTimeoutMs: 10_000, responseMs: 60_000, maxRecoveries: 1,
}
export interface WatchRun {
  id: string; sessionId: string; routerId: string; title: string; from: number; startedAt: number
  ticketId?: string; assignmentId?: string
  /**
   * The newest turn that had already finished when this hand-off was registered; a completion copy is only for a turn
   * after it. Absent on records written before the baseline existed, whose first observed turn is treated as history.
   */
  baselineTurn?: number
  /** The actual dispatched inbox message, used to distinguish queued hand-offs from consumed work. */
  messageId?: string
  /**
   * Whether the Router is actually waiting for an answer. A message whose answer came back inline, or a note that asks
   * nothing of the worker, has no answer that could be late — watching it would manufacture a stall out of a question
   * nobody asked. Absent means yes: a hand-off registered by a caller that did not think about it is one that expects one.
   */
  expectsAnswer?: boolean
}
export interface WatchObservation {
  state: 'running' | 'idle' | 'missing' | 'unknown'
  activeBackground?: boolean; lastActivity?: number; answer?: string; reported?: boolean
  /** The answer belongs to a completed turn after this run's hand-off boundary, proven by the host's session log. */
  turnCompleted?: boolean
  /** The proven completed turn ordinal, required to send a deduplicated completion copy. */
  turn?: number
  /**
   * A turn of this hand-off closed without completing, with whatever it left on the conversation.
   *
   * This is the other half of the completion evidence: a turn that ends aborted, blocked or over its token ceiling can
   * never produce a completion copy, so without it the Router is left waiting for an answer that will not come and the
   * run is never retired. Observing it sends the Router one message and retires the hand-off; it never resumes the
   * worker, which is what the host's terminal hold is for.
   */
  abandoned?: AbandonedWorkerTurn
}
/** What a host proves about a turn that closed without completing, as read from the committed session log. */
export interface AbandonedWorkerTurn {
  /** The DSH turn ordinal that closed with a reason other than `completed`. */
  turn: number
  /** Its final plain assistant text, empty when the turn died before writing one. */
  answer: string
  /** The end reason exactly as the log recorded it. */
  reason: string
  /** Whether the conversation has already opened a later turn, so this hand-off is past its own. */
  superseded: boolean
}
export interface WatchHost {
  store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>
  observe(run: WatchRun): Promise<WatchObservation>
  /** Must deduplicate this stable message ID, including retries after an ambiguous delivery failure. */
  send(run: WatchRun, id: string, text: string): Promise<void>
  /** Synchronously enqueue a durable notice in this store's current transaction; must not perform external IO. */
  notify(run: WatchRun, id: string, text: string): void
  /** Record an evidenced ordinary worker completion, regardless of whether its separate Router copy is enabled. */
  complete?(run: WatchRun, turn: number, report: string): void
  /**
   * Hand the Router the outcome of a turn that ended without completing: its partial report, or the plain fact that the
   * hand-off ended with nothing to report. `announced` is whether this deployment witnessed the ending, so a restart
   * inherits old abandoned runs without re-announcing them.
   */
  abandon?(run: WatchRun, evidence: AbandonedWorkerTurn, announced: boolean): void
  /** Synchronously persist terminal assignment failure in the current transaction. */
  fail?(run: WatchRun, reason: string): void
  stopped(): boolean
  closing(): boolean
  now?: () => number
}
export type WatchState = 'tracking' | 'probing' | 'recovering' | 'stalled' | 'completed' | 'failed'
type Send = { id: string; text: string; kind: 'probe' | 'resume'; attempts: number; error?: string }
export interface WatchRecord {
  run: WatchRun
  state: WatchState
  recoveries: number
  history: { at: number; state: WatchState; reason: string }[]
  idleSince?: number
  missingSince?: number
  lastActivity: number
  quietNotified?: boolean
  /** When the last watchdog message reached the worker, kept for evidence. */
  responseAt?: number
  /** A watchdog message is outstanding: the response window runs while the worker is *seen* idle, never while blind. */
  awaitingAnswer?: boolean
  /** Idle time accumulated since that message; only passes that actually saw the worker idle contribute. */
  idleAfterSendMs?: number
  /** The previous pass saw this run idle with an intervention outstanding, so this pass may add its gap. */
  idleAwaiting?: boolean
  /** When this run was last observed at all; a gap is only credited between two consecutive idle sightings. */
  seenAt?: number
  pending?: Send
  /**
   * The `idleSince` whose status request was already announced: one idle interval speaks once, however many passes,
   * restarts or delivery retries follow it. A new interval has its own `idleSince`, so it may speak again.
   */
  announcedIdleAt?: number
  /**
   * A notice this pass decided and has not handed over yet. It is persisted with the state that produced it, and is
   * only flushed once a fresh read still sees the worker idle, so an alert never describes a worker that moved on.
   */
  alert?: { id: string; text: string; interval: number }
  /**
   * Inherited from an earlier deployment: this process may finish an intent that was already in flight, but it never
   * announces a stall it did not witness. Set once, by the first pass that sees such a record.
   */
  historical?: true
}
const records = family<WatchRecord>('worker-watch:')
const terminal = (state: WatchState) => state === 'completed' || state === 'failed'

/**
 * Persists observations, incident transitions and outgoing intents per run.
 *
 * Every decision is taken on what a probe actually saw, and two rules keep absent evidence from becoming a verdict:
 * `unknown` neither starts nor concludes a sighting, and the post-message response window accumulates only idle time
 * witnessed at both ends — a worker the watchdog could not see is not a worker that stayed idle.
 *
 * Reads and writes are transactional and re-read before they land, so several instances over one store (a restart
 * overlapping its predecessor) agree on which run is terminal. One instance serves one host and serializes everything:
 * concurrent `run()` calls share the same pass, and the timer and a caller never interleave two passes.
 *
 * Two limits are deliberate. An async `send` is at-least-once — the intent is persisted first and retried with the same
 * stable ID, so a host must deduplicate it — and a pass never overlaps its own send. An unresolved `observe` is bounded
 * by `probeTimeoutMs` but cannot be cancelled through this API; its late result is discarded.
 *
 * A restart is not a reason to speak. Every record this process did not create was watched, decided and announced by
 * the deployment that did, so the first pass that sees one marks it `historical`: it may finish the intent already in
 * flight, and it never announces a stall again. Without that baseline, each restart re-reads days-old hand-offs as
 * freshly idle and hands the Router the same stall under its original `handed_at` — history, replayed.
 * @module dsh-superagent/src/app/worker-watchdog
 */
export class WorkerWatchdog {
  private timer?: ReturnType<typeof setTimeout>
  private running?: Promise<void>
  private disposed = false
  private started = false
  private readonly now: () => number
  /** The instant this deployment took over: a record handed over earlier is inherited history, not news. */
  private readonly baseline: number
  constructor(private readonly host: WatchHost, private readonly options: () => WatchOptions = () => WATCH_DEFAULTS) {
    this.now = host.now ?? (() => Date.now())
    this.baseline = this.now()
  }

  /**
   * Registers a run for supervision, in the caller's transaction when there is one, so a launch and its watch commit
   * together. A second call for the same ID keeps the original record, including everything the watchdog learned.
   */
  track(run: WatchRun): void {
    this.host.store.atomic(() => {
      if (this.host.store.get(records(run.id))) return
      this.host.store.set(records(run.id), { run: { ...run }, state: 'tracking', recoveries: 0,
        lastActivity: run.startedAt, history: [{ at: this.now(), state: 'tracking', reason: 'Run registered' }] })
    })
  }

  /** Detached durable snapshots in key order, including terminal runs and all incident history. */
  list(): WatchRecord[] {
    return this.host.store.keys(records.prefix).sort().flatMap(name => {
      const record = this.host.store.get(name as Key<WatchRecord>)
      return record ? [{ ...record, run: { ...record.run }, history: record.history.map(item => ({ ...item })),
        pending: record.pending && { ...record.pending } }] : []
    })
  }

  /** Recheck at delivery time: an operator may have retired this run during an async lookup. */
  active(id: string): boolean {
    const record = this.host.store.get(records(id))
    return !!record && !terminal(record.state)
  }

  /** Retire a hand-off after an inline answer or an explicit operator action. */
  complete(id: string, reason = 'Completed answer returned inline to the dispatching Router'): void {
    this.host.store.atomic(() => {
      const record = this.host.store.get(records(id))
      if (!record || terminal(record.state)) return
      delete record.pending
      delete record.awaitingAnswer
      this.transition(record, 'completed', reason)
      this.host.store.set(records(id), record)
    })
  }

  /** A completed turn the host proved, with a safe ordinal and a report that is a result rather than a promise of work. */
  private evidencedCompletion(observation: WatchObservation): boolean {
    return observation.turnCompleted === true && Number.isSafeInteger(observation.turn) && observation.turn! >= 0
      && meaningfulWorkerAnswer(observation.answer)
  }
  /**
   * Send the completion copy for a turn this deployment actually watched finish.
   *
   * A turn that had already ended when the hand-off was registered was delivered by whoever watched it then, and the
   * copy ledger did not exist for it: re-sending it would replay history on every restart. A record written before the
   * baseline existed therefore adopts its first observed turn as the baseline instead of announcing it.
   */
  private completeCopy(record: WatchRecord, observation: WatchObservation): void {
    const turn = observation.turn!
    if (record.run.baselineTurn === undefined) {
      record.run.baselineTurn = turn
      return
    }
    if (turn <= record.run.baselineTurn) return
    this.host.complete?.(record.run, turn, observation.answer!.trim())
  }
  /**
   * Retire a hand-off whose turn ended without completing, after handing its outcome to the Router once.
   *
   * Three gates keep this from becoming a new source of noise. Only a non-ticket run speaks: a ticket's Assignment
   * report is the executor's own authority, and its failures already travel that way. A hand-off that expects no answer
   * is retired quietly, because nobody is waiting to be told. And the turn must be newer than the hand-off's baseline,
   * exactly like a completion copy — a record that inherits an abandoned turn from an earlier deployment closes it
   * instead of re-announcing it. Retiring is the point: the terminal hold keeps such a conversation blind, so the only
   * thing a live record could still do here is outlive its own hand-off.
   */
  private abandon(record: WatchRecord, evidence: AbandonedWorkerTurn): void {
    delete record.pending
    delete record.awaitingAnswer
    delete record.idleAfterSendMs
    delete record.idleAwaiting
    delete record.announcedIdleAt
    delete record.alert
    const speakable = record.run.baselineTurn !== undefined && evidence.turn > record.run.baselineTurn
      && record.run.ticketId === undefined && record.run.expectsAnswer !== false
    if (speakable) this.host.abandon?.(record.run, evidence, !record.historical)
    if (record.run.baselineTurn === undefined) record.run.baselineTurn = evidence.turn
    this.transition(record, 'completed', speakable
      ? `Worker turn ${evidence.turn} ended (${evidence.reason}) without completing; its outcome was handed to the Router`
      : `Worker turn ${evidence.turn} ended (${evidence.reason}) before this hand-off could report it`)
  }

  /** Start periodic passes once; the interval is re-read before each pass, so a settings change applies without a restart. */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.arm()
  }
  private arm(): void {
    if (!this.started || this.disposed || this.host.closing()) return
    const delay = Math.min(2 ** 31 - 1, Math.max(1, this.options().intervalMs))
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.run().catch(() => { /* Nothing was half-recorded; the next timer clears the backlog. */ }).finally(() => this.arm())
    }, delay)
    this.timer.unref?.()
  }

  /** Stop scheduling and await the current bounded pass, including a send already in flight, so a shutdown closes the store under nobody. */
  async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.timer)
    this.timer = undefined
    await this.running?.catch(() => { /* A pass that threw recorded nothing; shutdown must not rethrow it. */ })
  }

  /** Exactly one pass in flight, however many callers ask: a second caller waits for the one already running. */
  run(): Promise<void> {
    if (this.running) return this.running
    if (this.held()) return Promise.resolve()
    this.running = this.pass().finally(() => { this.running = undefined })
    return this.running
  }
  private held(): boolean { return this.disposed || this.host.stopped() || this.host.closing() }

  private async observe(run: WatchRun, timeout: number): Promise<WatchObservation> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // The call is made now, not in a later microtask, so a pass has one observation in flight per run from its start.
      const pending = this.host.observe(run)
      return await Promise.race([
        pending,
        new Promise<WatchObservation>(resolve => { timer = setTimeout(() => resolve({ state: 'unknown' }), Math.max(1, timeout)) }),
      ])
    } catch { return { state: 'unknown' } }
    finally { clearTimeout(timer) }
  }
  private transition(record: WatchRecord, state: WatchState, reason: string): void {
    record.state = state
    record.history.push({ at: this.now(), state, reason })
  }
  private notice(record: WatchRecord, suffix: string, text: string): void {
    this.host.notify(record.run, `worker-watch:${record.run.id}:${suffix}`, text)
  }
  private failure(record: WatchRecord, reason: string): void {
    delete record.pending
    delete record.awaitingAnswer
    delete record.idleAfterSendMs
    delete record.idleAwaiting
    this.transition(record, 'failed', reason)
    this.host.fail?.(record.run, reason)
    this.notice(record, 'failed', `${record.run.title}: ${reason}`)
  }
  /**
   * Credit idle time that both ends of the gap actually observed: the previous pass saw this run idle, so the interval
   * since then was idle too. Blinding the worker for a while therefore cannot run the response window down, which is
   * what keeps an `unknown` pass from becoming evidence of a stall.
   */
  private creditIdle(record: WatchRecord, now: number): void {
    if (!record.idleAwaiting || record.seenAt === undefined) return
    record.idleAfterSendMs = (record.idleAfterSendMs ?? 0) + Math.max(0, now - record.seenAt)
  }
  private async pass(): Promise<void> {
    const options = this.options()
    for (const entry of this.list()) {
      if (this.held()) return
      if (terminal(entry.state)) continue
      const observation = await this.observe(entry.run, options.probeTimeoutMs)
      if (this.held()) return
      const now = this.now()
      this.host.store.atomic(() => {
        const record = this.host.store.get(records(entry.run.id))
        if (!record || terminal(record.state)) return
        // An inherited hand-off belongs to the deployment that watched it: it is never probed, resumed, announced or
        // failed again, because replaying it is the defect this guards. It may still be *closed* by a completed turn —
        // that is how a restart adopts the history it inherited — and an intent already in flight is finished, since a
        // message the previous deployment decided to send is work, not history.
        if (record.run.startedAt < this.baseline && !record.historical) {
          record.historical = true
          // Persisted on its own, because the common case below returns before the record is written again: the flag is
          // the only trace that this deployment saw the record and refused to re-announce it.
          this.host.store.set(records(record.run.id), record)
        }
        const inFlight = record.pending !== undefined || record.awaitingAnswer === true
        const closed = observation.state === 'idle' && (observation.reported
          || (!record.run.ticketId && this.evidencedCompletion(observation)))
        // A turn that closed incomplete outranks every other reading of this pass, because it asks for nothing: no
        // probe, no resume, no alert — only the one message its Router would otherwise wait forever for. A completed
        // turn still wins, since a later turn that answered is a better report than an abandoned one.
        const abandoned = observation.abandoned
        if (record.historical && !inFlight && !closed && abandoned === undefined) return
        if (abandoned !== undefined && !closed) this.abandon(record, abandoned)
        // An answer cannot close a live turn, a queued hand-off or background work.
        else if (observation.state === 'running' || observation.activeBackground) {
          // A busy worker is left alone whatever messages are outstanding: it may be reading the last one right now.
          delete record.idleSince
          delete record.missingSince
          // Work pauses the response clock; it must not erase an unanswered intervention or its persisted budget.
          delete record.idleAwaiting
          // The idle interval that spoke is over, so the next one may speak again.
          delete record.announcedIdleAt
          if (record.state !== 'tracking') this.transition(record, 'tracking', 'Worker is active; no intervention')
          if (Number.isFinite(observation.lastActivity)) record.lastActivity = Math.max(record.lastActivity, Math.min(now, observation.lastActivity!))
          if (!record.quietNotified && now - record.lastActivity >= options.quietMs) {
            record.quietNotified = true
            this.notice(record, 'quiet', `${record.run.title}: worker remains active but has been quiet; progress is uncertain. No recovery was attempted.`)
          }
          record.seenAt = now
        } else if (closed) {
          // What counts as a result, and what does not.
          //
          // `reported` is the host's own completion report; the production probe never sets it, so a plain assistant
          // reply closes this run only through `evidencedCompletion`: the final text of a *completed* DSH turn that
          // began at or after the hand-off boundary, carrying no tool-call block, not interrupted, non-empty, and not a
          // promise of future work (`meaningfulWorkerAnswer`). A reply to some later question, a turn that opened
          // before the boundary, an interrupted turn, and "I'll start now" are all NOT results. That is why a live,
          // chatty worker can honestly sit at "no result" — which is exactly why "no result" must never be turned into
          // an alert about a hand-off from days ago.
          delete record.pending
          delete record.awaitingAnswer
          delete record.idleAfterSendMs
          delete record.idleAwaiting
          delete record.announcedIdleAt
          delete record.alert
          this.transition(record, 'completed', 'Worker supplied a completed-turn answer or completion report')
          if (!record.run.ticketId && this.evidencedCompletion(observation)) this.completeCopy(record, observation)
          record.seenAt = now
        } else if (observation.state === 'missing') {
          delete record.idleSince
          delete record.announcedIdleAt
          delete record.pending
          delete record.awaitingAnswer
          delete record.idleAfterSendMs
          delete record.idleAwaiting
          if (record.missingSince === undefined) {
            record.missingSince = now
            this.transition(record, 'probing', 'Worker session missing; awaiting a second observation')
            this.notice(record, `missing:${record.history.length}`, `${record.run.title}: worker session is missing; checking again before declaring failure.`)
          } else if (now - record.missingSince >= options.responseMs) this.failure(record, 'Worker session was confirmed missing twice')
          record.seenAt = now
        } else if (observation.state === 'unknown') {
          // Unknown confirms nothing: it neither starts a missing/idle sighting nor concludes one, and the pass is blind,
          // so no response-window time is credited to it.
          delete record.missingSince
          delete record.idleSince
          delete record.idleAwaiting
          delete record.announcedIdleAt
        } else {
          delete record.missingSince
          // A hand-off that asks for nothing has no answer to be late. Once the conversation is seen idle with no
          // outstanding message of ours, the watch has done its job: treating it as silent would invent a stall from a
          // message the Router never waited on.
          if (record.run.expectsAnswer === false && !record.pending && !record.awaitingAnswer) {
            record.seenAt = now
            this.transition(record, 'completed', 'Hand-off does not expect an answer; conversation is idle')
            this.host.store.set(records(record.run.id), record)
            return
          }
          record.idleSince ??= now
          if (record.pending) {
            // The intent is persisted and retried below; its response window starts only once delivery succeeds.
          } else if (record.awaitingAnswer) {
            this.creditIdle(record, now)
            if ((record.idleAfterSendMs ?? 0) >= options.responseMs) {
              const window = Math.round((record.idleAfterSendMs ?? 0) / 1000)
              record.awaitingAnswer = false
              delete record.idleAfterSendMs
              delete record.idleAwaiting
              if (record.recoveries >= options.maxRecoveries) {
                this.transition(record, 'stalled', `Worker idle ${window}s after a watchdog message with no result; recovery budget spent`)
                this.failure(record, 'Watchdog recovery budget exhausted')
              } else {
                this.transition(record, 'stalled', `Worker idle ${window}s after a watchdog message with no result`)
                // Decided now, handed over only if a fresh read still finds the worker idle (see `flushAlert`).
                if (!record.historical) record.alert = { id: `worker-watch:${record.run.id}:stalled:${record.recoveries}`,
                  text: `${record.run.title}: worker is stalled after an unanswered watchdog message.`, interval: record.idleSince ?? now }
                record.recoveries++
                record.pending = { kind: 'resume', attempts: 0, id: `worker-watch:${record.run.id}:resume:${record.recoveries}`,
                  text: `Resume your original assignment${record.run.assignmentId ? ` ${record.run.assignmentId}` : ''} for ${record.run.title}. Continue from the existing work and report the actual result. Do not start a different assignment.` }
              }
            } else record.idleAwaiting = true
          } else if (now - record.idleSince >= options.idleGraceMs) {
            this.transition(record, 'probing', 'Worker idle without an answer beyond grace')
            // One idle interval speaks once. The marker names the interval, so a later pass over the same stretch of
            // silence — including one that follows a restart, a replayed hand-off or a delivery retry — adds nothing.
            if (!record.historical && record.announcedIdleAt !== record.idleSince) {
              record.announcedIdleAt = record.idleSince
              record.alert = { id: `worker-watch:${record.run.id}:idle:${record.history.length}`,
                text: `${record.run.title}: worker is idle without a result; requesting status first.`, interval: record.idleSince }
            }
            record.pending = { kind: 'probe', attempts: 0, id: `worker-watch:${record.run.id}:probe:${record.history.length}`,
              text: 'Status only: report the current status of your original assignment, any completed result, and any blocker. This message does not authorize resuming or starting work.' }
          }
          record.seenAt = now
        }
        this.host.store.set(records(record.run.id), record)
      })
      // A decided notice is handed over only after the conversation is read again, and that same read decides the send:
      // a worker that resumed in between receives neither the alert nor the message it would have answered.
      const fresh = await this.flushAlert(entry.run.id, options)
      const latest = fresh ?? observation
      if (latest.state === 'idle' && !latest.activeBackground && !this.held()) await this.deliver(entry.run.id)
    }
  }
  /**
   * Hand over a decided notice only after reading the conversation again, and return that read.
   *
   * The observation that produced an alert is already a pass old when the message leaves, and the Router must not be
   * told that a worker is stalled while that worker is running — the failure this exists for is a worker that answered
   * within seconds of an alert about a hand-off from days ago. A dropped notice leaves a line in the history, so the
   * decision stays auditable instead of vanishing; a notice that survives is enqueued in the same transaction that
   * clears it, exactly like every other notice this component sends.
   */
  private async flushAlert(id: string, options: WatchOptions): Promise<WatchObservation | undefined> {
    const decided = this.host.store.get(records(id))
    const alert = decided?.alert
    if (!decided || !alert || terminal(decided.state) || this.held()) return undefined
    // An inherited record never announces: its alert was decided by a deployment that is gone.
    const fresh = decided.historical ? undefined : await this.observe(decided.run, options.probeTimeoutMs)
    if (this.held()) return undefined
    const idle = fresh !== undefined && fresh.state === 'idle' && !fresh.activeBackground
    this.host.store.atomic(() => {
      const current = this.host.store.get(records(id))
      if (!current?.alert || current.alert.id !== alert.id || terminal(current.state)) return
      delete current.alert
      if (!idle) {
        current.history.push({ at: this.now(), state: current.state, reason: fresh === undefined
          ? 'Notice dropped: the hand-off was inherited from an earlier deployment'
          : 'Notice dropped: the worker was running again when the notice was about to be sent' })
      } else this.host.notify(current.run, alert.id, alert.text)
      this.host.store.set(records(id), current)
    })
    return fresh
  }
  private async deliver(id: string): Promise<void> {
    const record = this.host.store.get(records(id))
    const pending = record?.pending
    if (!record || !pending || terminal(record.state)) return
    // The attempt is recorded before the send, so a crash between the two leaves evidence rather than silence.
    this.host.store.atomic(() => {
      const current = this.host.store.get(records(id))
      if (!current?.pending || current.pending.id !== pending.id || terminal(current.state)) return
      current.pending.attempts++
      this.host.store.set(records(id), current)
    })
    try {
      await this.host.send(record.run, pending.id, pending.text)
    } catch (error) {
      // Re-read before recording the failure: a pass that observed a reply meanwhile may have completed the run.
      this.host.store.atomic(() => {
        const current = this.host.store.get(records(id))
        if (!current?.pending || current.pending.id !== pending.id) return
        current.pending.error = String(error)
        this.host.store.set(records(id), current)
      })
      return
    }
    this.host.store.atomic(() => {
      const current = this.host.store.get(records(id))
      // Only the intent this attempt carried is retired; a completed record must not be rewritten.
      if (!current || terminal(current.state) || current.pending?.id !== pending.id) return
      delete current.pending
      current.responseAt = this.now()
      // The response window starts at this observation, and only later passes that also see the worker idle extend it.
      current.awaitingAnswer = true
      current.idleAfterSendMs = 0
      current.idleAwaiting = true
      if (pending.kind === 'resume') this.transition(current, 'recovering', 'Original assignment resume message delivered')
      else if (current.state !== 'probing') current.state = 'probing'
      this.host.store.set(records(id), current)
    })
  }
}
