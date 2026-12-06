/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join, normalize, resolve } from 'node:path'
import { key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, Trigger }
  from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { exitCodeOf, type FailureKind, type FailureLog } from '../app/failures.ts'
import { transientTurnError, requestRetried } from '../app/turn-recovery.ts'
import type { StreamTopic } from '../app/stream.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import { WorkspaceCoordinator, type Admission } from '../app/coordination.ts'
import { ensureWorktree, ensureWorkspace as provisionWorkspace, type ProvisionHost } from '../app/workspace-provision.ts'
import type { SourceHost } from '../sources/host.ts'
import { z } from 'zod'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** A loan never changes the conversation's owner or session settings. */
export const executionSessionId = (ticket: Ticket): string => ticket.execution?.borrowedSession?.sessionId ?? workerSessionId(ticket.id)
/**
 * Bytes the ticket's own words may take in a worker conversation's title. DSH stores a title in at most 80 UTF-8 bytes
 * (`session-title`'s `maxTitleBytes`) and cuts on a byte boundary; leaving most of that budget to the ticket title keeps
 * the `worker-<id8> · ` prefix intact and stops a CJK title from being chopped in the middle by the host.
 */
const WORKER_TITLE_BYTES = 56
/**
 * The longest prefix of `input` within `maxBytes` UTF-8 bytes, never splitting a code point.
 * @param input - text to shorten.
 * @param maxBytes - the byte budget, at least 1.
 * @returns the prefix, possibly empty.
 */
export function clipUtf8(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let used = 0, output = ''
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output.trimEnd()
}
/**
 * The title a worker conversation carries in the Workspace: `worker-<id8> · <ticket title>`, so a person scrolling the list
 * can tell which conversation works on what, and open it like any other conversation. The ticket's own words are clipped to
 * the byte budget the host keeps, so the name DSH stores is exactly this one instead of a host-truncated cut of it.
 */
export const workerTitle = (ticket: Pick<Ticket, 'id' | 'title'>): string =>
  `worker-${ticket.id.replace(/^t[-_]/i, '').slice(0, 8)} · ${clipUtf8(ticket.title.trim(), WORKER_TITLE_BYTES)}`
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
/** The module gate refused the launch: the module that owns this Workspace is not loaded. Not retried automatically. */
class ModuleBlocked extends Error {}
/** Classify launch/legacy errors by structured failure facts before considering transport symptoms. */
export const transient = transientTurnError
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir' | 'workspaceRepository'>
  /** The module gate: refuses a launch whose Workspace belongs to a module that is not loaded. Absent = fail-open. */
  readonly moduleGate?: (workspaceId: string | undefined) => Promise<{ refused: false } | { refused: true; reason: string }>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'ensureWorker' | 'workspaceFor' | 'borrow' | 'prompt' | 'promptedId' | 'relay' | 'holds'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
  /**
   * The deterministic failure log. Every path that ends a worker because of an error records here — never judged by a
   * model — and the record reaches the Router through the same durable queue a report does.
   */
  readonly failures: Pick<FailureLog, 'record'>
  /** Announces a change a panel refetches for; a host without a live channel simply has none. */
  stream?(topic: StreamTopic): void
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
  /** Ticket IDs holding a slot now: running workers plus startup reservations, which is what a Workspace lease checks. */
  occupants(): ReadonlySet<string> { return new Set([...this.running(), ...this.starting.keys()]) }
}

/**
 * The queue behind the per-Workspace lease: launches parked because another worker holds their Workspace, oldest
 * first, taken back only while that Workspace is free. Different Workspaces never wait on each other.
 */
