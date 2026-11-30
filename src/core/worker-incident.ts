/**
 * Worker incidents: the one place a dispatched worker's trouble becomes a Router re-audit instead of a silence.
 *
 * The round iterator answers *"did this round pass?"*. This module answers a different question: *"can the worker's
 * result be trusted as evidence at all?"* A worker can be interrupted mid-call, ask a question nobody answers, report a
 * capability it does not have, or walk away leaving a VM and three listening ports behind — and a completed turn can
 * still carry every one of those problems. `observeSessionEnd` would accept none of them as a pass, but it cannot see
 * them either: it only knows the session ended.
 *
 * Four deliberate rules, because each protects against a failure that actually happened:
 *
 * 1. **A problem is a record, not a sentence.** Every incident is raised by one fixed code path (a host event, a
 *    watchdog state, the worker's own marker line) with a stable fingerprint. Equal inputs merge into one record with an
 *    occurrence count; different problems stay separate. No model decides whether something counts.
 * 2. **One incident, one demand.** Delivery is idempotent per `(incident, revision)`, and a revision moves only for a
 *    material change: first declaration, a second abort, the third unanswered ask, a new outstanding resource, a
 *    resolution reopening. Repeating the same signal does not re-wake the Router.
 * 3. **Re-audit, never auto-fail.** The incident says the result cannot be accepted as-is and names the round and its
 *    conditions; it does not judge them. The Router re-judges with evidence, then chooses one disposition: resume,
 *    replace, take over, close. `passed` work in the current generation is never un-passed here — voiding it needs a new
 *    generation.
 * 4. **A clean exit is part of the result.** Resources a worker declares stay outstanding until each is reported
 *    released; a session that ends with any outstanding escalates from hygiene to degraded. Reporting the release is
 *    what closes it, not the worker having stopped.
 *
 * Persistence, delivery and the watchdog/answer adapters live in `src/app/worker-incident.ts`; this module owns the
 * decision and is testable without a Store or a Runtime.
 * @module dsh-superagent/src/core/worker-incident
 */
import { key } from './ids.ts'
import type { RoundPhase } from './round-iterator.ts'

export const WORKER_INCIDENT_VERSION = 1

/** Occurrences of the same unanswered question that make it a blocker rather than a single missed reply. */
export const UNANSWERED_ESCALATION_ASKS = 3
/** Evidence lines kept per incident; the Router reads the last three, the panel may read all. */
export const INCIDENT_EVIDENCE_LIMIT = 6
/** Declared resources kept per residue incident. */
export const INCIDENT_RESOURCE_LIMIT = 50
/** Characters kept from one detail or evidence line, so a stack trace cannot fill the store or the Router's queue. */
export const INCIDENT_TEXT_CHARS = 600

/**
 * What went wrong, by the code path that saw it. Never inferred: each value is set by one producer, and `aborted`,
 * `stalled`, `missing` and `failed` are host-observed while `capability-gap`, `unanswered` and `residue` can also be
 * self-reported by the worker.
 */
export const INCIDENT_KINDS = ['aborted', 'unanswered', 'capability-gap', 'residue', 'stalled', 'missing', 'failed'] as const
export type IncidentKind = (typeof INCIDENT_KINDS)[number]

/** How much the incident forbids treating the work as accepted: hygiene is a cleanup, degraded a compromised result. */
export const INCIDENT_SEVERITIES = ['hygiene', 'degraded', 'blocking'] as const
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number]

/** `reaudit-pending` means the Router has been told (or holds the message in its queue) and has not decided yet. */
export const INCIDENT_STATUSES = ['reaudit-pending', 'resolved'] as const
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number]

/**
 * How the Router answered an incident. The first four are the Router's dispatch choices; `reaccepted` is a re-judged
 * pass that cites the incident, and `released` is the worker's own cleanup of declared resources.
 */
export const INCIDENT_DISPOSITIONS = ['resumed', 'replaced', 'taken-over', 'closed', 'reaccepted', 'released'] as const
export type IncidentDisposition = (typeof INCIDENT_DISPOSITIONS)[number]

/** External things a worker can leave behind. A declared resource is outstanding until it is reported released. */
export const RESOURCE_KINDS = ['vm', 'container', 'listener', 'process', 'tempdir', 'other'] as const
export type ResourceKind = (typeof RESOURCE_KINDS)[number]

/** One declared resource and whether its release has been reported. */
export interface IncidentResource {
  readonly ref: string
  readonly kind: ResourceKind
  readonly released: boolean
}

/** The conversation that has the problem; `router` is the Router conversation it reports to, when one was bound. */
export interface IncidentWorker {
  readonly session: string
  readonly router?: string
  readonly title?: string
  readonly ticket?: string
  readonly assignment?: string
}

