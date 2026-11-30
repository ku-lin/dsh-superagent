/**
 * The Router's own trace: what it actually did, read from the host's fold of its committed Session events.
 *
 * This exists because the conversation's default rendering made every tool call look like generated Python: the process
 * tree draws a call's arguments as source, so a Router that ran `bash` or read a file appeared to be writing Python
 * functions it never wrote. The trace here is the opposite of that: one row per call as the model actually made it — the
 * tool's real name and its arguments verbatim — with the outcome the host recorded, and no re-rendering of either into a
 * language nobody executed.
 *
 * Nothing is inferred. `GET router-trace` reports the loop guard's bounded fold of `tool/call` and `tool/result`; this
 * module only decides how to show those rows and what to say when there are none.
 * @module dsh-superagent/src/client/router-trace-data
 */

/** One call the Router made, as the host folded it from its own event log. */
export interface TraceCall {
  /** The tool's name exactly as the model asked for it (`bash`, `read`, `orchestrator_worker_create`). */
  readonly name: string
  /** Its arguments exactly as produced: a JSON string, never parsed into a command or reformatted into code. */
  readonly arguments: string
  /** Whether the call already has its result. A still-running call is the Router's current step. */
  readonly done: boolean
  /** The stable failure identity when the call failed, already reduced by the host. */
  readonly failure?: string
}

/** What one read of the Router's trace produced. */
export interface TraceResult {
  readonly sessionId?: string
  readonly current?: TraceCall
  readonly actions: readonly TraceCall[]
  /** Consecutive assistant messages that requested no tool: the talk-instead-of-work count. */
  readonly silentTurns: number
  /** The automatic help the loop guard has spent, out of its budget for this Session. */
  readonly intervention?: { readonly spent: number; readonly budget: number; readonly busy: boolean
    readonly exhausted: boolean; readonly retired?: boolean }
  /** Set only when the trace could not be read at all; the rows are then unknown rather than empty. */
  readonly error?: string
}

/** The largest argument preview the pane shows, in characters: enough to recognize the target, not a wall of JSON. */
export const ARGUMENT_PREVIEW = 160

/**
 * Collapse one call's arguments to a single readable line.
 *
 * The arguments are shown, not interpreted: this only flattens whitespace and cuts the tail, because the point is
 * recognizing *which* file or command a step touched. A truncated preview keeps its marker so nobody mistakes it for the
 * whole value, and a non-JSON argument string is passed through rather than rejected.
 * @param raw - the arguments exactly as the model produced them.
 * @param limit - preview length in characters.
 * @returns one line, ending in an ellipsis when it was cut.
 */
export function argumentLine(raw: string, limit = ARGUMENT_PREVIEW): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * What one row says about a call's outcome.
 *
 * `running` is used only for a call the host has not seen finish: treating an unfinished call as failed is the mistake the
 * watchdog exists to avoid, and it is the same mistake here one level down.
 * @param call - the folded call.
 * @returns a status word the pane renders as its own chip.
 */
export function outcomeOf(call: TraceCall): 'failed' | 'running' | 'done' {
  if (call.failure !== undefined) return 'failed'
  return call.done ? 'done' : 'running'
}

/**
 * Read the Router's trace from the host, or say why it could not be read.
 *
 * A host that predates the route answers 404: that is reported as `error`, never as an empty trace, so the pane cannot
 * claim the Router did nothing when it simply could not look.
 * @returns the fold, with `error` set instead of throwing on a refusal.
 */
export async function loadRouterTrace(): Promise<TraceResult> {
  try {
    const response = await fetch('/orchestrator/api/router-trace', { credentials: 'omit',
      signal: AbortSignal.timeout(15_000), headers: { 'x-orchestrator-request': '1' } })
    if (!response.ok) return { actions: [], silentTurns: 0, error: `router-trace ${response.status}` }
    const value = await response.json() as Partial<TraceResult> & { actions?: unknown }
    const actions = Array.isArray(value.actions) ? value.actions as TraceCall[] : []
    return { ...value.sessionId === undefined ? {} : { sessionId: value.sessionId },
      ...value.current === undefined ? {} : { current: value.current },
      ...value.intervention === undefined ? {} : { intervention: value.intervention },
      actions, silentTurns: value.silentTurns ?? 0 }
  } catch (failure) {
    return { actions: [], silentTurns: 0, error: failure instanceof Error ? failure.message : String(failure) }
  }
}