export class WorkspaceParking {
  private readonly waiting = new Map<string, { ticketId: string; assignmentId: string }[]>()
  /** Parks a launch behind its Workspace's current worker; a newer assignment of the same ticket replaces the old one. */
  park(key: string, ticketId: string, assignmentId: string): void {
    const queue = (this.waiting.get(key) ?? []).filter(item => item.ticketId !== ticketId)
    queue.push({ ticketId, assignmentId })
    this.waiting.set(key, queue)
  }
  /** Keys with at least one parked launch. */
  keys(): readonly string[] { return [...this.waiting.keys()] }
  /** Parked launches for `key`, oldest first, without removing them. */
  peek(key: string): readonly { ticketId: string; assignmentId: string }[] { return this.waiting.get(key) ?? [] }
  /**
   * The next parked launch of `key`, removed from the queue, when that Workspace is free.
   * @param key - the Workspace lease key.
   * @param busy - whether that Workspace still holds another ticket's worker.
   * @returns the launch to re-enqueue, or undefined while the Workspace stays busy.
   */
  next(key: string, busy: () => boolean): { ticketId: string; assignmentId: string } | undefined {
    const queue = this.waiting.get(key)
    if (queue === undefined || queue.length === 0 || busy()) return undefined
    const [head, ...rest] = queue
    if (rest.length === 0) this.waiting.delete(key)
    else this.waiting.set(key, rest)
    return head
  }
}

/**
 * The Workspace lease key of a worker's Workspace: the ticket directory in one spelling, so two tickets aimed at the
 * same directory cannot run at once while different directories run in parallel. `''` means "no Workspace known", which
 * never blocks a launch.
 * @param directory - the ticket's target directory, when its execution metadata names one.
 * @returns a comparable key, or `''`.
 */