/** A resource declaration as a signal or a worker marker states it; `released` defaults to false. */
export interface IncidentResourceDraft {
  readonly ref: string
  readonly kind: ResourceKind
  readonly released?: boolean
}

/** One problem as its producer saw it. Merging is by identity, so repeating a signal is safe. */
export interface IncidentSignal {
  readonly kind: IncidentKind
  readonly detail: string
  readonly worker: IncidentWorker
  readonly at: string
  /** Defaults to the kind's own rule; a producer may only raise it, never lower it silently. */
  readonly severity?: IncidentSeverity
  /** Stable identity within a session; defaults by kind (question text, capability, one environment, one turn stream). */
  readonly fingerprint?: string
  /** For `unanswered`: the question that went unanswered, which also forms the fingerprint. */
  readonly question?: string
  /** For `capability-gap`: the missing capability, which also forms the fingerprint. */
  readonly capability?: string
  /** For `residue`: the resources declared so far. Merged by ref; a released resource stays released. */
  readonly resources?: readonly IncidentResourceDraft[]
  /** Extra evidence lines, appended after the detail, deduplicated and bounded. */
  readonly evidence?: readonly string[]
  /** The round this conversation was doing, when the caller knows it. */
  readonly round?: string
  /** The round iterator run id, so a re-audit call template can name it. */
  readonly run?: string
}

/** The Router's recorded answer to an incident. `note` is why, in the resolver's own words. */
export interface IncidentResolution {
  readonly disposition: IncidentDisposition
  readonly note: string
  readonly at: string
}

/** One durable incident. `revision` moves only on a material change, which is what makes delivery idempotent. */
export interface IncidentRecord {
  readonly version: 1
  readonly id: string
  readonly fingerprint: string
  readonly kind: IncidentKind
  readonly severity: IncidentSeverity
  readonly status: IncidentStatus
  readonly worker: IncidentWorker
  readonly detail: string
  readonly evidence: readonly string[]
  readonly occurrences: number
  readonly firstAt: string
  readonly lastAt: string
  readonly revision: number
  /** The revision a host actually delivered; absent when no Router was reachable yet, so a later host still delivers it. */
  readonly notifiedRevision?: number
  readonly resources?: readonly IncidentResource[]
  readonly round?: string
  readonly run?: string
  readonly resolution?: IncidentResolution
}

/** A contract violation in an argument or in stored state. Never caught to "repair" state silently. */
export class WorkerIncidentError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkerIncidentError' }
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = { hygiene: 0, degraded: 1, blocking: 2 }

/** Which occurrence counts of a kind are worth another Router message. One problem must not become a stream. */
const MILESTONES: Record<IncidentKind, readonly number[]> = {
  aborted: [1, 2],
  unanswered: [1, UNANSWERED_ESCALATION_ASKS],
  'capability-gap': [1],
  residue: [1],
  stalled: [1],
  missing: [1],
  failed: [1],
}

const ROUND_PHASES: readonly RoundPhase[] = ['pending', 'active', 'intervening', 'passed', 'blocked']

