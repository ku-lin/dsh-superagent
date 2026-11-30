/**
 * The Router's own loop detector: does the work it is doing repeat itself without getting anywhere?
 *
 * This exists because a Router cannot feel itself going in circles. It re-reads the same file, re-runs the same command,
 * hits the same error, or writes another paragraph about what it is about to do — and every one of those turns looks
 * productive from the inside. A prompt instruction ("notice when you repeat yourself") was tried and is not dependable:
 * the model that is stuck is the least able to see that it is. So the judgement is made here, from countable facts in
 * the Session's own event log, and nothing about it depends on the model noticing.
 *
 * What counts as a signal is deliberately narrow, because a false "you are stuck" is expensive — it derails work that was
 * progressing. Each signal is machine-decidable from `tool/call`, `tool/result` and `assistant/message`:
 *
 * - **Repeat.** The same action, by the same identity, ≥ `repeat` times inside the window with no new success between
 *   them. Identity is the tool plus its *normalised* arguments: the same file re-read, the same command re-run, the same
 *   query re-issued. Changed arguments are different work, so editing one file and then a second reads as progress.
 * - **Same failure.** The same failure text ≥ `repeat` times. Two ways in: a `tool/result` carrying `error`, and an
 *   ordinary result whose text begins with a failure phrase, because many tools report a refusal as content.
 * - **Talk only.** `talkOnly` consecutive assistant messages that request no tool at all, while work is outstanding. A
 *   Router narrating instead of acting is the shape this failure takes most often.
 * - **Drift.** Every tool call inside the window touches something outside the stated target set. This is the only
 *   signal that needs a declaration of intent, so it is exempt when none was given rather than inferred.
 *
 * The window is a count of recent steps, not a wall clock: a Router that does nothing for ten minutes has not been
 * circling, and a busy one can circle in under a minute.
 *
 * The verdict is a recommendation, not an action. `deadlock` means the counted evidence passed a threshold; what to DO
 * with it belongs to the caller that owns the conversation (see `src/app/loop-guard.ts`), and how to say it belongs to
 * the wording below, which is written to be true of the evidence rather than dramatic.
 * @module dsh-superagent/src/core/loop-watch
 */

/** Which counted pattern fired. */
export type LoopSignal = 'repeat' | 'failure' | 'talk' | 'drift'

/** Thresholds, as counts rather than durations: circling is a count of repeats, not a period of time. */
export interface LoopOptions {
  /** How many recent tool calls the repeat/failure/drift signals look at. */
  readonly window: number
  /** How many times one identity must recur inside the window to be a loop. */
  readonly repeat: number
  /** How many identical failure texts inside the window are a loop. */
  readonly failureRepeat: number
  /** How many consecutive tool-free assistant messages mean talking instead of working. */
  readonly talkOnly: number
}

export const LOOP_DEFAULTS: LoopOptions = { window: 8, repeat: 3, failureRepeat: 2, talkOnly: 3 }

/** One tool call as the detector needs it: what it was, and its arguments reduced to a comparable identity. */
export interface LoopAction {
  /** The tool's name, e.g. `read`, `bash`, `orchestrator_worker_message`. */
  readonly name: string
  /** The arguments exactly as the model produced them; normalised here, never by the caller. */
  readonly arguments: string
  /** Whether the call has already completed. A call still running is not evidence of repetition yet. */
  readonly done: boolean
  /** The failure text when it failed, already reduced to its stable part by the caller. */
  readonly failure?: string
}

/** The facts one verdict is computed from. */
export interface LoopFacts {
  /** Recent tool calls, oldest first. The detector keeps the last `window` itself. */
  readonly actions: readonly LoopAction[]
  /** How many consecutive assistant messages requested no tool. */
  readonly silentTurns: number
  /**
   * What the work is supposed to touch, when the caller knows: file paths, ticket ids, worker names.
   *
   * Omitted when nothing declared a target. Drift is then exempt rather than guessed, because "you are working on the
   * wrong thing" cannot be concluded from tool calls alone.
   */
  readonly targets?: readonly string[]
}

/** What was found, in the evidence's own terms. */
export interface LoopVerdict {
  readonly signal: LoopSignal
  /** How many times the pattern was seen. Always ≥ 1, and ≥ the threshold for a `stuck` verdict. */
  readonly count: number
  /** The threshold it was compared against, so a reader can tell how close the call was. */
  readonly threshold: number
  /** The repeated thing itself: the tool and its arguments, the failure text, or the untouched target list. */
  readonly subject: string
}

/** The conclusion and everything behind it. */
export interface LoopReport {
  /** Whether a threshold was passed, i.e. whether the caller should interrupt. */
  readonly stuck: boolean
  /** Every signal that fired, worst first. Empty when the work looks healthy. */
  readonly signals: readonly LoopVerdict[]
  /** The one to act on: the strongest fired signal, or undefined when nothing fired. */
  readonly worst?: LoopVerdict
}

