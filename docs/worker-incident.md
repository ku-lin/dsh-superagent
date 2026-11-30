# Worker incidents: a problem must come back to the Router

This document answers one question: when a dispatched worker goes wrong, how does the Router hear about it and how does it
re-audit the round instead of the problem waiting for a person to notice?

It records what is implemented, what counts as "wrong", how a signal becomes one durable incident (not a stream of
messages), which delivery path the Router reads it on, what the Router is asked to do, how it was verified, and what is
deliberately **not** claimed.

The self-contained pieces are `src/core/worker-incident.ts` (decision rules), `src/app/worker-incident.ts` (durable
ledger, delivery, watchdog/answer adapters) and `tests/worker-incident.spec.ts`. `src/app/runtime.ts` is **not** modified
by this line; the wiring below is a recipe, applied when that file's window opens.

## The five answers

### 1. What counts as "the worker has a problem"

There are seven kinds, and each one has exactly one producer. None is inferred by a model:

| Kind | Producer | Meaning |
| --- | --- | --- |
| `aborted` | host / tool catch via `abortOf` | the call or the turn was interrupted mid-work; the result is unreliable |
| `unanswered` | watchdog `:idle:` branch via `whenUnanswered` | the worker ended on a question and nobody answered within the grace window |
| `capability-gap` | worker's own `INCIDENT {...}` marker | it cannot do part of the assignment (missing tool, model, policy) |
| `residue` | worker's own marker, with `resources` / `released` | it declared a VM, container, listener, process or temp dir; outstanding until released |
| `stalled` | watchdog state `stalled` | an unanswered watchdog probe/resume |
| `missing` | watchdog state `failed`, reason says missing | the conversation disappeared twice |
| `failed` | watchdog state `failed` | the recovery budget was spent for another reason |

Two rules keep this from becoming a second opinion about acceptance:

- **A completed turn is not a healthy turn.** The incident exists precisely because `observeSessionEnd` only knows the
  session ended; the incident carries what else was true.
- **The module never judges conditions.** It names the affected round and its conditions and says they must be re-judged
  with evidence. It never marks a condition pass or fail itself.

### 2. How one problem stays one problem

Identity is `(session, kind, fingerprint)`: the id is `key('worker-incident', session, kind, fingerprint)`.

- `unanswered` fingerprints on the **normalised question** (case, spacing and trailing punctuation removed), so three
  asks of the same question are one record with `occurrences: 3`.
- `capability-gap` fingerprints on the capability name.
- `residue` fingerprints on the environment: one session has at most one environment record; declarations merge by
  `ref`, and a released resource stays released.
- `aborted`, `stalled`, `missing`, `failed` fingerprint on the caller's stable handle (the watchdog run id for watchdog
  states), so repeats merge.

A **revision** moves only for a material change: first declaration, the second abort, the third unanswered ask, a new
outstanding resource, a severity change, or a resolution reopening. Repeating the same signal increments `occurrences`
without a new revision, so the Router is not woken per occurrence.

Severity follows the kind, not the model's mood:

- `blocking`: `aborted`, `stalled`, `missing`, `failed`, and `unanswered` at 3+ asks.
- `degraded`: `unanswered` at 1–2 asks, `capability-gap`, and a `residue` whose session ended with unreleased resources.
- `hygiene`: `residue` while the worker is still running and may still clean up.

`concludeSession` applies the close-out rules once per incident: an unanswered question becomes `blocking` (nobody is
left to answer), and declared-but-unreleased resources become `degraded` (the environment is not clean). Neither
conclusion notifies twice.

Stored state is parsed strictly. A record whose id does not match its own identity fields, whose status is `resolved`
without a resolution, or whose `released` resolution has an unreleased resource is reported as corrupt — never repaired
into something that looks fine.

### 3. Which path the notification takes

The runner writes the incident and queues the Router message **in one transaction**:

1. `WorkerIncidentLog.raise` merges the signal and writes `worker-incident:<id>`.
2. When the revision crossed a milestone it calls `notifyRouter(requestId, text, routerId)` with
   `requestId = worker-incident:<id>:<revision>`.
