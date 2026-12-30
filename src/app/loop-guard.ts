/**
 * The loop guard: watches the Router's own conversation for circling, and breaks the loop when it is proven.
 *
 * `src/core/loop-watch.ts` decides *whether* the work is going in circles; this file is the part that acts, because a
 * verdict nobody acts on is just a log line. Two decisions live here and nowhere else:
 *
 * **Interrupt, then say what happened.** A loop is broken by stopping the running turn — a Router that is mid-spiral will
 * not read a message asking it to reconsider until the current turn ends, and by then it has usually repeated once more.
 * So the guard cancels first, then steers a directive that names the counted evidence ("you repeated X three times") and
 * states what not to do again. Naming the repeat is what makes the next attempt different rather than a variation.
 *
 * **Change the kind of move, not its phase.** The directive is a redirect, not a nudge: it asks for a different class of
 * action (a different file, a different command, a different decomposition) and, when the evidence shows the last several
 * attempts all failed the same way, it says so and asks for a different approach rather than a retry. When nothing is left
 * to try, the honest outcome is a blocked report, and the directive says that instead of inviting another lap.
 *
 * What this must not do: interrupt a healthy long turn. Every count is a count of *repeats*, so a Router doing eight
 * different things in a row never trips anything no matter how long it takes. A single retry is not a loop either — the
 * thresholds in `LOOP_DEFAULTS` are the line, and they are counts, not seconds.
 * @module dsh-superagent/src/app/loop-guard
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { detectLoop, LOOP_DEFAULTS, type LoopAction, type LoopOptions, type LoopReport } from '../core/loop-watch.ts'

/** What the guard needs from its host; the Router passes its own delivery and event plumbing. */
export interface LoopGuardHost {
  readonly context: Context
  /** Bounded progress reads already conclude their own turn; do not cancel it a second time. */
  readonly boundedProgress?: boolean
  /** Steer a directive into the Router's conversation without queueing a new turn behind the cancelled one. */
  steer(sessionId: string, text: string): Promise<boolean>
  /** Record the intervention durably, so a later reader can see why the Router changed course. */
  record(entry: LoopGuardEntry): void
  /** Optional durable intervention count, used across Runtime reconstruction. */
  spent?(sessionId: string): number
  /** Persist the consumed budget before delivery is attempted. */
  saveSpent?(sessionId: string, spent: number): void
}

/** One intervention, kept so the dashboard and the acceptance notes can show a real occurrence. */
export interface LoopGuardEntry {
  readonly sessionId: string
  readonly at: number
  readonly signal: string
  readonly count: number
  readonly threshold: number
  readonly subject: string
  /** The directive that was steered, verbatim, so what the Router was told is auditable. */
  readonly directive: string
  /** Whether the running turn was actually cancelled before steering. */
  readonly interrupted: boolean
}

/** How much of a failure text counts as "the same failure": its first line, trimmed, without volatile prefixes. */
export function stableFailure(text: string): string {
  const first = text.split('\n').map(line => line.trim()).find(line => line.length > 0) ?? ''
  // Strip the parts that change on every attempt: timestamps, durations, ports, ids, and absolute temp paths.
  return first
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.,+Z-]+/g, '<time>')
    .replace(/\b\d+(\.\d+)?\s*(ms|s|sec|seconds|m)\b/g, '<dur>')
    .replace(/\b\d{2,5}\b/g, '<n>')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s'"]*?(?:[\\/](?:tmp|Temp|temp)[^\s'"]*)/g, '<path>')
    .trim()
}

/**
 * Failures that mean the conversation itself is finished, not that an approach failed.
 *
 * A managed Router whose generation was replaced gets exactly this refusal on every tool it calls, from a guard in its own
 * decoration (`sessions.ts`) rather than from any work it did. Steering it is pointless — the Session is retired and the
 * successor is where the work continues — and doing so on a repeat would be this guard feeding the very dead end it exists to
 * break. So a trace that keeps producing this one identity is reported as a dispatched-elsewhere conclusion, never re-driven.
 */
const RETIRED_SESSION = /has been replaced by a refresh|continue in the new Session/i

/** Whether one stable failure identity says the conversation was retired rather than that the work failed. */
export function isRetiredSession(failure: string | undefined): boolean {
  return failure !== undefined && RETIRED_SESSION.test(failure)
}