const asText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new WorkerIncidentError(`${label} must be a non-empty string`)
  return value.trim()
}
const asCount = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new WorkerIncidentError(`${label} must be a non-negative safe integer`)
  return value
}
const asTimestamp = (value: unknown, label: string): string => {
  const text = asText(value, label)
  if (Number.isNaN(Date.parse(text))) throw new WorkerIncidentError(`${label} must be an ISO timestamp`)
  return text
}
const asKind = (value: unknown): IncidentKind => {
  if (!INCIDENT_KINDS.includes(value as IncidentKind)) throw new WorkerIncidentError('incident kind is invalid')
  return value as IncidentKind
}
const asSeverity = (value: unknown): IncidentSeverity => {
  if (!INCIDENT_SEVERITIES.includes(value as IncidentSeverity)) throw new WorkerIncidentError('incident severity is invalid')
  return value as IncidentSeverity
}
const asStatus = (value: unknown): IncidentStatus => {
  if (!INCIDENT_STATUSES.includes(value as IncidentStatus)) throw new WorkerIncidentError('incident status is invalid')
  return value as IncidentStatus
}
const asResourceKind = (value: unknown): ResourceKind => {
  if (!RESOURCE_KINDS.includes(value as ResourceKind)) throw new WorkerIncidentError('resource kind is invalid')
  return value as ResourceKind
}
/** Collapse a thrown value or multi-line text into one trimmed, bounded line. */
export function incidentLine(value: unknown, max = INCIDENT_TEXT_CHARS): string {
  const text = value instanceof Error ? `${value.name}: ${value.message}` : String(value)
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(1, max - 1))}…`
}
const clip = incidentLine
/** Case-, spacing- and punctuation-insensitive form used only for identity, never for display. */
const normalise = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').replace(/[.。!！?？;；:：,，]+$/u, '').trim()
const maxSeverity = (a: IncidentSeverity, b: IncidentSeverity): IncidentSeverity => SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b

function normaliseWorker(value: unknown): IncidentWorker {
  if (typeof value !== 'object' || value === null) throw new WorkerIncidentError('worker must be an object')
  const raw = value as Record<string, unknown>
  const optional = (name: string): string | undefined => raw[name] === undefined ? undefined : asText(raw[name], `worker.${name}`)
  const router = optional('router')
  const title = optional('title')
  const ticket = optional('ticket')
  const assignment = optional('assignment')
  return Object.freeze({
    session: asText(raw.session, 'worker.session'),
    ...(router === undefined ? {} : { router }),
    ...(title === undefined ? {} : { title }),
    ...(ticket === undefined ? {} : { ticket }),
    ...(assignment === undefined ? {} : { assignment }),
  })
}

/** The stable identity of a signal's incident: one session, one kind, one fingerprint. */
export function incidentIdentity(signal: IncidentSignal): { readonly id: string; readonly fingerprint: string } {
  const worker = normaliseWorker(signal.worker)
  const kind = asKind(signal.kind)
  const explicit = typeof signal.fingerprint === 'string' ? signal.fingerprint.trim() : ''
  const fingerprint = clip(explicit !== '' ? explicit
    : kind === 'unanswered' ? normalise(signal.question ?? signal.detail)
      : kind === 'capability-gap' ? normalise(signal.capability ?? signal.detail)
        : kind === 'residue' ? 'environment' : 'turn', 200)
  if (fingerprint === '') throw new WorkerIncidentError('incident fingerprint must be non-empty')
  return Object.freeze({ fingerprint, id: key('worker-incident', worker.session, kind, fingerprint) })
}

/** The severity a kind and occurrence count imply, before any producer-supplied or concluded escalation. */
export function severityFor(kind: IncidentKind, occurrences: number): IncidentSeverity {
  switch (kind) {
    case 'aborted': case 'stalled': case 'missing': case 'failed': return 'blocking'
    case 'unanswered': return occurrences >= UNANSWERED_ESCALATION_ASKS ? 'blocking' : 'degraded'
    case 'capability-gap': return 'degraded'
    case 'residue': return 'hygiene'
  }
}

function mergeResources(existing: readonly IncidentResource[] | undefined, drafts: readonly IncidentResourceDraft[] | undefined):
  readonly IncidentResource[] | undefined {
  if (existing === undefined && drafts === undefined) return undefined
  const byRef = new Map<string, IncidentResource>()
  for (const item of existing ?? []) byRef.set(item.ref, item)
  for (const draft of drafts ?? []) {
    if (typeof draft !== 'object' || draft === null) throw new WorkerIncidentError('resource declaration must be an object')
    const ref = asText(draft.ref, 'resource ref')
    const previous = byRef.get(ref)
    byRef.set(ref, Object.freeze({ ref, kind: draft.kind === undefined ? previous?.kind ?? 'other' : asResourceKind(draft.kind),
      released: previous?.released === true || draft.released === true }))
  }
  if (byRef.size > INCIDENT_RESOURCE_LIMIT) throw new WorkerIncidentError(`an incident may declare at most ${INCIDENT_RESOURCE_LIMIT} resources`)
  return Object.freeze([...byRef.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
}

const resourceSignature = (resources: readonly IncidentResource[] | undefined): string =>
  resources === undefined ? '' : JSON.stringify(resources.map(item => [item.ref, item.released]))

function appendEvidence(existing: readonly string[], lines: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const kept: string[] = []
  for (const line of [...existing, ...lines]) {
    const one = clip(line)
    if (one === '' || seen.has(one)) continue
    seen.add(one)
    kept.push(one)
  }
  return Object.freeze(kept.slice(-INCIDENT_EVIDENCE_LIMIT))
}

/** A record after a signal was merged into it, plus whether the Router has something new to read. */
export interface RaisedIncident {
  readonly record: IncidentRecord
  readonly deliver: boolean
}

/**
 * Merge one signal into an incident (or create it) and say whether this changed anything the Router must read.
 *
 * Identity is the session, kind and fingerprint. Equal signals increment `occurrences` without a new delivery until a
 * milestone is crossed; a severity, status or resource-set change always delivers. A resolved incident reopens here,
 * because a problem that comes back is not history.
 */
export function raiseIncident(existing: IncidentRecord | undefined, signal: IncidentSignal): RaisedIncident {
  const at = asTimestamp(signal.at, 'at')
  const kind = asKind(signal.kind)
  const detail = clip(asText(signal.detail, 'detail'))
  const worker = normaliseWorker(signal.worker)
  const identity = incidentIdentity({ ...signal, worker, kind, detail })
  const resources = mergeResources(existing?.resources, signal.resources)
  const extra = (signal.evidence ?? []).map(line => clip(asText(line, 'evidence')))
  if (existing === undefined) {
    if (kind !== 'residue' && resources !== undefined) throw new WorkerIncidentError('only a residue incident may declare resources')
    const record: IncidentRecord = Object.freeze({
      version: WORKER_INCIDENT_VERSION, id: identity.id, fingerprint: identity.fingerprint, kind,
      severity: signal.severity === undefined ? severityFor(kind, 1) : maxSeverity(severityFor(kind, 1), asSeverity(signal.severity)),
      status: 'reaudit-pending', worker, detail, evidence: appendEvidence([], [detail, ...extra]),
      occurrences: 1, firstAt: at, lastAt: at, revision: 1,
      ...(resources === undefined ? {} : { resources }),
      ...(signal.round === undefined ? {} : { round: asText(signal.round, 'round') }),
      ...(signal.run === undefined ? {} : { run: asText(signal.run, 'run') }),
    })
    return Object.freeze({ record, deliver: true })
  }
  if (existing.id !== identity.id) throw new WorkerIncidentError('incident signal does not match the record it was raised against')
  if (kind !== 'residue' && signal.resources !== undefined) throw new WorkerIncidentError('only a residue incident may declare resources')
  const occurrences = existing.occurrences + 1
  const severity = signal.severity === undefined ? maxSeverity(existing.severity, severityFor(kind, occurrences))
    : maxSeverity(existing.severity, asSeverity(signal.severity))
  const status: IncidentStatus = 'reaudit-pending'
  const reopened = existing.status === 'resolved'
  const resourcesChanged = resourceSignature(resources) !== resourceSignature(existing.resources)
  const material = reopened || severity !== existing.severity || MILESTONES[kind].includes(occurrences) || resourcesChanged
  const revision = material ? existing.revision + 1 : existing.revision
  const record: IncidentRecord = Object.freeze({
    ...existing, kind, severity, status, occurrences, lastAt: at, revision,
    evidence: appendEvidence(existing.evidence, [detail, ...extra]),
    ...(resources === undefined ? {} : { resources }),
    ...(signal.round === undefined ? {} : { round: asText(signal.round, 'round') }),
    ...(signal.run === undefined ? {} : { run: asText(signal.run, 'run') }),
  })
  return Object.freeze({ record, deliver: revision > (existing.notifiedRevision ?? 0) })
}

/**
 * Conclude a session for every incident still outstanding on it. An unanswered question becomes a blocker (nobody is
 * left to answer), and declared-but-unreleased resources become degraded (the environment is not clean). One escalation
 * per incident, and only when the severity actually moves.
 */
export function concludeIncident(record: IncidentRecord, at: string): RaisedIncident {
  const when = asTimestamp(at, 'at')
  if (record.status === 'resolved') return Object.freeze({ record, deliver: false })
  const outstanding = record.kind === 'residue' && (record.resources?.some(item => !item.released) ?? false)
  const floor: IncidentSeverity = outstanding ? 'degraded' : record.kind === 'unanswered' ? 'blocking' : 'hygiene'
  const severity = maxSeverity(record.severity, floor)
  if (severity === record.severity) return Object.freeze({ record, deliver: false })
  const next: IncidentRecord = Object.freeze({ ...record, severity, lastAt: when, revision: record.revision + 1 })
  return Object.freeze({ record: next, deliver: true })
}

/** Record the Router's decision. Idempotent for an already-resolved incident; a later recurrence reopens it. */
export function resolveIncident(record: IncidentRecord, disposition: IncidentDisposition, note: string, at: string): IncidentRecord {
  if (!INCIDENT_DISPOSITIONS.includes(disposition)) throw new WorkerIncidentError('incident disposition is invalid')
  const text = clip(asText(note, 'note'), 300)
  const when = asTimestamp(at, 'at')
  // The first decision is the recorded one; a conflicting later one is refused rather than overwritten.
  if (record.status === 'resolved') {
    if (record.resolution?.disposition === disposition && record.resolution.note === text) return record
    throw new WorkerIncidentError(`incident ${record.id} is already resolved as ${record.resolution?.disposition ?? 'unknown'}`)
  }
  if (disposition === 'released' && !(record.resources !== undefined && record.resources.every(item => item.released))) {
    throw new WorkerIncidentError('a released disposition needs every declared resource reported released')
  }
  return Object.freeze({ ...record, status: 'resolved', resolution: Object.freeze({ disposition, note: text, at: when }) })
}

/**
 * Mark declared resources released. Reports may arrive one at a time; the incident closes itself when the last one is
 * released, with the `released` disposition — no Router decision is owed for a worker that cleaned up its own mess.
 */
export function releaseResources(record: IncidentRecord, refs: readonly string[], at: string): IncidentRecord {
  if (record.kind !== 'residue' || record.resources === undefined) throw new WorkerIncidentError('only a residue incident has resources to release')
  const wanted = new Set(refs.map(ref => asText(ref, 'resource ref')))
  if (wanted.size === 0) throw new WorkerIncidentError('at least one resource ref is required')
  let changed = false
  const resources = record.resources.map(item => {
    if (!wanted.has(item.ref) || item.released) return item
    changed = true
    return Object.freeze({ ...item, released: true })
  })
  if (!changed) return record
  const all = resources.every(item => item.released)
  const closing = all && record.status !== 'resolved'
  return Object.freeze({ ...record, resources: Object.freeze(resources),
    ...(closing ? { status: 'resolved' as const,
      resolution: Object.freeze({ disposition: 'released' as const, note: 'Every declared resource was reported released', at: asTimestamp(at, 'at') }) } : {}) })
}

/** A round as this module needs to see it: what to re-judge, and whether that generation can still be judged. */
export interface RoundView {
  readonly id: string
  readonly phase: RoundPhase
  readonly attempts: number
  readonly maxAttempts: number
  readonly acceptance: readonly { readonly id: string; readonly statement: string }[]
  readonly title?: string
  readonly run?: string
}

/** What the Router must do next: judge again, resolve an intervention, open a new generation, or just decide. */
export type ReauditAction = 'rejudge' | 'resume-or-block' | 'new-generation' | 'dispatch-decision'

/** One disposition the Router may record, with one sentence on what choosing it means. */
export interface ReauditOption {
  readonly disposition: IncidentDisposition
  readonly use: string
}

/** The Router-facing demand produced by one incident and the round it touched. Data, so a tool can return it unchanged. */
export interface ReauditPlan {
  readonly action: ReauditAction
  readonly phase?: RoundPhase
  readonly round?: string
  readonly conditions: readonly string[]
  /** A JSON call template the Router fills in; present only when the run id is known and the action is `rejudge`. */
  readonly call?: string
  readonly options: readonly ReauditOption[]
  readonly forbid: string
}

const ROUTER_OPTIONS: readonly ReauditOption[] = Object.freeze([
  Object.freeze({ disposition: 'resumed' as const, use: 'send the existing worker a corrective instruction that targets the incident, then let it continue' }),
  Object.freeze({ disposition: 'replaced' as const, use: 'give the remaining work to a different worker; the faulty one stops' }),
  Object.freeze({ disposition: 'taken-over' as const, use: 'do the remaining work in this Router conversation' }),
  Object.freeze({ disposition: 'closed' as const, use: 'stop the work and report what a person must change' }),
])
const FORBID = 'Do not accept the worker\'s own summary as proof, do not advance to the next round, and do not report the round as done. '
  + 'A pass needs evidence that still holds after this incident; `reaccepted` is the only passing disposition, and it cites the evidence.'

/**
 * Build the re-audit demand for one incident and the round it touched. The phase decides the mechanic: an active round
 * is re-judged, an intervening one is resumed or blocked, and a passed or blocked round can only be voided by a new
 * generation — this module never silently un-passes accepted work.
 */
export function reauditPlan(record: IncidentRecord, round?: RoundView): ReauditPlan {
  if (round === undefined) {
    return Object.freeze({ action: 'dispatch-decision', conditions: Object.freeze([]), options: ROUTER_OPTIONS, forbid: FORBID,
      ...(record.round === undefined ? {} : { round: record.round }) })
  }
  const id = asText(round.id, 'round.id')
  if (!ROUND_PHASES.includes(round.phase)) throw new WorkerIncidentError('round phase is invalid')
  if (!Array.isArray(round.acceptance) || round.acceptance.length === 0) throw new WorkerIncidentError('round acceptance must be a non-empty array')
  const conditions = Object.freeze(round.acceptance.map(condition => asText(condition?.id, 'round condition id')))
  const action: ReauditAction = round.phase === 'active' ? 'rejudge' : round.phase === 'intervening' ? 'resume-or-block'
    : round.phase === 'pending' ? 'dispatch-decision' : 'new-generation'
  const run = round.run?.trim()
  const call = action === 'rejudge' && run !== undefined && run !== ''
    ? JSON.stringify({ tool: 'orchestrator_round', args: { action: 'judge', run, round: id, judge: 'router',
      results: conditions.map(condition => ({ condition, status: 'fail',
        evidence: `Fill in what you observed. If this condition still holds despite incident ${record.id}, change the status to pass and cite the evidence that proves it; otherwise keep fail and cite the incident.` })) } })
    : undefined
  return Object.freeze({ action, phase: round.phase, round: id, conditions,
    ...(call === undefined ? {} : { call }), options: ROUTER_OPTIONS, forbid: FORBID })
}

const workerLabel = (record: IncidentRecord): string =>
  record.worker.title === undefined ? record.worker.session : `"${record.worker.title}" (${record.worker.session})`

/**
 * The Router's directive, in plain language. It says what the incident is, that it is not a status report, which round
 * is affected and how that phase must be handled, and which dispositions exist. It never names a verdict itself.
 */
export function incidentDirective(record: IncidentRecord, plan: ReauditPlan): string {
  const rows = [
    `Worker incident ${record.id}: ${record.kind}, severity ${record.severity}, ${record.occurrences} occurrence(s), on ${workerLabel(record)}.`,
    record.detail,
    'This is not a status report. Do not accept, advance, or report the worker\'s result until you re-audit it.',
  ]
  if (plan.action === 'rejudge') {
    rows.push(`Round ${plan.round} is active. Re-judge it now with orchestrator_round judge, covering: ${plan.conditions.join(', ')}. `
      + 'A condition this incident undermines is a fail whose evidence is this incident; a condition that still holds needs evidence saying why.')
  } else if (plan.action === 'resume-or-block') {
    rows.push(`Round ${plan.round} is intervening. Resolve it now: orchestrator_round finish resume after a corrective instruction that targets the incident, `
      + 'consuming the next attempt; or finish block, naming what a person must change.')
  } else if (plan.action === 'new-generation') {
    rows.push(`Round ${plan.round} is ${plan.phase ?? 'not active'} in this generation, so it cannot be un-passed here. `
      + `If this incident voids its acceptance, open a new generation naming the invalidated condition (${plan.conditions.join(', ') || 'the affected one'}); `
      + 'otherwise say in the re-audit why the acceptance still stands. Do not silently continue.')
  } else if (plan.round !== undefined) {
    rows.push(`Round ${plan.round} is bound to this conversation, but its state was not supplied: read the run with orchestrator_round status before deciding.`)
  } else {
    rows.push('No round is bound to this conversation. Decide what the work needs.')
  }
  const outstanding = record.resources?.filter(item => !item.released) ?? []
  if (outstanding.length) rows.push(`Outstanding declared resources: ${outstanding.map(item => `${item.ref} (${item.kind})`).join(', ')}. `
    + 'A worker that stopped has not cleaned up; do not call the result clean until each is reported released or you accept it explicitly.')
  rows.push(`Choose one disposition and record it: ${plan.options.map(option => `${option.disposition} = ${option.use}`).join('; ')}.`)
  rows.push(`Evidence: ${record.evidence.slice(-3).join(' | ')}`)
  if (plan.call !== undefined) rows.push(`Call template (fill in what you observed): ${plan.call}`)
  rows.push(plan.forbid)
  return rows.join('\n')
}

/** The Router message body, in the same JSON convention as `worker_failure` and `worker_stalled`. */
export function incidentRelay(record: IncidentRecord, plan: ReauditPlan): Record<string, unknown> {
  const outstanding = record.resources?.filter(item => !item.released) ?? []
  return {
    kind: 'worker_incident',
    incident: record.id,
    incident_kind: record.kind,
    severity: record.severity,
    status: record.status,
    session: record.worker.session,
    ...(record.worker.title === undefined ? {} : { title: record.worker.title }),
    ...(record.worker.ticket === undefined ? {} : { ticket: record.worker.ticket }),
    ...(record.worker.assignment === undefined ? {} : { assignment: record.worker.assignment }),
    ...(record.round === undefined ? {} : { round: record.round }),
    occurrences: record.occurrences,
    detail: record.detail,
    evidence: record.evidence.slice(-3),
    ...(outstanding.length === 0 ? {} : { resources: outstanding.map(item => ({ ref: item.ref, kind: item.kind })) }),
    reaudit: plan,
    directive: incidentDirective(record, plan),
    note: 'Recorded by a fixed code path or by the worker itself, never by a model guessing. The worker may still be running: '
      + 'the incident says its result cannot be accepted as-is. Re-audit the round, then record one disposition.',
  }
}

/**
 * The last line of a worker's answer that asks something. Conservative on purpose: a question mark at the end, or one
 * of the explicit Chinese request markers. A code sample is not a question, and this is only consulted when the worker
 * has gone idle without delivering a result.
 */
export function questionOf(text: string): string | undefined {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  const request = /(?:是否|能否|可否|请确认|请问|需要你|等你(?:决定|回复|确认)?|待你(?:决定|回复|确认)?)/u
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!
    if (/[?？]$/u.test(line) || request.test(line)) return incidentLine(line, 300)
  }
  return undefined
}

/** One self-report line a worker wrote into its answer, parsed. */
export interface IncidentMarkerReport {
  readonly kind: 'capability-gap' | 'unanswered' | 'residue'
  readonly detail: string
  readonly capability?: string
  readonly question?: string
  readonly resources?: readonly IncidentResourceDraft[]
  readonly released?: readonly string[]
  readonly severity?: IncidentSeverity
}

const MARKER = /^\s*INCIDENT\s+(\{[^\n]*\})\s*$/iu

/**
 * Read the worker's own incident markers, one JSON object per `INCIDENT {...}` line.
 *
 * This exists because not every worker has an incident tool: a direct worker, a role-card-restricted worker, or a
 * conversation created by an older build can still state a capability gap or a leftover VM in its answer. A malformed
 * line is counted, never guessed at.
 */
export function readIncidentMarkers(text: string): { readonly reports: readonly IncidentMarkerReport[]; readonly malformed: number } {
  const reports: IncidentMarkerReport[] = []
  let malformed = 0
  for (const line of text.split(/\r?\n/u)) {
    const match = MARKER.exec(line)
    if (match === null) continue
    if (reports.length >= 20) { malformed++; continue }
    try {
      const raw = JSON.parse(match[1]!) as Record<string, unknown>
      const kind = raw.kind
      if (kind !== 'capability-gap' && kind !== 'unanswered' && kind !== 'residue') { malformed++; continue }
      const detail = typeof raw.detail === 'string' ? raw.detail.trim() : ''
      const resources = Array.isArray(raw.resources) ? raw.resources.map(item => {
        if (typeof item !== 'object' || item === null) throw new Error('resource must be an object')
        const value = item as Record<string, unknown>
        return { ref: asText(value.ref, 'resource ref'), kind: asResourceKind(value.kind) }
      }) : undefined
      const released = Array.isArray(raw.released) ? raw.released.map(ref => asText(ref, 'released ref')) : undefined
      const capability = raw.capability === undefined ? undefined : asText(raw.capability, 'capability')
      const question = raw.question === undefined ? undefined : asText(raw.question, 'question')
      const severity = raw.severity === undefined ? undefined : asSeverity(raw.severity)
      if (kind === 'residue' && detail === '' && resources === undefined && released === undefined) { malformed++; continue }
      if (kind !== 'residue' && released !== undefined) { malformed++; continue }
      if (kind !== 'residue' && detail === '' && question === undefined) { malformed++; continue }
      reports.push(Object.freeze({ kind, detail: incidentLine(detail), ...(capability === undefined ? {} : { capability }),
        ...(question === undefined ? {} : { question }), ...(resources === undefined ? {} : { resources: Object.freeze(resources) }),
        ...(released === undefined ? {} : { released: Object.freeze(released) }), ...(severity === undefined ? {} : { severity }) }))
    } catch { malformed++ }
  }
  return { reports: Object.freeze(reports), malformed }
}

/**
 * Remove the worker's incident marker lines from an answer before relaying it, so the Router reads the answer and the
 * incident, not a JSON line in prose. A marker line is the only thing removed; nothing else in the text is touched.
 */
export function stripIncidentMarkers(text: string): string {
  return text.split(/\r?\n/u).filter(line => MARKER.exec(line) === null).join('\n').trim()
}

/**
 * Whether a caught error is an interruption of the call rather than a refusal it answered. The caller uses this to raise
 * `aborted`; a modelled refusal is not an incident, which is why the match is narrow.
 */
export function abortOf(error: unknown): string | undefined {
  const record = error as { name?: unknown; message?: unknown } | null
  const name = typeof record?.name === 'string' ? record.name : ''
  const message = error instanceof Error ? error.message : typeof record?.message === 'string' ? record.message : String(error)
  if (name === 'AbortError') return incidentLine(message === '' ? 'the call was aborted' : message, 300)
  if (/(?:operation was aborted|the call was aborted|turn was interrupted|interrupted by abort)/iu.test(message)) return incidentLine(message, 300)
  return undefined
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function parseResources(value: unknown): readonly IncidentResource[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > INCIDENT_RESOURCE_LIMIT) {
    throw new WorkerIncidentError(`resources must be an array of 1..${INCIDENT_RESOURCE_LIMIT} entries`)
  }
  const seen = new Set<string>()
  return Object.freeze(value.map(item => {
    if (!isObject(item)) throw new WorkerIncidentError('resource is malformed')
    const ref = asText(item.ref, 'resource ref')
    if (seen.has(ref)) throw new WorkerIncidentError(`duplicate resource ref: ${ref}`)
    seen.add(ref)
    if (typeof item.released !== 'boolean') throw new WorkerIncidentError('resource released must be a boolean')
    return Object.freeze({ ref, kind: asResourceKind(item.kind), released: item.released })
  }))
}

function parseResolution(value: unknown): IncidentResolution {
  if (!isObject(value)) throw new WorkerIncidentError('resolution is malformed')
  if (!INCIDENT_DISPOSITIONS.includes(value.disposition as IncidentDisposition)) throw new WorkerIncidentError('resolution disposition is invalid')
  return Object.freeze({ disposition: value.disposition as IncidentDisposition, note: asText(value.note, 'resolution note'),
    at: asTimestamp(value.at, 'resolution at') })
}

/**
 * Parse stored or caller-supplied state strictly. Malformed or version-mismatched state throws; it is never replaced
 * with a success-shaped default, and the id is recomputed from its own identity fields so a renamed record is caught.
 */
export function parseIncident(input: unknown): IncidentRecord {
  if (!isObject(input)) throw new WorkerIncidentError('incident must be an object')
  if (input.version !== WORKER_INCIDENT_VERSION) throw new WorkerIncidentError('unsupported incident state version')
  const worker = normaliseWorker(input.worker)
  const kind = asKind(input.kind)
  const fingerprint = asText(input.fingerprint, 'fingerprint')
  const id = asText(input.id, 'id')
  const identity = incidentIdentity({ kind, detail: 'identity', worker, at: '1970-01-01T00:00:00.000Z', fingerprint })
  if (identity.id !== id) throw new WorkerIncidentError('incident id does not match its identity')
  const severity = asSeverity(input.severity)
  const status = asStatus(input.status)
  const detail = asText(input.detail, 'detail')
  if (!Array.isArray(input.evidence) || input.evidence.length === 0 || input.evidence.length > 20) {
    throw new WorkerIncidentError('evidence must be an array of 1..20 non-empty lines')
  }
  const evidence = Object.freeze(input.evidence.map(line => asText(line, 'evidence')))
  const occurrences = asCount(input.occurrences, 'occurrences')
  if (occurrences < 1) throw new WorkerIncidentError('occurrences must be at least 1')
  const firstAt = asTimestamp(input.firstAt, 'firstAt')
  const lastAt = asTimestamp(input.lastAt, 'lastAt')
  if (Date.parse(lastAt) < Date.parse(firstAt)) throw new WorkerIncidentError('lastAt is before firstAt')
  const revision = asCount(input.revision, 'revision')
  if (revision < 1) throw new WorkerIncidentError('revision must be at least 1')
  const notifiedRevision = input.notifiedRevision === undefined ? undefined : asCount(input.notifiedRevision, 'notifiedRevision')
  if (notifiedRevision !== undefined && notifiedRevision > revision) throw new WorkerIncidentError('notifiedRevision is ahead of revision')
  const resources = input.resources === undefined ? undefined : parseResources(input.resources)
  if (kind !== 'residue' && resources !== undefined) throw new WorkerIncidentError('only a residue incident carries resources')
  const round = input.round === undefined ? undefined : asText(input.round, 'round')
  const run = input.run === undefined ? undefined : asText(input.run, 'run')
  const resolution = input.resolution === undefined ? undefined : parseResolution(input.resolution)
  if (status === 'resolved' && resolution === undefined) throw new WorkerIncidentError('a resolved incident needs a resolution')
  if (resolution?.disposition === 'released' && !(resources !== undefined && resources.every(item => item.released))) {
    throw new WorkerIncidentError('a released resolution needs every declared resource released')
  }
  return Object.freeze({ version: WORKER_INCIDENT_VERSION, id, fingerprint, kind, severity, status, worker, detail,
    evidence, occurrences, firstAt, lastAt, revision,
    ...(notifiedRevision === undefined ? {} : { notifiedRevision }),
    ...(resources === undefined ? {} : { resources }),
    ...(round === undefined ? {} : { round }), ...(run === undefined ? {} : { run }),
    ...(resolution === undefined ? {} : { resolution }) })
}