/**
 * Reduce tool arguments to an identity that ignores churn but keeps meaning.
 *
 * Three deliberate choices. Whitespace is collapsed so a re-indented argument is the same call. A `timeout`-style
 * argument is dropped because re-running the same command with a longer timeout is the same attempt, and counting it as
 * new work is exactly the blindness this module exists to fix. Everything else is kept: two edits to the same file with
 * different content are different work, and merging them would report progress as a loop.
 * @param raw - the arguments JSON exactly as produced, which may be malformed while streaming.
 * @returns a stable string for comparison.
 */
export function normaliseArguments(raw: string): string {
  const text = raw.trim().replace(/\s+/g, ' ')
  try {
    const value: unknown = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return text
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !/^(timeout|timeout_ms|timeoutMs|signal|signalId)$/.test(key))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${key}=${typeof entry === 'string' ? entry : JSON.stringify(entry)}`)
    return entries.join('&')
  } catch {
    // Streaming or truncated arguments are still an identity: the same broken prefix twice is still the same attempt.
    return text
  }
}

/** How many times the most frequent value occurs, and which one it is. */
function mode(values: readonly string[]): { value: string; count: number } | undefined {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  let best: { value: string; count: number } | undefined
  for (const [value, count] of counts) if (best === undefined || count > best.count) best = { value, count }
  return best
}

/** Whether one tool call touched any declared target. */
const touches = (action: LoopAction, targets: readonly string[]): boolean =>
  targets.some(target => action.arguments.includes(target))

/**
 * Decide whether the work is circling.
 *
 * Ordering is by severity of consequence, not by count: a repeated failing action is worse than a repeated successful
 * read, because the Router is not even getting a result out of it.
 * @param facts - the counted facts.
 * @param options - thresholds; defaults to `LOOP_DEFAULTS`.
 * @returns the verdict and every signal behind it.
 */
export function detectLoop(facts: LoopFacts, options: LoopOptions = LOOP_DEFAULTS): LoopReport {
  const actions = facts.actions.slice(-options.window)
  const signals: LoopVerdict[] = []

  // Same action again and again. Only completed calls count: one call still running is not a repetition of itself.
  const finished = actions.filter(action => action.done)
  // A different successful operation breaks the evidence chain. Repeating the same successful read/poll does not:
  // a nominally successful response alone cannot establish new progress for that identical operation.
  const counts = new Map<string, number>()
  for (const action of finished) {
    const identity = `${action.name} ${normaliseArguments(action.arguments)}`
    if (action.failure === undefined) {
      for (const candidate of counts.keys()) if (candidate !== identity) counts.delete(candidate)
    }
    counts.set(identity, (counts.get(identity) ?? 0) + 1)
  }
  const repeated = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count)[0]
  if (repeated !== undefined && repeated.count >= options.repeat) {
    signals.push({ signal: 'repeat', count: repeated.count, threshold: options.repeat, subject: repeated.value })
  }

  // The same failure again and again, which is a repeat that also proves the work is not advancing.
  const lastSuccess = finished.findLastIndex(action => action.failure === undefined)
  const failures = finished.slice(lastSuccess + 1).flatMap(action => action.failure === undefined ? [] : [action.failure])
  const sameFailure = mode(failures)
  if (sameFailure !== undefined && sameFailure.count >= options.failureRepeat) {
    signals.push({ signal: 'failure', count: sameFailure.count, threshold: options.failureRepeat, subject: sameFailure.value })
  }

  // Talking instead of working.
  if (facts.silentTurns >= options.talkOnly) {
    signals.push({ signal: 'talk', count: facts.silentTurns, threshold: options.talkOnly,
      subject: `${facts.silentTurns} messages` })
  }

  // Working on something other than what was asked. Needs a declared target, and needs every call in the window to
  // miss: one stray call alongside real progress on the target is not drift.
  const targets = facts.targets ?? []
  if (targets.length > 0 && finished.length >= options.repeat) {
    const missed = finished.filter(action => !touches(action, targets))
    if (missed.length === finished.length) {
      signals.push({ signal: 'drift', count: missed.length, threshold: options.repeat,
        subject: [...new Set(missed.map(action => action.name))].join(', ') })
    }
  }

  const order: Record<LoopSignal, number> = { failure: 0, repeat: 1, drift: 2, talk: 3 }
  signals.sort((left, right) => order[left.signal] - order[right.signal] || right.count - left.count)
  // A failure that repeats is the strongest evidence there is; a repeat on its own is enough only because it is the
  // signature the person complained about. Talk-only rides the same rule: the threshold IS three messages in a row.
  const worst = signals[0]
  return { stuck: worst !== undefined, signals, ...worst === undefined ? {} : { worst } }
}