/** The text of a tool result's content blocks, which many tools use to report a refusal instead of an `error` field. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(part => (part as { type?: string; text?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string'
      ? [(part as { text: string }).text] : [])
    .join('\n')
    .trim()
}

/**
 * A stable identity for one committed Session event.
 *
 * `Session.append` stamps every event with `seq`, and a `tool/call` additionally carries the `callId` its `tool/result`
 * quotes back. Both are the host's own identities, so the same record seen twice is recognised as one: a duplicate
 * subscription would otherwise make a single read look like progress and a single failure reach the threshold alone.
 * An event carrying neither keeps no identity, and is counted as it arrives rather than guessed at.
 */
function eventIdOf(event: { readonly type: string; readonly seq?: number; readonly data: unknown }): string | undefined {
  if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq)) return `seq:${event.seq}`
  // No structural fallback: absent an identity, treating one event as "the same" as another is a false claim, and a guess
  // that is wrong in the collapsing direction hides the very repetition this detector exists to find.
  return undefined
}

/**
 * Per-Session counters. Bounded on purpose: the last `window` actions plus a run length, never the whole log, because
 * this runs on every event of every Router turn and a detector that grows without limit becomes its own problem.
 */
export class SessionTrace {
  private readonly actions: (LoopAction & { readonly callId?: string })[] = []
  private silent = 0
  constructor(private readonly window: number) {}

  /**
   * @param name - the tool the model asked for.
   * @param args - its arguments, exactly as produced.
   * @param callId - the result's own back-reference when the tool emits one, so a late result cannot retire another call.
   */
  call(name: string, args: string, callId?: string): void {
    this.silent = 0
    this.actions.push({ name, arguments: args, done: false, ...callId === undefined ? {} : { callId } })
    if (this.actions.length > this.window * 2) this.actions.splice(0, this.actions.length - this.window * 2)
  }

  /**
   * Attach the outcome to the call that produced it, so a repeat counts only once the call has finished.
   *
   * A result that names its call is matched exactly, because two calls to one tool may interleave: with the second still
   * running, falling back to "the newest unfinished call of this name" would attach the first one's failure to the second
   * entry. A result that names no call falls back to the newest unfinished call of the same name, which is the only case
   * where arrival order is the evidence.
   */
  finish(name: string, failure: string | undefined, callId?: string): void {
    const trimmed = name.trim()
    for (let index = this.actions.length - 1; index >= 0; index -= 1) {
      const action = this.actions[index]!
      if (action.done) continue
      // A result naming its call is matched on that id, because two calls to one tool may interleave: with the second still
      // running, "the newest unfinished call of this name" would put the first one's failure on the second entry. A result
      // that names no call falls back to the newest unfinished call of the same name, the only case where order is evidence.
      if (callId !== undefined) { if (action.callId !== callId) continue }
      else if (action.name !== trimmed) continue
      this.actions[index] = { ...action, done: true, ...failure === undefined ? {} : { failure } }
      return
    }
    // A result that belongs to no call still deserves a trace entry only when it can be *named*: an unattributed result
    // recorded with an empty name would give every such result the same identity, and three of them would read as a repeat
    // of one action. Uncertainty here is silence, not a fabricated step.
    if (trimmed === '') return
    this.actions.push({ name: trimmed, arguments: '', done: true, ...failure === undefined ? {} : { failure } })
  }

  /** One assistant message that requested no tool: the talk-instead-of-work signal. */
  idleStep(): void { this.silent += 1 }

  /** Start/end markers and user requests delimit independent talk-only runs. */
  boundary(): void { this.silent = 0 }

  /** One assistant message that did request tools: work happened. */
  work(): void { this.silent = 0 }

  facts(): { actions: readonly LoopAction[]; silentTurns: number } {
    return { actions: [...this.actions], silentTurns: this.silent }
  }

  reset(): void { this.actions.length = 0; this.silent = 0 }

  /** Whether this trace still carries any evidence: a forgotten Session, or one this guard stopped seeing events for. */
  get empty(): boolean { return this.actions.length === 0 && this.silent === 0 }

  /** What is still running, or the newest action when nothing is: a sign of life that outlives one finished turn. */
  current(): LoopAction | undefined {
    return this.actions.findLast(item => !item.done) ?? this.actions.at(-1)
  }
}