3. In production that callback is `Sessions.routerMessage(...)`, which enqueues the existing durable `relay` effect with
   `queue: true` and the worker's Router id. A stopped Router holds the message instead of being woken by it; a restart
   keeps it (the row is SQLite); the same request id is deduplicated.
4. `notifiedRevision` is persisted in the same transaction, so a second process over the same store cannot deliver the
   same revision again, and a crash leaves both the record and the message or neither.
5. The message body is the same JSON convention as `worker_failure` / `worker_stalled`:
   `{"kind":"worker_incident", ... "reaudit": {...}, "directive": "..."}`.

An unreadable host (no `notifyRouter`, e.g. a test or a replay) still records the incident; its revision stays
undelivered (`notifiedRevision` absent), and the next wired instance delivers it.

### 4. How the Router starts a re-audit round

The incident does not say "the round failed". It says **re-audit**, and the round's phase decides the mechanic:

| Round phase | `reaudit.action` | What the Router does |
| --- | --- | --- |
| `active` | `rejudge` | calls `orchestrator_round` `action=judge` now, covering every condition id; a condition the incident undermines is a `fail` whose evidence is the incident, a condition that still holds needs evidence saying why |
| `intervening` | `resume-or-block` | `finish resume` after a corrective instruction (consumes the next attempt), or `finish block` naming what a person must change |
| `passed` / `blocked` | `new-generation` | the generation cannot be un-passed here; if the incident voids acceptance, `open` a new generation naming the invalidated condition; otherwise say why acceptance stands |
| no round | `dispatch-decision` | decide with the dispatch tools: resume the worker, replace it, take the work over, or close it |

The `active` plan also carries a `call` template — a JSON `orchestrator_round` call with one result per condition, ready
to fill in. A plan never claims a verdict itself.

The Router's four dispatch dispositions are `resumed`, `replaced`, `taken-over`, `closed`. Two more exist for the
ledger's record: `reaccepted` (a re-judged pass that cites the incident's evidence) and `released` (the worker cleaned
up its own declared resources; no Router decision is owed).

**How the decision is recorded.** `WorkerIncidentLog.resolve(id, disposition, note)` stores the first decision and
refuses a conflicting one; a recurrence reopens the incident with a new revision. `release(id, refs)` is for residue and
closes it automatically when the last resource is released. Without a Router-facing incident tool, the wiring records the
disposition where it observes the Router's action (a pass after a re-audit → `reaccepted`; a resume or a message to the
same worker → `resumed`; a new worker for the same work → `replaced`; a block or ticket stop → `closed`). Anything not
observed stays `reaudit-pending` and remains visible — nothing is silently closed.

**No feedback loop.** The incident sends only its milestone demands; phase changes are narrated by the round iterator's
own interventions. `reaudit(id, round)` is read-only, so a phase change does not generate another incident message (that
would ping-pong between the two mechanisms).

**A clean exit is part of the result.** A `residue` incident lists each declared resource with `released: false`; the
directive requires each to be reported released or explicitly accepted before the result is called clean. A worker that
simply stopped has not cleaned up.

### 5. How it was verified

- `pnpm exec vitest run tests/worker-incident.spec.ts` → **12 passed** against the real SQLite `Store`, not a mock.
  Coverage: two aborts → one incident, two demands, no third; three identical asks → one incident, escalation at the
  third only; different questions stay separate; a capability-gap marker from a worker answer reaches the Router without
  a tool; residue declared → hygiene, session end → degraded, partial release keeps it open, last release closes it;
  the re-audit plan for `active` / `intervening` / `passed` / unbound; first-disposition-wins, recurrence reopens,
  conflicting decision refused; durability across a real close/reopen and cross-instance delivery of an undelivered
  revision; strict parse of eight malformed shapes plus `scan()` reporting a corrupt row; watchdog/abort adapters;
  `questionOf` / `abortOf` / marker readers staying narrow; bounded ledger pruning resolved records while keeping an open
  one.
