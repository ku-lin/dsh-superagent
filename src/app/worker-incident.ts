/**
 * The durable half of the worker-incident channel.
 *
 * `src/core/worker-incident.ts` decides; this file stores the decision under one key per incident, inside
 * `Store.atomic`, and delivers the Router message through the same `routerMessage` path the watchdog and the loop guard
 * already use. Delivery is idempotent per `(incident, revision)`: the persisted `notifiedRevision` is written in the
 * same transaction as the queue row, so a crash either leaves both or neither, and a second process over the same store
 * cannot duplicate the demand.
 *
 * Three adapters live here because they need host types the core does not:
 * - `raiseFromWatch` turns a watchdog `stalled`/`failed` state into an incident. The wiring must choose one message for
 *   that transition (the incident or the watchdog's own notice), not both.
 * - `whenUnanswered` turns "the worker's turn ended on a question and the Router never answered" into an `unanswered`
 *   incident. Repeated asks merge by the question text, so three asks are one record with three occurrences.
 * - `selfReport` reads the worker's own `INCIDENT {...}` marker lines, including resource declarations and releases, so
 *   a worker without an incident tool can still hand its capability gaps and leftovers to the Router.
 *
 * `concludeSession` is the close-out path: an unanswered question becomes a blocker, and declared-but-unreleased
 * resources become degraded. It never touches a worker, never cancels a turn, and never advances a round.
 * @module dsh-superagent/src/app/worker-incident
 */
import { family, type Key } from '../kv.ts'
import type { Store } from './store.ts'
import type { WatchRecord } from './worker-watchdog.ts'
import type { WatchRun } from './worker-watchdog.ts'
import {
  WorkerIncidentError, abortOf, concludeIncident, incidentIdentity, incidentLine, incidentRelay, parseIncident, questionOf,
  raiseIncident, readIncidentMarkers, reauditPlan, releaseResources, resolveIncident,
  type IncidentDisposition, type IncidentRecord, type IncidentSignal, type IncidentWorker, type ReauditPlan,
  type RoundView,
} from '../core/worker-incident.ts'

/** One key per incident; the id is also stored inside the record, so a scan needs no decoding. */
export const workerIncidentKey = family<IncidentRecord, [id: string]>('worker-incident:')
/** Resolved incidents beyond this bound are pruned oldest-first on write; an unresolved incident is never pruned. */
export const INCIDENT_KEEP = 500

/** A Router message the log emitted, so a caller can also report it inline. */
export interface IncidentNotice {
  readonly id: string
  readonly revision: number
  readonly requestId: string
  readonly text: string
  readonly record: IncidentRecord
}

/** The one delivery path and a shared clock; both optional so a test or a replay can run without a Router. */
export interface IncidentHost {
  /** Durable, idempotent delivery of one message to the Router conversation as an ordinary next turn. */
  notifyRouter?(requestId: string, text: string, routerId?: string): void
  now?: () => number
}

/** The record plus the notice it produced, if this call crossed a delivery milestone. */
export interface IncidentReport {
  readonly record: IncidentRecord
  readonly notice?: IncidentNotice
}