export function workspaceKeyOf(directory: string | undefined): string {
  if (directory === undefined || directory.trim() === '') return ''
  const absolute = resolve(normalize(directory)).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /** Launches already in progress cannot switch Session mid-flight. */
  private readonly launching = new Set<string>()
  bindingInProgress(ticketId: string): boolean { return this.launching.has(ticketId) }
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** A failed stop has not proved quiescence; only a successful retry can clear this retention. */
  private readonly uncertainStops = new Set<string>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** A borrowed conversation's turn belongs to a ticket only after claiming its delivery. */
  private readonly borrowedClaims = new Map<string, number>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Launches parked because another worker already holds their Workspace, oldest first per Workspace key. */
  private readonly parking = new WorkspaceParking()
  /**
   * Who may write where, when several workers share one Workspace.
   *
   * Owned here rather than handed in: the Executor is the one place that knows both the ticket about to
   * start and the Session that will write, so allocation and enforcement cannot disagree about which
   * Workspace they mean. It also keeps the wiring out of the composition root, which other work in this
   * repository is editing concurrently.
   */
  readonly coordination: WorkspaceCoordinator
  /** Shared Workspaces this process already verified or cloned, so a launch does not re-run git per ticket. */
  private readonly workspaces = new Map<string, Promise<void>>()
  /** The disposer of each worker's `orchestrator_region` registration, so it cannot outlive its Agent. */
  private readonly regionTools = new WeakMap<Agent, () => void>()
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.coordination = new WorkspaceCoordinator({
      store: host.store,
      stateDir: host.machine.stateDir,
      // The configured Workspace, or the ticket's own directory: with none configured every ticket keeps
      // its old isolation, and a claim then names a path inside that private directory only.
      workspaceOf: ticket => host.store.settings().executor.workspace.trim() || ticket.execution?.directory || process.cwd(),
      retaining: ticketId => this.regionBusy(ticketId),
      // A notice rides the same durable queue every other Router message does; a stopped Router holds it.
      notify: (id, text) => { host.effects.enqueue('notice', `coordination:${id}`,
        { value: { coordination: { key: id, text } }, summary: text.slice(0, 160) }) },
    })
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
    // Parked launches wait for their Workspace to free; a tick keeps them moving when a worker ends without an idle event.
    this.tickWorkspaces()
  }
  /** Drains parked launches now and again in five seconds, so a Workspace that frees is reused promptly. */
  private tickWorkspaces(): void {
    if (this.host.closing()) return
    this.drainWorkspaces()
    this.after(5000, () => this.tickWorkspaces())
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    // With no operator prepare command, a git-backed Workspace gives the ticket its own worktree: the branch is
    // the ticket's, and its edits map onto the same logical paths the region guard measures. The operator's own
    // command always wins, because a deployment that wrote one knows something this fallback does not.
    if (!command) {
      const workspace = this.host.store.settings().executor.workspace.trim()
      const provision = workspace === '' ? undefined : this.provisioner()
      if (provision !== undefined) {
        const made = await ensureWorktree(provision, { workspace, directory,
          branch: `dsh/${ticket.execution?.name ?? ticket.id}` }).catch((error: unknown) => {
          throw new PrepareFailed(`The ticket worktree could not be created: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error })
        })
        if (made) { await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime); return }
      }
    }
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        // The cause is kept, not flattened into the message: a prepare that ran out of time and one that exited
        // non-zero stop the ticket for different reasons, and the failure log has to say which.
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error })
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }
  /**
   * The provisioning host, or `undefined` when there is nothing to provision from.
   *
   * It reads the GitHub Source's resolved deployment and its `Commands`, which is the account setup already
   * verified at startup: cloning through a second account would put the Workspace's remote out of reach of the
   * CLI the rest of the plugin uses. A Source that is disabled or still waiting for setup answers `undefined`
   * instead of throwing, so a deployment without GitHub keeps running its tickets in plain directories.
   */
  private provisioner(): ProvisionHost | undefined {
    if (this.host.store.settings().executor.workspace.trim() === '') return undefined
    const orchestrator = this.host.context.get('orchestrator') as SourceHost | undefined
    let github: ReturnType<SourceHost['context']> | undefined
    try { github = orchestrator?.context({ kind: 'github', health: ['github'] }) } catch { return undefined }
    if (github === undefined || !github.configured()) return undefined
    const source = github
    return {
      commands: { gh: args => source.commands.run(source.deployment.github.cli, args),
        git: (args, cwd) => source.commands.git(args, cwd) },
      registry: this.host.context.workspaceRegistry,
      // Empty unless the deployment opted in: a Workspace an operator cloned themselves still gets worktrees,
      // it just never needs this module to clone anything.
      repository: () => this.host.machine.workspaceRepository?.trim() ?? '',
    }
  }
  /**
   * Verify or clone the configured Workspace once per process.
   *
   * Concurrent launches share one attempt: a second `gh repo clone` into the same directory would race the
   * first. A failure is forgotten so a retry can succeed once the operator fixes the account or the path.
   */
  private async ensureWorkspace(): Promise<void> {
    const directory = this.host.store.settings().executor.workspace.trim()
    if (directory === '') return
    const provision = this.provisioner()
    // A deployment that named a Workspace but no repository wants that directory as it is (usually because a
    // person cloned it themselves); only the explicit opt-in clones one.
    if (provision === undefined || provision.repository() === '') return
    let pending = this.workspaces.get(directory)
    if (pending === undefined) {
      pending = provisionWorkspace(provision, directory).then(() => undefined)
        .catch((error: unknown) => { this.workspaces.delete(directory); throw error })
      this.workspaces.set(directory, pending)
    }
    await pending
  }
  /**
   * Give a worker its region tool, once per Agent.
   *
   * Registered on the Agent's own scope rather than through the shared tool host: an own-layer registration is
   * exempt from the inherited allow-list the worker runs under, so this needs no edit to the surface every
   * other worker tool is assembled in. A host that refuses a late registration loses the tool, not the
   * assignment — the region is already stated in the assignment message, so the worker can still work.
   */
  private registerRegionTool(agent: Agent, ticket: Ticket): void {
    if (this.regionTools.has(agent)) return
    const schema = z.object({ op: z.enum(['status', 'request']), paths: z.array(z.string().min(1)).max(20).optional() }).strict()
    try {
      const dispose = agent.ctx.tools.register({
        name: 'orchestrator_region',
        description: 'Read the paths this ticket may write, or ask for more while working. A request that cannot be '
          + 'granted names who holds it; report blocked rather than routing around the refusal.',
        parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
        execute: async (args, execution) => {
          const parsed = schema.parse(args)
          execution.signal.throwIfAborted()
          const current = this.host.store.tickets.get(ticket.id)
          if (current === undefined) throw new Error('This ticket no longer exists')
          return parsed.op === 'status' ? this.coordination.view(current) : this.coordination.request(current, parsed.paths ?? [])
        },
      })
      // Kept rather than dropped: the host returns a disposer for the registration, and the Executor runs it on
      // `agent/disposed`, so the tool cannot outlive its Agent on a host that does not tear down the scope's own
      // registrations by itself.
      this.regionTools.set(agent, dispose)
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent could not register orchestrator_region: %s', String(error))
    }
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    // A replacement must not inherit claims while the previous assignment can still write.
    await this.stopped(ticketId)
    const ticket = this.host.store.tickets.get(ticketId)
    // A ticket that ended (or was swept) holds nothing: the next look at its Workspace is the cheapest place
    // to notice, and it keeps a claim from outliving the ticket that owns it.
    if (ticket === undefined || !liveTicket(ticket)) { this.coordination.release(ticketId); return }
    const assignment = latestAssignment(ticket)
    if (assignment?.id !== assignmentId || assignment.state !== 'pending') return
    // One worker per Workspace: a launch waits its turn there instead of holding a global slot, so other Workspaces
    // keep running. Parking also means a long worker cannot starve the queue for unrelated directories.
    const key = this.workspaceKey(ticketId)
    if (this.workspaceBusy(key, ticketId)) { this.park(key, ticketId, assignmentId); return }
    // A ticket whose declared paths are all held waits in that same queue: starting it would run it with an
    // empty region under its own declaration. Admission is recomputed on every retry and prunes holders whose
    // ticket ended, so the wait releases itself without a timer of its own.
    if (this.coordination.admit(ticket).kind === 'parked') { this.park(key, ticketId, assignmentId); return }
    this.slots.reserve(ticketId, 'launch')
    this.launching.add(ticketId)
    try {
      const latest = this.host.store.tickets.get(ticketId)
      if (latest) await this.launch(latest, assignment)
      this.transient.delete(`launch:${assignmentId}`)
    }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed || error instanceof ModuleBlocked) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.launching.delete(ticketId); this.slots.free(ticketId) }
  }
  /** The workspace id for a directory, as the registry names it; undefined when the registry cannot say. */
  private async workspaceIdOf(path: string): Promise<string | undefined> {
    if (path === '') return undefined
    try {
      const items = await this.host.context.workspaceRegistry.list()
      const key = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      return items.find(item => key(item.path) === key(path))?.id
    } catch { return undefined }
  }

  /** The Workspace lease key of a ticket's worker, or `''` when its execution metadata names no directory. */
  private workspaceKey(ticketId: string): string {
    return workspaceKeyOf(this.host.store.tickets.get(ticketId)?.execution?.directory)
  }
  /** Whether another ticket already holds a slot in Workspace `key`; `''` never conflicts. */
  private workspaceBusy(key: string, ticketId: string): boolean {
    if (key === '') return false
    for (const other of this.slots.occupants()) {
      if (other !== ticketId && this.workspaceKey(other) === key) return true
    }
    return false
  }
  /** Parks a launch behind the worker that holds its Workspace. */
  private park(key: string, ticketId: string, assignmentId: string): void {
    this.parking.park(key, ticketId, assignmentId)
  }
  /** Re-enqueues the next parked launch for every Workspace that has freed, oldest first. */
  private drainWorkspaces(): void {
    for (const key of this.parking.keys()) {
      const next = this.parking.next(key, () => this.workspaceBusy(key, ''))
      if (next === undefined) continue
      const ticket = this.host.store.tickets.get(next.ticketId)
      if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== next.assignmentId) continue
      this.host.effects.enqueue('launch', next.assignmentId, next)
    }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = executionSessionId(ticket)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          // Only owned worker sessions may be recreated; a missing loan fails delivery.
          if (!ticket.execution?.borrowedSession && !this.host.context.agents.get(sessionId as SessionId)) {
            await this.host.sessions.ensureWorker(sessionId, workerTitle(ticket), ticket.execution?.directory ?? '')
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(executionSessionId(ticket), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = executionSessionId(ticket)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      if (!ticket.execution?.borrowedSession) {
        if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
        // Owned workers alone have background processes managed by this executor.
        this.stopWork(ticket.id, reason, false, !ownTurn)
      } else {
        // A borrowed conversation belongs to a person, not to this ticket: waiting for its turn to end would hold the
        // ticket's next launch behind a session this executor does not control, so the claim goes back at once.
        this.coordination.release(ticket.id)
      }
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
      this.borrowedClaims.delete(ticket.id)
    })
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false, waitForTurn = true): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket?.execution?.borrowedSession) return
    const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
    const stop = stopBackground(this.host.context, workerSessionId(ticketId), reason, keepInbox)
      .then(async () => {
        // A worker that ended its own turn with a ready or dropped report is not cancelled, and its Agent may still
        // report `running` with nothing left to stop; every other stop cancels the turn, and waiting for that is what
        // proves its writes stopped. A ticket that reported done may therefore be resumed without that wait, while
        // the jobs it left are still waited for below.
        if (waitForTurn) await agent?.whenIdle()
        if (runningJobs(this.host.context, workerSessionId(ticketId)).length) throw new Error('Worker jobs are still stopping')
      })
    this.track(ticketId, stop, true)
    this.coordination.release(ticketId)
  }
  /**
   * Ticket completion alone is not proof that its last tool call or process has stopped. A running Agent is not a
   * condition of its own: the stop that a release started is what waits for the turn (`whenIdle`), and reading the
   * status here would keep the ticket parked if that wait resolved before the host flipped it — or if a test host
   * resolves `whenIdle` at once. Jobs still running after the stop are already reported as an unknown stop.
   */
  private regionBusy(ticketId: string): boolean {
    const ticket = this.host.store.tickets.get(ticketId)
    const sessionId = ticket === undefined ? workerSessionId(ticketId) : executionSessionId(ticket)
    return this.stopping.has(ticketId) || this.uncertainStops.has(ticketId) || this.launching.has(ticketId)
      || runningJobs(this.host.context, sessionId).length > 0
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>, releaseRegion = false): void {
    const observed = stop.then(() => { if (releaseRegion) this.uncertainStops.delete(ticketId) }, error => {
      if (releaseRegion) this.uncertainStops.add(ticketId)
      throw error
    })
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), observed.catch(() => {})]).then(() => {})
      .finally(() => {
        if (this.stopping.get(ticketId) !== entry) return
        this.stopping.delete(ticketId)
        if (releaseRegion) this.coordination.release(ticketId)
      })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) {
      const settled = await until(stopping, this.host.lifetime)
      if (settled === false) throw new Later('The previous worker stop has not settled')
    }
    if (this.uncertainStops.has(ticketId)) throw new Later('The previous worker stop failed; quiescence is unknown')
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const agents = this.host.store.tickets.list().filter(ticket => !ticket.execution?.borrowedSession)
      .map(ticket => this.host.context.agents.get(workerSessionId(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
    // Every claim describes work in flight; a stopped host has none. Dropping the guard here also means a
    // worker still settling cannot be refused on the way out by a claim held for a ticket that is ending.
    this.coordination.dispose()
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    if (ticket.execution?.borrowedSession && !this.borrowedClaims.has(ticket.id)) return false
    return this.host.context.agents.get(executionSessionId(ticket) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  /**
   * Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives.
   *
   * The kind follows the failure itself: a prepare command that ran out of time is a `timeout` (`AbortSignal.timeout`
   * rejects with a `TimeoutError`), a child process that exited non-zero is an `exit` carrying its code, and anything
   * else is a `launch`. Choosing by the error rather than by the call site is what keeps a wrapper's `exit code: 3`
   * readable in the log.
   */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    // A wrapped prepare failure is judged by its cause: `AbortSignal.timeout` rejects with a `TimeoutError`, a child
    // process that exited non-zero reports its code, and anything else is a plain launch failure.
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error
    const name = cause instanceof Error ? cause.name : ''
    const code = exitCodeOf(cause) ?? exitCodeOf(error)
    const kind: FailureKind = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : code === undefined ? 'launch' : 'exit'
    this.failed(ticketId, String(error), kind)
  }
  /**
   * Records a `failed` report on the ticket, relays it to the main Session, and records the failure in the log — all in
   * one transaction, so a report a person never sees is not recorded as an alert either.
   * @param ticketId - the ticket whose worker failed.
   * @param summary - the failure as the path that saw it described it.
   * @param kind - which code path saw it; the log's dedupe window is per ticket, session and kind.
   */
  private failed(ticketId: string, summary: string, kind: FailureKind = 'report-failed'): void {
    const code = exitCodeOf(summary)
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      // The report's relay is queued first and the failure alert right after, both inside this transaction: what the
      // main Session reads first is unchanged by this feature, and a rollback drops both.
      this.relay(resultRelay(updated, 'failed', summary))
      // The alert is recorded inline rather than after the commit, so it is queued in the same transaction as the
      // report it describes; `FailureLog.record` joins the caller's transaction for exactly this reason.
      this.host.failures.record({ kind, source: 'executor', detail: summary, ticketId,
        sessionId: executionSessionId(updated), ...code === undefined ? {} : { exitCode: code } })
    })
    this.host.store.afterCommit(() => {
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || ticket.execution?.borrowedSession) return
      this.host.context.agents.get(executionSessionId(ticket) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
      this.stopWork(ticketId, 'Worker assignment failed', true)
    })
    this.host.stream?.('tickets')
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    // The module gate, before anything is cloned or created: a Workspace whose module is not loaded must not start work.
    // No service or an unreadable answer passes (fail-open), so a host without module-layer behaves exactly as before.
    const gate = await this.host.moduleGate?.(await this.workspaceIdOf(workspace))
    if (gate?.refused === true) throw new ModuleBlocked(gate.reason)
    // The shared Workspace is cloned from the deployment's GitHub account once, before the first ticket needs
    // a worktree in it. A no-op when `execution.workspace` is empty, already verified, or has no GitHub account.
    // A provisioning failure is terminal, like a failed prepare command: retrying a clone into a directory a failed
    // attempt already created would treat the partial checkout as ready, and a wrong repository will not fix itself.
    await this.ensureWorkspace().catch((error: unknown) => {
      throw new PrepareFailed(`The Workspace could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error })
    })
    if (!current()) return
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
    if (!await stat(workspace).then(() => true, () => false)) {
      await this.prepareDirectory(ticket)
      if (!current()) return
    }
    if (!current()) return
    const sessionId = executionSessionId(ticket)
    const agent = ticket.execution?.borrowedSession
      ? await this.host.context.sessionController.resolveAgent(sessionId as SessionId).then(result => {
        if ('error' in result) throw result.error
        return result.agent
      })
      : await this.host.sessions.ensureWorker(sessionId, workerTitle(ticket), workspace)
    if (!current()) return
    if (ticket.execution?.borrowedSession) await this.host.sessions.borrow(agent, ticket)
    // Registered before the assignment message: the worker's first step already asks what its region is.
    this.registerRegionTool(agent, ticket)
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const region = this.coordination.note(ticket)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length,
      ...(region ? { region } : {}), ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...(region ? { region } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }
  private isTicketDelivery(ticketId: string, messageId: string): boolean {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return false
    const latest = latestAssignment(ticket)
    return !!latest && [this.host.sessions.promptedId(`assignment:${ticketId}`),
      this.host.sessions.promptedId(`assignment:${ticketId}:${latest.id}`),
      ...ticket.inputs.map(input => this.host.sessions.promptedId(input.id))].includes(messageId as MessageId)
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    if (ticketId !== undefined) {
      const owned = this.host.store.tickets.get(ticketId)
      if (owned && !owned.execution?.borrowedSession) return owned
    }
    return this.host.store.tickets.open().find(ticket => ticket.execution?.borrowedSession?.sessionId === agent.id)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    // The write guard is installed before any worker can exist, so a claim is never enforced late.
    this.coordination.install(ctx)
    // A disposed Agent's region tool goes with it: the registration belongs to this Executor, so nothing else
    // holds the disposer the host handed back.
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      this.regionTools.get(agent)?.()
      this.regionTools.delete(agent)
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') { this.settling.get(this.ticketOf(agent)?.id ?? '')?.abort(); return }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) {
        const claimStart = ticket.execution?.borrowedSession ? this.borrowedClaims.get(ticket.id) : undefined
        if (!ticket.execution?.borrowedSession || claimStart !== undefined) {
          this.borrowedClaims.delete(ticket.id)
          void this.background(this.workerIdle(ticket, assignment, agent, claimStart))
        }
      }
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = this.ticketOf(agent)?.id
      if (ticketId !== undefined && message.source.kind === 'user') this.personal.set(ticketId, now())
      if (ticketId !== undefined && this.ticketOf(agent)?.execution?.borrowedSession
        && message.source.kind === 'dsh-superagent' && this.isTicketDelivery(ticketId, message.id))
        this.borrowedClaims.set(ticketId, agent.session.snapshotEvents().length)
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it. The same subscription carries the
    // other end: a turn the host closed with reason `error` is a failure of the ticket that turn worked.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') {
        if (event.data.reason.kind !== 'error' || this.host.closing()) return
        const ticket = this.host.store.tickets.open().find(ticket => executionSessionId(ticket) === session.id)
        if (!ticket || ticket.execution?.borrowedSession && !this.borrowedClaims.has(ticket.id)) return
        // Capture ownership at the error boundary: the following idle event clears a borrowed claim.
        const ticketId = ticket.id
        const failedAssignment = runningAssignment(ticket)?.id
        if (failedAssignment === undefined) return
        const failure = event.data.reason.error
        void this.background(Promise.resolve().then(() => {
          // Native order is agent/error then turn/end. The first path already records its failed report;
          // only a turn/end without that report needs this fallback alert.
          const current = this.host.store.tickets.get(ticketId)
          const assignment = current && runningAssignment(current)
          if (!current || !liveTicket(current) || assignment?.id !== failedAssignment
            || assignment.report?.state === 'failed' || this.resuming.has(assignment.id)) return
          this.failed(ticketId, `${failure.message}${failure.code ? ` (${failure.code})` : ''} — turn ${event.data.turn} of ${session.id} ended in error`, 'turn-error')
          this.host.stream?.('tickets')
        }))
        return
      }
      // A background job that broke is a process-level failure of the ticket whose worker started it. `dsh-jobs`
      // records the settlement in the Session log with the producer's own terminal detail, which is where a shell
      // command's `exit code: N` is spelled; `killed` is a stop this plugin asked for, so it is not a failure.
      //
      // Read structurally: the event's declaration merge comes from `@deepseek-ai/dsh-jobs`, which this package does
      // not depend on, so the payload is described here rather than imported.
      const settled = event.type as string === 'job/settled'
        ? (event as unknown as { data: { status: string; detail?: string; label?: string; jobId: string } }).data : undefined
      if (settled) {
        if (settled.status !== 'failed' || this.host.closing()) return
        const ticketId = this.host.store.tickets.open().find(ticket => executionSessionId(ticket) === session.id)?.id
        if (ticketId === undefined) return
        const code = exitCodeOf(settled.detail)
        void this.background(Promise.resolve().then(() => {
          this.host.failures.record({ kind: code === undefined ? 'crash' : 'exit', source: 'session',
            detail: `${settled.label || settled.jobId} failed${settled.detail ? `: ${settled.detail}` : ''}`,
            ticketId, sessionId: session.id, ...code === undefined ? {} : { exitCode: code } })
          this.host.stream?.('tickets')
        }))
        return
      }
      const ticketId = this.host.store.tickets.open().find(ticket => executionSessionId(ticket) === session.id)?.id
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error, turn, step }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()
        || (ticket.execution?.borrowedSession && !this.borrowedClaims.has(ticket.id))) return
      // A native model failure has finished the request-recovery waterfall already. Opening another turn here
      // would multiply its budget and could wake work after a person cancelled a backoff.
      const modelFailure = typeof error === 'object' && error !== null && 'failure' in error
      const retried = requestRetried(agent.session.snapshotEvents(), turn, step)
      if (!modelFailure && !retried && this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      // A failure no retry covers: the kind follows the error, and the session is the one that raised it.
      const code = exitCodeOf(error)
      void this.background(Promise.resolve().then(() => { this.failed(ticket.id, String(error),
        code === undefined ? 'agent-error' : 'exit') }))
    }))
    // A worker conversation that ends because of an error stops its ticket even when the error never reached
    // `agent/error`: DSH emits `agent/disposed` after quiescence, which is the last moment the assignment's own
    // session is still named. A disposed worker whose ticket still had a running assignment stopped without a report.
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      if (this.host.closing()) return
      const ticket = this.ticketOf(agent)
      if (!ticket) return
      const replacement = this.host.context.agents.get(agent.id)
      if (replacement !== undefined && replacement !== agent) return
      // Disposal is observed quiescence of this Agent, not of its background jobs. Drain those
      // before a still-live waiting/blocked ticket relinquishes its claim; ignore stale old Agents.
      if (!ticket.execution?.borrowedSession) this.stopWork(ticket.id, 'Worker session disposed', true)
      else this.coordination.release(ticket.id)
      const assignment = runningAssignment(ticket)
      if (!assignment || !liveTicket(ticket) || assignment.report) return
      const status = agent.status
      // A disposed worker that was mid-turn broke; one that was idle was disposed by something other than its work.
      void this.background(Promise.resolve().then(() => {
        this.host.failures.record({ kind: status === 'running' ? 'crash' : 'agent-error', source: 'session',
          detail: `Worker conversation ${agent.id} was disposed while assignment ${assignment.id} was running (status: ${status})`,
          ticketId: ticket.id, sessionId: agent.id, assignmentId: assignment.id })
        this.host.stream?.('tickets')
      }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        if (!ticket.execution?.borrowedSession) this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket.id, 'dsh-superagent restarted', true)
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = executionSessionId(ticket)
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue')
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => { this.failed(ticketId, String(failure)) }))
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent, claimStart?: number): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    if (before.execution?.borrowedSession) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      const last = agent.session.snapshotEvents().slice(claimStart ?? 0).filter(event => event.type === 'assistant/message').at(-1)
      const text = last?.type === 'assistant/message'
        ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
      const report = runningAssignment(before)?.report
      if (handedOff(before)) return
      if (text && report?.summary !== text) this.host.store.atomic(() => {
        const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: text, standIn: true })
        this.relay(resultRelay(updated, 'waiting', text))
      })
      // A borrowed conversation's turn can end with no text and no report either. Leaving it that way is a silent stop the
      // Router is never told about: the Assignment stays running and nothing later changes it, since no further turn comes.
      else if (!text && report === undefined) this.host.store.atomic(() => {
        const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: '', standIn: true, unreported: true })
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      })
      return
    }
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      // Whether this Assignment already carries a report of its own. One means the worker spoke at some point during it, so
      // any word forward is real. None means the turn ended and the worker never reported at all — the silence the patrol
      // reports as `unreported`, which a plain `waiting` report would otherwise disguise as a deliberate hand-off.
      const spoke = runningAssignment(current)?.report !== undefined
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before, standIn: true,
        ...said || spoke ? {} : { unreported: true } })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}