/**
 * The directive that breaks a loop, written per signal.
 *
 * Each variant does three things the model cannot do for itself: it states the counted fact, forbids the specific repeat,
 * and asks for a different *class* of action. Where the evidence shows repeated failure, it explicitly permits stopping
 * and reporting a blocker — because "keep going" is what produced the loop.
 * @param report - the fired signals.
 * @param subject - the repeated thing.
 * @returns the text to steer.
 */
export function directive(report: LoopReport, subject: string): string {
  const head = `Stop. You are repeating yourself, and this message is the system noticing on your behalf — not a person's opinion.`
  switch (report.worst?.signal) {
    case 'failure':
      return `${head}\n\nThe same failure came back ${report.worst.count} times in a row: ${subject}.\n\nDo not retry the same action again. Either change the approach at a level the failure cannot reach (a different tool, a different input, a different decomposition of the task), or report it as a blocker with what you tried and what you need. Saying "blocked by X, need Y" is a correct outcome here. Another attempt at the same thing is not.`
    case 'repeat':
      return `${head}\n\nThe same action ran ${report.worst.count} times without getting anywhere: ${subject}.\n\nDo not run it a fourth time. Name what you expected it to tell you, then get that fact a different way, or decide you already have enough to continue. If the repeat was you checking whether something changed, check with a different resource instead of re-reading the same one.`
    case 'drift':
      return `${head}\n\nEvery tool call in your last ${report.worst.count} steps touched something outside what this work is about: ${subject}.\n\nCome back to the declared target, or say plainly that the target is wrong and why. Do not keep exploring adjacent things.`
    case 'talk':
    default:
      return `${head}\n\nYour last ${report.worst?.count ?? 0} messages described what you were about to do and requested no tool at all.\n\nAct now: take one concrete step with a tool, or, if you cannot, say what is blocking you in one sentence and stop. Another description of the plan is the thing to avoid.`
  }
}

/**
 * Watch one Router conversation and break proven loops.
 *
 * The guard only acts on the live event stream; callers may replay events for a read-only trace, but must not use replay to steer.
 *
 * Event shapes used: `tool/call` (name plus raw arguments), `tool/result` (its failure identity) and `assistant/message`
 * (what the model said, and whether it asked for a tool). These are the Session's own committed records, so the counts are
 * facts about what happened rather than what the Router believes it did.
 */
export interface LoopGuardSnapshot {
  readonly spent: number
  readonly budget: number
  readonly busy: boolean
  /** Whether this Session's generation was found retired: the work continues in its successor, not here. */
  readonly retired: boolean
  readonly silentTurns: number
  /** The newest calls, oldest first: what the Router asked for, verbatim, so a status row can say it did something. */
  readonly actions: readonly {
    readonly name: string
    readonly arguments: string
    readonly done: boolean
    readonly failure?: string
    readonly callId?: string
  }[]
  readonly current?: { readonly name: string; readonly arguments: string; readonly done: boolean; readonly failure?: string }
}

const EVENT_IDS_PER_SESSION = LOOP_DEFAULTS.window * 8
/** A single intervention per Session: fail visibly and hand control back rather than auto-spawning a recovery loop. */
const INTERVENTION_BUDGET = 1

/** Coordinates bounded loop detection and the single intervention allowed per Router generation. */
export class LoopGuard {
  private readonly traces = new Map<string, SessionTrace>()
  private readonly options: LoopOptions
  /** Sessions currently being interrupted, so a burst of events cannot steer twice for one loop. */
  private readonly steering = new Set<string>()
  /** Idempotent against the same event delivered by more than one Session observer. */
  private readonly eventIds = new Map<string, Set<string>>()
  /** Interventions per Session: the budget that stops a guard loop from becoming the very spiral it interrupts. */
  private readonly spent = new Map<string, number>()
  private budgetOf(sessionId: string): number { return this.spent.get(sessionId) ?? this.host.spent?.(sessionId) ?? 0 }
  /** Sessions whose generation this guard found retired: reported once, and never steered again. */
  private readonly retired = new Set<string>()

  constructor(private readonly host: LoopGuardHost, options: Partial<LoopOptions> = {}) {
    this.options = { ...LOOP_DEFAULTS, ...options }
  }

