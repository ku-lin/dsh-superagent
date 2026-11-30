/** Reusable proactive-agent core: model, ports, engine and in-memory repositories. */
export * from './model.ts'
export * from './ports.ts'
export { Engine, type EngineForExecutor, type EngineForMainSession, type EngineForPeople, type EngineForSettings, type EngineForSources,
  type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport } from './engine.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type Reason, type ReasonCode } from './reasons.ts'
export { MemoryRepositories } from './memory.ts'
export { canRetry, ticketStage, type TicketStage } from './stage.ts'
export { key } from './ids.ts'
// Claims: a ticket declares what it will write, so two workers cannot quietly edit the same file.
export {
  CONFLICT_HINT,
  claimHit,
  conflictsWith,
  denyText,
  displayPath,
  fsConflict,
  normalizeClaims,
  overlaps,
  under,
  type Claim,
} from './claims.ts'
// Round iterator: a goal's ordered rounds, each with its own acceptance conditions, advanced only on a passing verdict.
export {
  ROUND_ITERATOR_VERSION, DEFAULT_MAX_ATTEMPTS, RoundIteratorError, defineRounds, createIterator,
  currentRound, nextPending, summary, directiveFor, startRound, bindSession, recordVerdict, observeSessionEnd,
  resumeRound, blockRound, parseIteratorState,
  type RoundCondition, type RoundSpec, type RoundPhase, type ConditionResult, type RoundVerdict,
  type RoundRecord, type Intervention, type IteratorState,
} from './round-iterator.ts'
// Patrol: a set of findings keyed by a stable id, so an unchanged set costs nothing.
export {
  findings,
  nextDue,
  reportedMap,
  signatureOf,
  tick,
  type DeliverySnapshot,
  type Finding,
  type PatrolInput,
  type PatrolOptions,
  type ReplySnapshot,
  type TickResult,
  type WaitingSnapshot,
  type WorkerSnapshot,
} from './patrol.ts'
// Worker incidents: a worker's trouble becomes a Router re-audit, never a silence.
export {
  WORKER_INCIDENT_VERSION, UNANSWERED_ESCALATION_ASKS, INCIDENT_EVIDENCE_LIMIT, INCIDENT_RESOURCE_LIMIT,
  INCIDENT_TEXT_CHARS, INCIDENT_KINDS, INCIDENT_SEVERITIES, INCIDENT_STATUSES, INCIDENT_DISPOSITIONS, RESOURCE_KINDS,
  WorkerIncidentError, incidentLine, incidentIdentity, severityFor, raiseIncident, concludeIncident, resolveIncident,
  releaseResources, reauditPlan, incidentDirective, incidentRelay, questionOf, readIncidentMarkers, stripIncidentMarkers,
  abortOf, parseIncident,
  type IncidentKind, type IncidentSeverity, type IncidentStatus, type IncidentDisposition, type ResourceKind,
  type IncidentResource, type IncidentWorker, type IncidentResourceDraft, type IncidentSignal, type IncidentResolution,
  type IncidentRecord, type RaisedIncident, type RoundView, type ReauditAction, type ReauditOption, type ReauditPlan,
  type IncidentMarkerReport,
} from './worker-incident.ts'