- `pnpm exec vitest run tests/worker-incident.spec.ts tests/worker-watchdog.spec.ts tests/worker-watch-integration.spec.ts tests/round-iterator.spec.ts tests/failures.spec.ts tests/index.spec.ts` → **102 passed** (no neighbour regression, including the core export surface).
- `pnpm exec tsc --noEmit` → **exit 0**.

Falsifications, each reverted after the failure was observed:

1. **Every occurrence re-notifies.** Made `material` unconditionally true. The "third occurrence is not a new demand",
   the "third ask escalates once" and the "never loses an undelivered revision" tests failed. Reverted → 12 passed.
2. **Residue close-out is not an escalation.** Removed the `degraded` floor for outstanding resources. The residue test
   failed (`expected [] to have a length of 1`). Reverted → 12 passed.

The second is the close-out rule; the first is the "one problem, one demand" rule. Both fail when removed, which is the
evidence that the tests are not vacuous.

## Wiring (not applied here)

`src/app/runtime.ts` belongs to a parallel line. Apply this when its window opens; every edit is additive.

```ts
import { WorkerIncidentLog, raiseFromWatchNotice } from './worker-incident.ts'
import { listRuns } from './round-iterator.ts'
import { stripIncidentMarkers, type RoundView } from '../core/worker-incident.ts'

// after `sessions` exists, beside the watchdog:
const incidents = this.incidents = new WorkerIncidentLog(store, {
  notifyRouter: (id, text, routerId) => routerId === undefined
    ? sessions.routerMessage(id, text) : sessions.routerMessage(id, text, routerId),
})

// The round a conversation is bound to, so a re-audit names the right round and run.
const roundViewOf = (sessionId: string): RoundView | undefined => {
  for (const run of listRuns(store).runs) {
    const round = run.rounds.find(item => (item.phase === 'active' || item.phase === 'intervening') && item.session === sessionId)
    if (round) return { id: round.id, phase: round.phase, attempts: round.attempts, maxAttempts: round.maxAttempts,
      acceptance: round.acceptance, ...(round.title === undefined ? {} : { title: round.title }), run: run.runId }
  }
  return undefined
}

// watchdog `notify`: one message per transition, not two.
notify: (run, name, text) => {
  const signal = raiseFromWatchNotice(run, name, text, new Date().toISOString())
  if (signal !== undefined) incidents.raise(signal, roundViewOf(run.sessionId))
  else if (name.includes(':idle:')) {
    const report = incidents.whenUnanswered({ session: run.sessionId, router: run.routerId, title: run.title },
      lastAnswer.get(run.sessionId) ?? '', roundViewOf(run.sessionId))
    if (report === undefined) sessions.routerMessage(name, JSON.stringify({ kind: 'worker_stalled', ...watchedRun(run), detail: text }), run.routerId)
  } else {
    sessions.routerMessage(name, name.startsWith('worker-answer:') ? text
      : JSON.stringify({ kind: 'worker_stalled', ...watchedRun(run), detail: text }), run.routerId)
  }
  if (name.startsWith('worker-answer:') || name.endsWith(':failed')) {
    sessionCompleted(store, { notifyRouter: (id, message) => sessions.routerMessage(id, message, run.routerId) }, run.sessionId)
    incidents.concludeSession(run.sessionId)   // acceptance state and health evidence are separate conclusions
  }
}
```

`raise` runs inside the watchdog's own `Store.atomic`; a nested savepoint is supported, so the incident, its queue row
and the watchdog's state change commit together.

For the unanswered case, cache the last completed answer from the existing `observe` probe and use the watchdog's
`:idle:` branch, where "idle past the grace window" is already established:

```ts
const lastAnswer = new Map<string, string>()
observe: async run => {
  const seen = await probeAgent({ context: ctx }, run, watchOptions(store.settings()).probeTimeoutMs)
  if (seen.state === 'idle' && seen.turnCompleted === true) lastAnswer.set(run.sessionId, seen.answer ?? '')
  return { /* unchanged */ }
}
// in `notify`, before the fallback:
if (name.includes(':idle:')) {
  const report = incidents.whenUnanswered({ session: run.sessionId, router: run.routerId, title: run.title },
    lastAnswer.get(run.sessionId) ?? '', roundViewOf(run.sessionId))
  if (report !== undefined) return   // the incident replaces the informational idle notice
}
```