  /** The thresholds in force, so a test or a dashboard can state them rather than guess. */
  thresholds(): LoopOptions { return this.options }

  /**
   * The intervention state of one Router Session, for an operator-visible status surface.
   *
   * Read-only over the live trace and port-free: the HTTP host draws its page from this, and a status page must never be able
   * to steer a conversation by calling it. `spent` against `budget` is what an exhausted Session's row says instead of
   * promising a recovery that will not come.
   */
  snapshot(sessionId: string): LoopGuardSnapshot {
    const facts = this.traces.get(sessionId)?.facts()
    const actions = (facts?.actions ?? []).slice(-4).map(action => ({
      name: action.name, arguments: action.arguments, done: action.done,
      ...action.failure === undefined ? {} : { failure: action.failure },
    }))
    const current = this.traces.get(sessionId)?.current()
    return { spent: this.budgetOf(sessionId), budget: INTERVENTION_BUDGET, busy: this.steering.has(sessionId),
      retired: this.retired.has(sessionId), silentTurns: facts?.silentTurns ?? 0, actions,
      ...current === undefined ? {} : { current: { name: current.name, arguments: current.arguments, done: current.done,
        ...current.failure === undefined ? {} : { failure: current.failure } } } }
  }

  /** Whether the interventions are all spent: the panel says so instead of promising a recovery that will not come. */
  exhausted(sessionId: string): boolean { return this.budgetOf(sessionId) >= INTERVENTION_BUDGET }

  /** The bounded facts of one Session's trace, so a probe can attribute a result's id to the call that made it. */
  actions(sessionId: string): readonly LoopAction[] { return this.traces.get(sessionId)?.facts().actions ?? [] }

  private trace(sessionId: string): SessionTrace {
    let trace = this.traces.get(sessionId)
    if (trace === undefined) { trace = new SessionTrace(this.options.window); this.traces.set(sessionId, trace) }
    return trace
  }

  /**
   * The tool name of the call a result answers, read from the trace that saw the call.
   *
   * A native `tool/result` carries the id and nothing else about the tool, so the name only exists on the `tool/call` this
   * id belongs to. An empty answer is honest: a result for a call that was already evicted from the bounded window cannot be
   * attributed, and inventing a name there would split one repeated action into unrelated entries.
   */
  private callName(sessionId: string, callId: string): string {
    const actions = this.actions(sessionId)
    for (let index = actions.length - 1; index >= 0; index -= 1) {
      const action = actions[index] as { readonly name: string; readonly callId?: string }
      if (action.callId === callId) return action.name
    }
    return ''
  }