/** One durable, revision-checked incident ledger. Construct it cheaply per call; it holds no live state of its own. */
export class WorkerIncidentLog {
  private readonly now: () => number
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'keys' | 'delete' | 'atomic'>,
    private readonly host: IncidentHost = {}, private readonly keep = INCIDENT_KEEP) {
    this.now = host.now ?? (() => Date.now())
  }
  private iso(): string { return new Date(this.now()).toISOString() }
  private read(id: string): IncidentRecord | undefined {
    const raw = this.store.get(workerIncidentKey(id))
    return raw === undefined ? undefined : parseStored(raw, workerIncidentKey(id))
  }

  /** Every incident, plus the keys whose stored value does not parse. Corrupt records are reported, never repaired. */
  scan(): { incidents: IncidentRecord[]; corrupt: { key: string; error: string }[] } {
    const incidents: IncidentRecord[] = []
    const corrupt: { key: string; error: string }[] = []
    for (const name of this.store.keys(workerIncidentKey.prefix).sort()) {
      const raw = this.store.get(name as Key<unknown>)
      try { if (raw !== undefined) incidents.push(parseStored(raw, name)) }
      catch (error) { corrupt.push({ key: name, error: error instanceof Error ? error.message : String(error) }) }
    }
    return { incidents, corrupt }
  }
  /** Every incident. A corrupt record throws instead of being silently dropped from a decision. */
  list(): IncidentRecord[] {
    const { incidents, corrupt } = this.scan()
    if (corrupt.length) throw new WorkerIncidentError(`unreadable incident state: ${corrupt.map(item => `${item.key}: ${item.error}`).join('; ')}`)
    return incidents
  }
  /** Incidents the Router has been told about (or queued for) and has not resolved. */
  open(): IncidentRecord[] { return this.list().filter(record => record.status === 'reaudit-pending') }
  get(id: string): IncidentRecord | undefined { return this.read(id) }

  /**
   * Merge one signal and, when it crosses a delivery milestone, queue the Router message in the same transaction.
   *
   * `round` is the round view the caller read for this conversation, when it has one; it decides which re-audit mechanic
   * the directive asks for. It never changes the incident's own identity or severity.
   */
  raise(signal: IncidentSignal, round?: RoundView): IncidentReport {
    return this.store.atomic(() => {
      const { id } = incidentIdentity(signal)
      const raised = raiseIncident(this.read(id), signal)
      let record = raised.record
      let notice: IncidentNotice | undefined
      this.prune(record)
      if (raised.deliver && this.host.notifyRouter !== undefined) {
        const plan = reauditPlan(record, round)
        this.prune(record)
        record = Object.freeze({ ...record, notifiedRevision: record.revision })
        notice = this.deliver(record, plan)
      }
      this.store.set(workerIncidentKey(record.id), record)
      return { record, ...(notice === undefined ? {} : { notice }) }
    })
  }

  /**
   * The close-out path: escalate every outstanding incident of a session that ended, delivering only what materially
   * worsened. An empty array means no incident needed a new message — not that the session was healthy.
   */
  concludeSession(session: string): IncidentNotice[] {
    const notices: IncidentNotice[] = []
    this.store.atomic(() => {
      for (const record of this.list()) {
        if (record.worker.session !== session || record.status === 'resolved') continue
        const concluded = concludeIncident(record, this.iso())
        if (concluded.record === record) continue
        let next = concluded.record
        let notice: IncidentNotice | undefined
        if (concluded.deliver && this.host.notifyRouter !== undefined) {
          const plan = reauditPlan(next)
          next = Object.freeze({ ...next, notifiedRevision: next.revision })
          notice = this.deliver(next, plan)
        }
        this.store.set(workerIncidentKey(next.id), next)
        if (notice !== undefined) notices.push(notice)
      }
    })
    return notices
  }

  /**
   * A worker's turn ended on a question and nobody answered it. `undefined` when the answer asks nothing, so an
   * ordinary finish never manufactures an incident.
   */
  whenUnanswered(worker: IncidentWorker, answer: string, round?: RoundView): IncidentReport | undefined {
    const question = questionOf(answer)
    if (question === undefined) return undefined
    return this.raise({ kind: 'unanswered', worker, at: this.iso(), question,
      detail: incidentLine(`The worker ended its turn asking a question that received no answer: ${question}`),
      ...(round === undefined ? {} : { round: round.id, ...(round.run === undefined ? {} : { run: round.run }) }) }, round)
  }

  /**
   * Read the worker's own `INCIDENT {...}` markers: capability gaps, blocked-on-question reports, resource declarations
   * and releases. The whole answer is applied in one transaction, so a crash cannot record a declaration without its
   * release (or the other way round). Malformed marker lines are counted, not guessed.
   */
  selfReport(worker: IncidentWorker, answer: string, round?: RoundView):
    { reports: IncidentReport[]; released: string[]; malformed: number } {
    const parsed = readIncidentMarkers(answer)
    const at = this.iso()
    const reports: IncidentReport[] = []
    const released: string[] = []
    this.store.atomic(() => {
      for (const report of parsed.reports) {
        if (report.released !== undefined && report.released.length > 0) {
          released.push(...this.releaseByRef(worker.session, report.released, at))
          // A release-only marker declares nothing new.
          if (report.detail === '' && report.resources === undefined) continue
        }
        const detail = report.detail !== '' ? report.detail
          : report.kind === 'unanswered' ? `Waiting on an answer: ${report.question ?? 'the worker did not repeat the question'}`
            : report.kind === 'capability-gap' ? 'The worker reported a capability it does not have'
              : 'The worker declared external resources'
        reports.push(this.raise({ kind: report.kind, detail, worker, at,
          ...(report.capability === undefined ? {} : { capability: report.capability }),
          ...(report.question === undefined ? {} : { question: report.question }),
          ...(report.resources === undefined ? {} : { resources: report.resources }),
          ...(report.severity === undefined ? {} : { severity: report.severity }),
          ...(round === undefined ? {} : { round: round.id, ...(round.run === undefined ? {} : { run: round.run }) }) }, round))
      }
    })
    return { reports, released, malformed: parsed.malformed }
  }

  /** Record the Router's decision for one incident. The first decision wins; a conflicting one is refused. */
  resolve(id: string, disposition: IncidentDisposition, note: string): IncidentRecord {
    return this.store.atomic(() => {
      const record = this.read(id)
      if (record === undefined) throw new WorkerIncidentError(`unknown incident: ${id}`)
      const next = resolveIncident(record, disposition, note, this.iso())
      if (next !== record) this.store.set(workerIncidentKey(id), next)
      return next
    })
  }

  /** Mark declared resources of one residue incident released; the incident closes when the last one is. */
  release(id: string, refs: readonly string[]): IncidentRecord {
    return this.store.atomic(() => {
      const record = this.read(id)
      if (record === undefined) throw new WorkerIncidentError(`unknown incident: ${id}`)
      const next = releaseResources(record, refs, this.iso())
      if (next !== record) this.store.set(workerIncidentKey(id), next)
      return next
    })
  }

  /** The re-audit plan for an incident, against a round view the caller just read. Reads only. */
  reaudit(id: string, round?: RoundView): { record: IncidentRecord; plan: ReauditPlan } | undefined {
    const record = this.read(id)
    return record === undefined ? undefined : { record, plan: reauditPlan(record, round) }
  }

  private releaseByRef(session: string, refs: readonly string[], at: string): string[] {
    const applied: string[] = []
    for (const record of this.list()) {
      if (record.kind !== 'residue' || record.worker.session !== session || record.status === 'resolved') continue
      const known = new Set(record.resources?.map(item => item.ref) ?? [])
      const hits = refs.filter(ref => known.has(ref))
      if (hits.length === 0) continue
      const next = releaseResources(record, hits, at)
      if (next !== record) this.store.set(workerIncidentKey(record.id), next)
      applied.push(...hits)
    }
    return applied
  }

  private deliver(record: IncidentRecord, plan: ReauditPlan): IncidentNotice {
    const notify = this.host.notifyRouter
    if (notify === undefined) throw new WorkerIncidentError('no Router delivery host')
    const requestId = `worker-incident:${record.id}:${record.revision}`
    const text = JSON.stringify(incidentRelay(record, plan))
    // The Router id is what routes a notice from a project Router back to the Router that dispatched the work.
    if (record.worker.router === undefined) notify(requestId, text)
    else notify(requestId, text, record.worker.router)
    return Object.freeze({ id: record.id, revision: record.revision, requestId, text, record })
  }

  /** Keep the ledger bounded by dropping the oldest resolved incidents; an unresolved one is never dropped. */
  private prune(incoming: IncidentRecord): void {
    const names = this.store.keys(workerIncidentKey.prefix)
    const isNew = !names.includes(workerIncidentKey(incoming.id))
    const overflow = isNew ? names.length - this.keep + 1 : names.length - this.keep
    if (overflow <= 0) return
    const resolved = this.scan().incidents.filter(record => record.status === 'resolved' && record.id !== incoming.id)
      .sort((a, b) => Date.parse(a.lastAt) - Date.parse(b.lastAt))
    let left = overflow
    for (const record of resolved) {
      if (left <= 0) break
      this.store.delete(workerIncidentKey(record.id))
      left--
    }
  }
}