For a worker's answer (`answerLater` in `src/app/tools/main.ts`), parse self-reports and relay the answer without the
marker lines:

```ts
const reply = answerAfter(worker, from)
if (!reply) return
host.incidents.selfReport({ session: worker.id, router: router.id, title }, reply, roundViewOf(worker.id))
host.sessions.routerMessage(key('worker-answer', router.id, worker.id, String(from)),
  `Answer from ${title} (${worker.id}):\n${stripIncidentMarkers(reply)}`, router.id)
```

An interrupted dispatch call raises the abort against the worker it was talking to:

```ts
catch (error) {
  const signal = raiseFromAbort(error, { session: sessionId, router: agent.id, title: title ?? '' }, new Date().toISOString())
  if (signal !== undefined) host.incidents.raise(signal, roundViewOf(sessionId))
  // ... the existing refusal path
}
```

`MainToolsHost` then needs `incidents: Pick<WorkerIncidentLog, 'selfReport' | 'raise' | 'whenUnanswered' | 'concludeSession'>`.

**Why no new Router tool yet.** Registering `orchestrator_round` already puts the orchestrator's prompt+tools at 64176
characters against the 63000 contract (`docs/round-iterator.md`, "Wiring"). A second tool would make that worse. Until
that budget is resolved, the incident's `reaudit` payload is the instruction and the Router acts with the tools it has;
the ledger's `resolve` is called by the wiring at the observed action. When the budget allows, a single
`orchestrator_incident` tool (`list | reaudit | resolve`) is the natural home for both.

## What is deliberately not claimed

- **No live 3080 effect.** Nothing was restarted, published or pushed; the module is not reachable from the running
  Router until the wiring above lands and the host reloads naturally.
- **No model judgement.** A marker, a watchdog state or a caught abort raises an incident; no model decides whether
  something counts. The Router's re-audit is still a model judgement, and its honesty is not verifiable here.
- **`unanswered` is a heuristic plus a self-report.** `questionOf` reads a trailing question mark or explicit Chinese
  request markers; a worker that states its blocker in prose without either is not detected — unless it writes an
  `INCIDENT` marker or the Router raises it explicitly.
- **Residue is only what was declared.** The channel does not scan the machine for VMs or listening ports; it tracks what
  a worker reported. An undeclared VM is invisible to it.
- **The round tool is not registered.** `rejudge` assumes `orchestrator_round` is reachable; until that registration
  lands, the same demand is carried out through the dispatch tools and the next round boundary.
- **`resolve` is not automatic without the tool.** A `reaudit-pending` incident stays open when no wiring observed a
  matching action; that is visible, not silent.

## Verification log (2026-11-30)

| Command | Result |
| --- | --- |
| `pnpm exec vitest run tests/worker-incident.spec.ts` | 12 passed |
| `pnpm exec vitest run tests/worker-incident.spec.ts tests/worker-watchdog.spec.ts tests/worker-watch-integration.spec.ts tests/round-iterator.spec.ts tests/failures.spec.ts tests/index.spec.ts` | 102 passed |
| `pnpm exec vitest run tests/worker-incident.spec.ts tests/docs.spec.ts tests/index.spec.ts` | 21 passed (the architecture tables list the new modules and test) |
| `pnpm exec vitest run --exclude tests/deployment.spec.ts --exclude tests/commands.spec.ts` | 1610 passed, 28 failed — every failing case is a platform one (`spawn gh/lark-cli ENOENT`, symlink `EPERM`, no `tmux`/POSIX shell), in `environment`, `service-script` and `sources`; none imports this module |
| `pnpm exec tsc --noEmit` | exit 0 |

Two falsifications, each reverted after the failure was observed:

1. `material = true` (every occurrence re-notifies) → 3 tests failed.
2. residue close-out floor removed → the residue session-end test failed.