  /** Feed one Session event. Non-Router sessions are the caller's business to filter. */
  observe(sessionId: string, event: { readonly type: string; readonly seq?: number; readonly data: unknown }, replay = false): LoopReport | undefined {
    const trace = this.trace(sessionId)
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'user/message') {
      trace.boundary()
      return undefined
    }
    if (event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'assistant/message') return undefined
    // Persisted events have a sequence number; it makes the event feed idempotent if the host sends the same record twice.
    const key = eventIdOf(event)
    const seen = this.eventIds.get(sessionId) ?? new Set<string>()
    if (key !== undefined && seen.has(key)) return undefined
    if (key !== undefined) {
      seen.add(key)
      if (seen.size > EVENT_IDS_PER_SESSION) seen.delete(seen.values().next().value!)
      this.eventIds.set(sessionId, seen)
    }
    if (this.traces.size > 256) {
      for (const [id, current] of this.traces) {
        if (id !== sessionId && current.empty && !this.steering.has(id)) { this.traces.delete(id); this.eventIds.delete(id) }
      }
    }
    if (event.type === 'tool/call') {
      const data = event.data as { name?: string; arguments?: string; callId?: string }
      if (typeof data.name === 'string') trace.call(data.name, typeof data.arguments === 'string' ? data.arguments : '', data.callId)
    } else if (event.type === 'tool/result') {
      const data = event.data as { callId?: string; name?: string
        message?: { toolCallId?: string; toolName?: string; isError?: boolean; content?: unknown; source?: { callId?: string } }
        error?: { reason?: string; name?: string } }
      // Native DSH results carry no tool name and correlate only through their message: `toolCallId` is the id the call
      // used, and `source.callId` repeats it. So the name is recovered from the call this id belongs to, never guessed from
      // the result — without that, every repeat would look like a different tool and the detector would never fire.
      const callId = data.message?.toolCallId ?? data.message?.source?.callId ?? data.callId
      const name = data.name ?? data.message?.toolName ?? (callId === undefined ? '' : this.callName(sessionId, callId))
      const raw = data.error !== undefined
        ? data.error.reason ?? data.error.name ?? 'tool failed'
        : data.message?.isError ? textOf(data.message.content) || 'tool failed' : undefined
      trace.finish(name, raw === undefined ? undefined : stableFailure(raw), callId)
    } else if (event.type === 'assistant/message') {
      const data = event.data as { message?: { content?: unknown } }
      const content = Array.isArray(data.message?.content) ? data.message.content as { type?: string }[] : []
      if (content.some(part => part.type === 'tool_use' || part.type === 'tool-call')) trace.work()
      else trace.idleStep()
    }
    return replay ? undefined : this.evaluate(sessionId)
  }

  /** Evaluate the current trace, and act when a threshold is passed. */
  private evaluate(sessionId: string): LoopReport {
    const trace = this.trace(sessionId)
    const facts = trace.facts()
    // Preserve the visible trace and failure detection. Only the dedicated per-input limiter owns passive repeats.
    const report = detectLoop(this.host.boundedProgress ? { ...facts, actions: facts.actions.filter(action =>
      action.name !== 'orchestrator_worker_progress' || action.failure !== undefined) } : facts, this.options)
    // A retired generation cannot be helped by this guard: its every call is refused by the plugin's own decoration, so the
    // repeat is the refresh having taken effect, not an approach that failed. Report it as the terminal conclusion it is and
    // steer nothing, or the guard would be dispatching advice into a Session nobody can use.
    if (report.stuck && isRetiredSession(report.worst?.subject)) {
      if (this.budgetOf(sessionId) !== 0) return report
      this.spent.set(sessionId, INTERVENTION_BUDGET)
      this.host.saveSpent?.(sessionId, INTERVENTION_BUDGET)
      this.retired.add(sessionId)
      this.host.record({ sessionId, at: Date.now(), signal: report.worst?.signal ?? 'failure',
        count: report.worst?.count ?? 0, threshold: report.worst?.threshold ?? 0, subject: report.worst?.subject ?? '',
        directive: '', interrupted: false })
      return report
    }
    // At most one automatic intervention per active Session. Once used, the UI says exhausted and recovery is left to the
    // Router/person; otherwise every new mistake becomes a louder version of the same automatic ping-pong.
    if (!report.stuck || this.steering.has(sessionId) || this.budgetOf(sessionId) >= INTERVENTION_BUDGET) return report
    const subject = report.worst?.subject ?? ''
    const text = directive(report, subject)
    const spent = this.budgetOf(sessionId) + 1
    this.spent.set(sessionId, spent)
    this.host.saveSpent?.(sessionId, spent)
    this.steering.add(sessionId)
    void this.act(sessionId, report, text)
    return report
  }

  /**
   * Interrupt, then steer, then record.
   *
   * The order matters: a steer that arrives while the turn is still running is either queued behind the spiral or read
   * after the next repeat has already happened. Cancelling first is what makes the directive land on a Router that is
   * about to choose its next action rather than on one that has already chosen.
   */
  private async act(sessionId: string, report: LoopReport, text: string): Promise<void> {
    let interrupted = false
    try {
      const agent = this.host.context.agents.get(sessionId as SessionId)
      if (agent !== undefined) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        interrupted = true
      }
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent could not interrupt the looping Router: %s', String(error))
    }
    try {
      await this.host.steer(sessionId, text)
      this.host.record({ sessionId, at: Date.now(), signal: report.worst?.signal ?? 'talk',
        count: report.worst?.count ?? 0, threshold: report.worst?.threshold ?? 0,
        subject: report.worst?.subject ?? '', directive: text, interrupted })
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent could not steer the loop directive: %s', String(error))
    } finally {
      // Clear the trace: the counts describe the abandoned approach, and carrying them forward would fire again on the
      // first repeat of the NEW approach, which is exactly the false positive to avoid.
      this.trace(sessionId).reset()
      this.steering.delete(sessionId)
    }
  }
}