/** Parse one stored value, naming its key in the error so a corrupt row is locatable. */
function parseStored(raw: unknown, name: string): IncidentRecord {
  try { return parseIncident(raw) } catch (error) {
    throw new WorkerIncidentError(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * A watchdog state as a signal. Only `stalled` and `failed` are incidents; `tracking`, `probing`, `recovering` and
 * `completed` are supervision, not trouble. The fingerprint is the watch run id, so the same hand-off merges.
 *
 * The wiring must not send the watchdog's own notice *and* this incident for the same transition: choose the incident
 * message, which carries the re-audit demand the watchdog notice does not.
 */
export function raiseFromWatch(record: WatchRecord, at: string): IncidentSignal | undefined {
  if (record.state !== 'stalled' && record.state !== 'failed') return undefined
  const reason = record.history.at(-1)?.reason ?? record.state
  const kind = record.state === 'stalled' ? 'stalled' as const : /missing/iu.test(reason) ? 'missing' as const : 'failed' as const
  return Object.freeze({ kind, detail: incidentLine(reason), at, fingerprint: record.run.id,
    worker: Object.freeze({ session: record.run.sessionId, router: record.run.routerId, title: record.run.title,
      ...(record.run.ticketId === undefined ? {} : { ticket: record.run.ticketId }),
      ...(record.run.assignmentId === undefined ? {} : { assignment: record.run.assignmentId }) }) })
}

/**
 * A watchdog *notice* as a signal, which is what the `notify` callback actually has. The persisted record is written
 * after `notify` returns, so reading it there would see the previous pass; the notice name and text are the transition.
 *
 * The wiring must not send the watchdog's own notice *and* this incident for the same transition: choose the incident
 * message, which carries the re-audit demand the watchdog notice does not.
 */
export function raiseFromWatchNotice(run: WatchRun, name: string, text: string, at: string): IncidentSignal | undefined {
  const stalled = name.includes(':stalled:')
  if (!stalled && !name.endsWith(':failed')) return undefined
  const kind = stalled ? 'stalled' as const : /missing/iu.test(text) ? 'missing' as const : 'failed' as const
  return Object.freeze({ kind, detail: incidentLine(text), at, fingerprint: run.id,
    worker: Object.freeze({ session: run.sessionId, router: run.routerId, title: run.title,
      ...(run.ticketId === undefined ? {} : { ticket: run.ticketId }),
      ...(run.assignmentId === undefined ? {} : { assignment: run.assignmentId }) }) })
}

/** A caught interruption as an `aborted` signal; `undefined` when the error is an ordinary refusal the worker answered. */
export function raiseFromAbort(error: unknown, worker: IncidentWorker, at: string): IncidentSignal | undefined {
  const detail = abortOf(error)
  return detail === undefined ? undefined : Object.freeze({ kind: 'aborted' as const, detail, worker, at })
}