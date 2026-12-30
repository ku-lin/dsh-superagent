# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result and the attention message, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention` |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a 鈥渨ould accept鈥?record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. `activeCount` supplies panel load.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment or fields listed in `SETUP_FIELDS` (`src/deployment.ts`).

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |
| `src/app/worker-watchdog.ts` | `WorkerWatchdog`: durable, independent supervision of worker runs across restarts. A `WatchOptions` window (quiet, idle grace, probe timeout, response, recovery budget) decides what counts as a stall, and every conclusion is written through the Store so a second watchdog over the same file resumes the same judgement; it observes and reports, and never interrupts a worker |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register built-in skills only for GitHub and Feishu. Migration converts their schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/claims.ts` | File claims: what a ticket says it will write, so two workers cannot quietly edit the same file |
| `src/core/index.ts` | The core's exports |
| `src/core/patrol.ts` | The silent patrol as pure functions: `findings` derives what is worth telling the Router from facts a Ticket and its latest Assignment already hold — a worker gone quiet, one Assignment running too long, a question only a person can answer, an Input that could not be handed over, a `reply` the queue gave up on — `signatureOf` hashes the keys and `tick` decides between `quiet`, `reported` and `cleared`. Only additions wake anyone: a set that merely shrank stays silent, and a key already reported never re-announces itself. `nextDue` names the instant the next threshold is crossed, so a host arms one timer instead of polling |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop: it takes the state directory's lock first, and a lock another process holds leaves it reporting `lockWait` with the management routes answering that wait. It is also what hands the rail its authority: `roundOrder()` reads the current run out of the stored iterator and publishes each round **with the Session it bound to**, and the host object it builds for the routes carries that member — without it the route silently fell back to status order and every stored round was invisible to the pane |
| `src/app/state-lock.ts` | The state directory's lock: `acquireStateLock` retries inside the stale window a killed predecessor leaves, `describeLock` reads the holder's last refresh, and `lockPath` names the lock directory |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/patrol.ts` | The patrol's production wiring: `Patrol` reads the open Tickets, their Assignments and `attention`, the failed Input `delivery` and the failing `reply` receipts the Store already holds, then arms one timer for the next threshold (`nextDue`) rather than polling. A report is the existing durable `notice` effect, injected into the Router conversation without waking it, and the baseline in `KV.runtime.patrol` moves only after that queue row has left the queue — so a notice that failed is re-sent rather than recorded as delivered, and a restart re-derives the same set and says nothing. A stopped Router holds its report; `dispose` clears the timer |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/worker-watchdog.ts` | `WorkerWatchdog`: supervision of the conversations the patrol cannot see, one durable record per hand-off in `worker-watch:<run id>`. It observes through the host's own probe and acts on exactly one verdict — a conversation that ended its turn, has no background work, and produced no answer — by asking for a status first and, if that goes unanswered past `responseMs`, sending one resume of the original assignment before ending the run as failed. A `running` worker, or one with shell jobs or subagents still in flight, is never cancelled, failed or recovered: it is only reported, once, when quiet past `quietMs`. `unknown` (a timed-out probe) neither opens nor closes an idle or missing sighting, and the response window accrues only from idle time witnessed at both ends, so a host that stops answering cannot manufacture a stall. Transitions, `notify` and `fail` share one `store.atomic` transaction, and a send intent is persisted before delivery and retried under a stable id, so both a crash and an ambiguous send are survivable. A Ticket run completes only on an authoritative `reported`; a direct conversation also completes on an ordinary reply, with a stated intention (`plan:`, "I'll start by…", 接下来我会…) refused as not being one |
| `src/app/worker-completion.ts` | Shared workerId + actual turn completion key, final-report filtering, and Unicode-safe bounded Router message format |
| `src/app/watch-host.ts` | The watchdog's production wiring: `probeAgent` reads one conversation through `sessionController.resolveAgent`, bounded, and answers `missing` only for the host's own `session-not-found` — every other refusal and every timeout is `unknown`, which nothing acts on. Work that outlives the turn is read from DSH's job registry, so a worker's own background jobs hold it as active. `watchOptions` derives the thresholds from the Executor settings' `watch` block (minutes an idle conversation may stay unanswered, minutes an active one may be silent), and `watchedRun` is the field list a notice carries, never the watchdog's internal bookkeeping |
| `src/core/loop-watch.ts` | The Router's own loop detector as a pure function: `detectLoop` weighs countable facts from the committed event log — the same tool called with the same normalised arguments `repeat` times inside a `window`, the same stable failure text `failureRepeat` times, `talkOnly` assistant messages that requested no tool, and every call in the window missing a declared target — and answers a verdict rather than acting on it. Identity is the tool plus its normalised arguments (`timeout`-style fields dropped so a longer wait is not new work), and thresholds are counts of repeats, never seconds, so a Router doing eight different things never trips anything. Nothing here inspects prose for intent, and `drift` is exempt unless a caller declared targets |
| `src/app/loop-guard.ts` | The acting half of the loop detector: `LoopGuard.observe` folds one Router Session's `tool/call`, `tool/result` and `assistant/message` events into a bounded per-Session `SessionTrace` (results matched to their call by `callId`, else by tool name), and at a fired threshold cancels the running turn with `keepInbox` and steers a per-signal `directive` that states the counted fact and asks for a different class of action. One automatic intervention is budgeted per Session — `snapshot`/`exhausted` report it so the panel can say the help is spent instead of promising more — and the trace is cleared afterwards so the next approach is judged on its own evidence. Event identity is the log's `seq`, so a re-delivered record cannot inflate a count |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions, including `routerMessage`, the one path a message takes into the Router conversation; `ensureWorker` joins the Executor's configured `workspace` directory when one is set, and otherwise the Workspace that contains the ticket directory; `createDirectWorker` prefers a directory the person named, then the same configured directory, then the Router's own |
| `src/app/control.ts` | `Control`: the Router's stop/start switch (its own record, never the Executor's `paused`), the audit trail of panel and tool writes, and deletion of the conversations this plugin owns — a worker or router-level conversation only, never the permanent Router conversation — with `removeSessionLog` deciding what leaves disk and `encodeSegment` mirroring the persistence backend's path encoding |
| `src/app/router-sessions.ts` | `selectRouterSessions`, the Router group's membership: a Session enters it only when its durable header ran `ROUTER_PRESET`, so a worker — whatever its preset, id prefix or projected title — stays in the Workspace it works in, and derived Sessions stay out; `sessionTitle` reads a title from the three projection seats, `RouterSessionRow` is the row both the group and the Router page take, and its `atHome` says whether the row already lives in the Router's own Workspace — the client hides a duplicate native row only for the ones that do not |
| `src/app/project-knowledge.ts` | `ProjectKnowledge`: the project's original conversation text archived byte-exact by `(project, Session, source range)` with a SHA-256 and idempotent re-import, kept apart from the editable latest-state summary with its CAS revision; `read` mints a single-use receipt naming the Router, project and revision, and `operate` consumes it in the same transaction as the caller's synchronous durable write, refusing a stale revision, a forged Router or a changed binding |
| `src/app/router-registry.ts` | `RouterRegistry`: stable Router identities whose active Session is a refreshable generation, one preparation per Router, and `commit` archiving the complete source Session before it moves the pointer; `read`/`operate` reject an inactive generation or a pending refresh, so a Session replaced by a refresh cannot keep operating its project |
| `src/app/router-refresh.ts` | `RouterRefresh` over the `RefreshHost` boundary: hold admission, export the complete flushed prefix, summarize, create and verify the replacement Session, then commit once — a failure at any step aborts the preparation and leaves the old Session, its history and its pointer in place |
| `src/app/router-session-host.ts` | The DSH Session boundary behind `RouterRefresh`: hold a Session's admission, export its complete flushed log, create a replacement without waking it, verify it, and summarize the archived events |
| `src/app/context-relief.ts` | Not installed by `src/index.ts`: `planRelief` decides a model-free oldest-span cut for a conversation whose summariser is unavailable, but dropping text without archiving it loses decisions, so Router context reduction goes through `router-refresh.ts` instead |
| `src/app/session-link.ts` | `sessionLink`, the `dsh://session/<id>` Markdown link that opens one conversation, with `SESSION_LINK_PREFIX`, the `#session=` hash spelling a sanitizer leaves intact, and `sessionIdOfHref`; pure text, so the bundle, the client and the tests share it |
| `src/app/router-chat.ts` | Durable human admissions and turn-scoped delivery and response receipts |
| `src/app/direct-dispatch.ts` | Runtime-wide direct worker FIFO, prerequisite completion and workspace-relative write reservations |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools |
| `src/app/tools/executor.ts` | An Executor Session's tools |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/tasks.ts` | `TaskboardReader` and `taskboardDatabase`: `GET tasks`, the read-only projection of the Taskboard plugin's SQLite file behind the Router's task list — one `readOnly` connection per read, closed in the same call, cached for five seconds and invalidated when the board changes, and `available: false` with a sentence when the board is missing or locked |
| `src/app/task-status.ts` | The Taskboard's statuses and priorities as plain data, with `taskStatus` and `taskPriority` falling back to the board's own defaults; it imports nothing, so the panel takes the words without pulling `node:sqlite` into the browser bundle |
| `src/app/stream.ts` | `StreamHub` and the topic names: the panel's live channel. `attach` holds one `GET /orchestrator/api/stream` response open as Server-Sent Events, `hello` carries each topic's current revision and `change` names the topic that moved; a response that cannot hold a stream is refused rather than thrown, so the panel degrades to its manual refresh |
| `src/app/failures.ts` | `FailureLog`, the deterministic failure record and its Router message: the kinds and sources, `oneLine` and `exitCodeOf` for the caller's raw detail, the per-ticket/session/kind sixty-second dedupe window, the bounded log `GET worker/failures` serves, and the `worker_failure` message queued through the `relay` effect. Nothing here asks a model anything — each record is produced by a code path that already knew something stopped |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, `WorkerSlots`, `ticketExecution`, `inputMessage` and `mandateInstructions` |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`): `runningJobs`, `untilQuiet` (which no longer waits on subagents), `killJobs`, `collectJobs`, `stopSubagents`, `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop cancelled |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, and subscribed Threads |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | The pull request rules: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the Superagent Settings section, main console, virtual Router group and Plugin Manager page |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/router-panel.tsx` | The Superagent Settings page: management-console entry, the Router stop/start switch with its reason field and last refusal, the Router group locator, duplicate-row visibility switch, and the router conversation list whose rows offer a delete button everywhere except on the permanent Router conversation |
| `src/client/router-footer.tsx` | The Router door in the sidebar foot (`sidebar.footer.action`): one button that opens the permanent conversation, taking its id from the host so a replaced Router never leaves it pointing at a dead Session, and falling back to the management panel when no conversation resolves. It only navigates — it never lists, hides or moves a row, so it cannot disagree with the native group that lists the same conversations |
| `src/client/router-sessions-client.ts` | `loadRouterSessions`, the one read of `GET router-sessions` the client shares: the Router page polls it, and its deadline (25 s) sits above the host's own (20 s) so the host gets to answer its last good snapshot instead of the client aborting an answer that was about to arrive |
| `src/client/router-control.ts` | The three control calls the Settings page makes — `router/stop`, `router/start` and `sessions/:id?confirm=true` — each carrying the panel's same-origin header and turning a coded refusal into a `ControlRefusal` the page shows in place |
| `src/client/worker.tsx` | The borrow page: the pending Tickets a person can bind to a conversation they already have, the Router conversation opened in the host's own chat view with its latest line, and read-only plugin discovery from the host's index |
| `src/client/session-links.ts` | Worker titles in the Router transcript become the way in: a capture-phase click listener accepts a rendered `dsh://session/…` anchor, and a transcript observer turns every known worker title (the Router's own rows plus the management catalog's) into a button that calls `openSession` |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/css.d.ts` | The type declaration for `?raw` stylesheet imports, so `client.css` can be read as text and injected |
| `src/client/styles.ts` | `mountStyles`, which puts the panel stylesheet in `document.head` once, so slots rendered outside the panel's React tree (the sidebar foot) are styled too |
| `src/client/slot-seats.ts` | `SlotMap` declarations for the two host-owned seats this plugin registers into but does not depend on: the conversation header's session-scoped action list and the right pane's keyed tab seat |
| `src/client/router-refresh.tsx` | `RouterRefreshAction`: the refresh control in the Router conversation's own header, rendered only while the open Session is the Router this host has bound to a project, and calling the same `managed-routers/{id}/refresh` path the Settings page uses |
| `src/client/trajectory-default.ts` | The two browser defaults this plugin sets once and never over a person's choice: `defaultTreeStyle`, which moves dsh-process-tree off its generated-source default (`code`/`python`) to a plain outline, and `defaultConversationView`, which opens a Router conversation with no stored view on Trajectory |
| `src/client/task-rail-data.ts` | `loadRailTasks`: the board's work as one set of rows with its real `blocks` edges. `snapshot` answers one project and carries no relations at all, so a read is one `snapshot` per project merged and deduplicated, then one `task.detail` per open row — the only call that returns `relations` — measured at ~4 ms per call. `sourceTaskId` blocks `targetTaskId`, and because the board stores an edge on one side only, every collected edge is mirrored onto the other end before the caller orders anything; a row whose relations could not be read is reported as unknown rather than treated as waiting on nothing. The Router's own route is read first and its provenance is passed through untouched: `sequence` (the run's round keys, or nothing at all), `edgeSource` (`rounds` / `taskboard` / `none`), and each row's `sequenceIndex`; a host that sends no word is `none`, which is the honest reading of a route that never mentioned edges |
| `src/client/workboard.tsx` | `Workboard`: the work drawn twice from one state classification, after dsh-superworker's node page. A band (project scope, map/list picker, counts by state), a dependency map (`depthsOf` puts a row one column deeper than every row that blocks it, a cycle's back edge cut rather than followed; `placeOf` stacks same-depth rows and turns the real `blocks` edges into curves; `Canvas` pans by drag and zooms natively and non-passively so the wheel does not also scroll the pane), and a list grouped by state with the work waiting on a person first. The five states carry a shape as well as a colour, `bucketOf` is the only classification either drawing reads, and a row prints 「可以开始」 only when an authority said what precedes what — an edge that was not read is unknown, not absent. Two grids, and which one is used is a reading: when the rail published a `sequence`, its ordinals *are* the columns, each captioned by ordinal (never by raw round id) and gated by a dashed line across the gap between columns; without one, columns fall back to dependency depth, which is a real reading only where a board published `blocks` edges. A row the sequence never named stands in a last, unnamed column rather than being given a place. A second source's edges are stated beside the board, never drawn: the count of a board reading the pane would not otherwise show, said once, and only while this answer has no axis of its own |
| `src/client/task-rail.tsx` | `TaskRail`: the Router's work as its own right-pane tab. It polls the board's rows and their `blocks` edges (`loadRailTasks`), keeps the board's own order via `trackOrder` (Kahn over the real edges, status then identifier as the tiebreak, a cycle appended rather than dropped) which `tests/router-ui-defaults.spec.ts` still pins, states which of the three authorities produced that order — a run's rounds, a board's real edges, or plain status — so the one line above the board can never call a round order a status order, states a board it could not read and a relation set it could not read rather than drawing an empty map, hands the rows to `Workboard`, and keeps the Router's own call trace underneath so work in flight is never read off the conversation |
| `src/client/board/reading.ts` | The board's reading of a work record, lifted from dsh-superworker's model layer into one file: the record/reading types plus the judgments that turn a record into a card — `bucketOf` (gate, then a line's hold, then own state), `rankOf` (the triage order), `belongsTo`/`ownersOf` (which lines a cell belongs to), `nodesOf` (the detail's five sections), `depthsOf`/`readGraph`/`readDeps` (tiers and owed prerequisites). Pure: no DOM, no React, no clock. `everySourceIs` is deliberately dropped, because it judges four host sources this plugin never publishes |
| `src/client/board/layout.ts` | `place` and the camera, lifted from dsh-superworker's `map-layout`: the record is split into dependency islands, each laid out on a depth grid with a row solver, then columns are ordered against it; `up`/`down` are restricted to the drawn set, `cap`/`focus` decide what is drawn, and `clampView`/`panView`/`zoomAt`/`lodOf` are the camera arithmetic. Pure enough to be measured without a browser, which is why `tests/board-layout.spec.ts` pins it |
| `src/client/board/names.ts` | A card's name and hover text: `shortId` (the 8-character handle), `nameWithin`, `nodeName` (title, else the handle) and `nodeHover` (name plus handle, skipped when the name is the handle) |
| `src/client/board/tokens.css` | The `--superworker-*` ladder (ink, mark floors, pad, state colours) aliasing DSH's own `--dsw-alias-*`. Every selector is rooted at `.superworker-page` and there is no `:root`/`body` rule: declared on the root the ladder would resolve against `html` and paint nothing, which is why the page class is load-bearing |
| `src/client/board/keys.ts` | The board's 37 words and the key-set source of truth (`zh`), with `en` typed against it so a missing key is a compile error. Only the ported panels contribute: `failure.*`, `overview.*`, `brief.*`, `config.*` and `cell.stranded` are excluded on purpose — the last prints a `cycle retry … --drop` command this repository does not have. `fillParams` substitutes `{name}` in one pass and leaves an unknown placeholder visible rather than dropping the subject of a sentence |
| `src/client/board/locale.tsx` | The board's own `t()`: `Translate`, `LocaleProvider`, `useT` and `defaultTranslate`, over `keys.ts` and nothing else. A separate namespace from `dshSuperagent`'s 91 KB table, because merging 37 keys into it would give one file two owners; without a provider the hook answers in Chinese, so a component under test says something true without wiring a locale |
| `src/client/board/modes.ts` | The two drawings as a type and a list (`NodeMode`, `NODE_MODES`): the picker's order, lifted alone so the port does not drag dsh-superworker's 12 KB preference plumbob along |
| `src/client/board/words.ts` | Fact → sentence for the ported drawings: `unit` (singular/plural by a table), `NODE_WORDS`, `gateWord`/`gateTitle`, `depsSentence` (split around its number so the panel can style it), `dayLabel`/`timeOf`, `elapsedOf`. `strandedTitle` is deliberately not ported: its sentence carries a `cycle retry … --drop` command this repository does not have |
| `src/client/board/fold.tsx` | `FoldSection`: a foldable section head with a title and a figures row, lifted from dsh-superworker's shared `widgets.tsx` because the detail list heads every group with it and the port needs that one component, not the whole shell |
| `src/client/board/marks.tsx` | The shared alphabet of marks: `BucketMark` (pause, ring, count, check, and the port's own failed ring), `StateMark`, `DepsChip` and the three glyphs. A `fault` bucket exists because this board carries `blocked` rows; `StrandedMark` keeps the amber ring but prints no remedy sentence, for the same unrunnable-command reason as `words.ts` |
| `src/client/board/map.tsx` | The dependency map: placement and camera come from `layout.ts`; this file is the interaction (wheel/pinch zoom, drag pan, press to focus, press again to open the session), the card render and `edgeOf`'s bucket → class mapping |
| `src/client/board/detail.tsx` | The list: five folding sections (waiting on a person, running, ready, owing a prerequisite, delivered), each row's mark, gate word and dependency chip, grouped by `nodesOf` so a section's rows and the band's count cannot disagree |
| `src/client/board/board.tsx` | `BoardPane`: one reading, two drawings that stay mounted, and the band that names the scope and which drawing stands in front. It owns its root `<section class="superworker-page …">` instead of dsh-superworker's `PaneFrame`, whose `aria-labelledby` pointed at a `tab-nodes` id this DOM never has |
| `src/client/board/board-data.ts` | The seam between the host's task answer and the board's reading: `toNode` maps one board status to one reading (blocked → `fault`, in-review/cancelled → the wait-for-a-person gate, in-progress → running), `columnsOf` partitions the rows into the five sections, and `readBoard` prefers the rail's rows (the only ones carrying `blocks` relations) and passes `edgeSource`/`sequence`/`detail` through untouched. A row is called ready only when the read carried edges and nothing blocks it |
| `src/client/board/use-tasks-reading.ts` | The board's data hook: one read per announced `revisions.tasks`, no timer of its own; a failed read comes back as a `detail` the pane states rather than as an empty board |
| `src/client/board/board.css` | The board's cascade, composed from dsh-superworker's `map.css`, `board.css` and `detail.css` in that order. It declares no variable: the ladder lives in `tokens.css` beside it and must be mounted first, because the `--superworker-*` names are declared on `.superworker-page` and resolve there or nowhere |
| `src/client/board/styles.ts` | Mounts the board's two sheets once into `document.head`, tokens first, under its own `data-plugin-css` tag so it never fights the panel's sheet. Same pattern as `src/client/styles.ts`; not wired to a mount yet (that is R6.6, blocked on files another line holds) |
| `src/client/eval.tsx` | The Eval status view (the Decision log) and the Eval settings group (Policy rules, per-Source admission and assessor settings) |
| `src/client/router-trace-data.ts` | The Router trace's data: one row per call as the host folded it from the conversation's committed events — the tool's real name, its arguments verbatim, whether it finished, failed, or is still running — plus the intervention budget and silent-turn count. `argumentLine` flattens and cuts a preview without interpreting the value, `outcomeOf` reads the outcome from what the host observed (a failure outranks `done`, an unfinished call is never reported as failed), and `loadRouterTrace` answers `error` rather than an empty list when the route refuses, so a pane cannot claim the Router did nothing when it could not look |
| `src/client/router-trace.tsx` | `RouterTrace`: the strip under the iteration track that answers "and what is the Router actually doing". Each row shows the tool and its arguments as data, never as a function body, which is the fault this replaces: DSH's process tree drew arguments as generated Python, so a Router that ran `bash` and read files looked like it was writing Python it never wrote. A still-running call is labelled running, a failed one carries its own stable identity, and the header states the automatic-help budget — `spent` once the guard has used it — so no reader is told recovery is still available when it is exhausted |
| `src/client/execution.tsx` | The Execution status view (active Tickets and the pause control) and the Execution settings group (Executor capacity and workspace environment) |
| `src/client/ticket.tsx` | The Ticket detail page: stage and actions, Mandate details, undelivered and delivered Inputs, subscribed Threads, and Assignments |
| `src/client/trigger.tsx` | The Trigger status view, listing Threads filtered by subscription and evaluation activity |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/task-list.tsx` | The Router's task list: a collapsible rail to the right of the panel column, with the project selector, the refresh button and the time of the read, the `进行中 / 待审 / 阻塞` counts, one row per task with its identifier, its title and a status badge, and the "show finished" switch; the fold state, the switch and the selected project live in `sessionStorage`. It reads once on mount, again when the host announces a board change, and again on refresh — never on a timer — and says 「已断开」 with a manual refresh button when the stream is down. Its one-line summary (`进行中 N · 待处理 M`) is the way into the task view |
| `src/app/module-gate.ts` | The module gate's host half, pure: `judgeModule` decides whether a workspace's module allows work (scope loaded only at `running`; process loaded when its port answers; an unreadable answer is `unknown` and **loaded**, fail-open), `gateModule` returns the refusal, and `moduleRefusal` is the one sentence every caller writes: 「模块 X 未加载（state）」. The behaviour a refusal must produce (worker → `touchSession('blocked')` + reason; ticket → Engine failure path + reason; resume is automatic) is stated here as a contract; the call sites are wired once the module layer provides a service. |
| `src/app/migration-blocked-reason.ts` | Schema 12, written but not run: `router_task.blocked_reason` plus a partial index, with `upBlockedReason`/`downBlockedReason` idempotent and rollback-safe (the column and its values go, every other column stays). Nothing calls them until the gate is wired; old rows read NULL, which means 「no reason recorded」 rather than 「blocked for no reason」. |
| `src/app/environment.ts` | The environment probe, read-only and bounded: ten items (DSH, runtime, Kali, LovelyMem, jadx, paddleocr, module-layer, proxy, gh, disk), each with its own 3 s ceiling and its own failure. Four "not ready" answers stay distinct: `unconfigured` (nothing to probe), `undeployed` (configured but absent/stopped), `failed` (the probe itself did not answer) and `unknown` (the host cannot say). Configuration has one precedence — environment variables, then the project's own files (ctf_agent config, the forensics profile's MCP entries), then `~/.ssh/config` — and every item reports the source it used. |
| `src/client/environment-view.tsx` | The 环境 tab: one read-only row per item with a shape-and-word status, the facts worth scanning (version, host, port, tool count, loaded/total, free space), the reason and the next step. Its only control is 重新检测; nothing is installed, started or configured from here. |
| `src/client/workspace-action.tsx` | The one entry this plugin adds to a sidebar Session row's hover strip: 「打开」 opens the Superagent panel on its task view. The seat carries a session id and a display title and no workspace id, and the Router's rows are project-scoped rather than workspace-scoped, so 「在该工区新建任务」 has nothing to bind to and is deliberately not offered. |
| `src/client/module-state.ts` | The module gate's judgement, in one place: a `scope` module is loaded only at `state === 'running'` (`loading`/`degraded`/`failed`/`not-loaded` are not, each keeping its own word); a `process` module is loaded when its port answers (`listening`), never by `state`; an unreadable or unrecognised answer is `unknown` and counts as loaded (fail-open). Also reads the two module-layer routes the panel needs (`/state`, `/workspaces` for workspace→module ownership) and the host's session list for session→workspace |
| `src/client/tasks-view.tsx` | The task view: the workbench as a page of its own (`tasks` route). Seven columns — status (including 状态未知), title, project, conversation, worker, created, updated (relative) — sorted by what is moving; a row opens a drawer with the assignment text and latest report (ticket rows read them from `GET tickets/:id`; worker rows say 未记录), the `dsh://session/…` link, a message box (`POST tasks/:id/message`), refresh, a stop button only where `POST tickets/:id/stop` exists, and — on rows that have a conversation — a row-level 「打开」 that opens it through the host's navigation, copying the `dsh://` link and saying so when the host refuses. Rows whose module is known not to be loaded are hidden behind a counted banner with a read-only list; a row with no conversation carries no jump entry and is never counted as 进行中, and conversations opened by hand are listed in their own read-only group (手动会话（Router 不参与）) that the Router never messages or counts; a module layer that does not answer shows 「模块状态未知」 and hides nothing. Dependencies are not wired yet and say 未知, with the reason on the header. Rows are buttons (Tab/Enter), the drawer takes focus and Escape closes it back onto the row |
| `src/client/live.ts` | `useLive`: the browser half of the live channel. One `fetch`-held Server-Sent Events stream (not `EventSource`, because the host fences its routes behind a header that `EventSource` cannot set), incremental frame parsing across chunk boundaries, the newest revision per topic, the pushed failure records, and the explicit `offline` state that the panel shows instead of falling back to polling |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |
| `src/core/regions.ts` | The region algebra: a physical write's logical path in Workspace coordinates (mapping a ticket worktree onto its Workspace), disjoint division of declared paths among holders, a total priority order, wait-die admissibility, and cycle detection over the wait-for graph |
| `src/app/coordination.ts` | `WorkspaceCoordinator`: who holds which paths in which Workspace. Admits a ticket before it starts (granted, parked or unprotected), denies `write`/`edit` into another live ticket's claim through the host's pre-execute waterfall, queues or refuses a runtime request by wait-die, prunes holders whose ticket ended, and breaks a wait cycle as a last resort. In memory on purpose: a claim states work in flight, and the tickets are its durable record |
| `src/app/workspace-provision.ts` | GitHub-backed Workspace provisioning: `ensureWorkspace` clones the configured `workspaceRepository` with the account setup verified and registers the directory; `ensureWorktree` gives a ticket its own `git worktree add … -b dsh/<name>` when the operator wrote no prepare command. Both are idempotent and no-ops for a plain directory |
| `src/app/router-tasks.ts` | The Router's own task board: a `router_task` table in this plugin's Store, idempotent upserts for a published worker and for a ticket (title, status, session/ticket binding), `TaskBoard` composing those rows with an optional mounted Taskboard (`available` never depends on it), and the rail's ordered contract. The rail publishes the authority it ordered by, not just the order: `sequence` is the run's round keys verbatim (omitted — never an empty list — when no run spoke), `edgeSource` says whether that was `rounds`, a mounted board's `blocks`, or `none`, and each row carries the `sequenceIndex` it was placed at. No card-to-card edge is invented from that sequence, because a round gate holds between whole rounds |
| `src/app/task-iteration.ts` | The workbench's iteration contract as pure functions: the row and group shapes (each field documented), `orderGroups` (the Router's group pinned first, then most recent activity, stale projects last), `groupByProject` (group by project id from the managed-Router binding, never by Workspace; an unbound row stays in the Router group), `startsCollapsed` (project groups fold by default, the Router's stays open), `taskSessionLink`, `messageTarget` and `normalizeDraft` |
| `src/app/task-routes.ts` | The write/lookup contracts behind the workbench's buttons: `TaskCreateBody`/`TaskMessageBody` with their refusal codes, `parseCreateBody` and `parseMessageBody` (trim, length ceilings, type checks), `taskDetailOf` (the `GET tasks/:id` answer, carrying `link` only when a conversation exists), and `messageTargetOf` so a message with nowhere to go answers 409 instead of pretending |
| `src/core/round-iterator.ts` | The round iterator's pure state machine: a goal is an ordered list of rounds, each with acceptance conditions; a round advances only on a passing verdict backed by non-empty evidence per condition, a session ending is recorded as intervening or blocked and never as a pass, and exhausted attempts block the round. No host, clock or I/O |
| `src/app/round-iterator.ts` | The Store-backed wrapper around the round iterator: loads and saves the iterator state under an optimistic revision, and records rounds, verdicts and handoffs so a restart resumes exactly where the ordered work stood |
| `src/app/tools/rounds.ts` | The `orchestrator_round_*` tools: define a goal's rounds, start and read the current round, record a verdict, and hand a round's work on, each refusing a stale revision instead of overwriting newer state |
| `src/core/worker-incident.ts` | Worker incidents, the pure half: seven fixed kinds with one producer each, identity by `(session, kind, fingerprint)` so repeats merge, revisions only for material changes, severity from the kind, close-out rules for an unanswered question and unreleased resources, the phase-aware re-audit plan, and the worker's own `INCIDENT {...}` markers. It never judges a round's conditions and never un-passes accepted work |
| `src/app/worker-incident.ts` | The Store-backed incident ledger: one durable record per incident with an idempotent `notifyRouter` revision in the same transaction as the queue row, close-out by session, self-report marker parsing and resource release, watchdog-notice/abort adapters, and a bounded pruning of resolved records |
| `src/app/turn-recovery.ts` | Native-first model request recovery: classify structured transport failures, give legacy malformed SSE responses up to three cancellable retries inside the same step, preserve retry counts in the plugin's SQLite KV without extending the native session log, avoid multiplying native budgets, and return terminal direct-worker failures to the dispatching Router without waking a failed primary Router |
| `src/app/role-cards.ts` | Role cards: the versioned schema, the bundled defaults, `roleCardById` (which refuses a stale binding) and `filterAllowedTools`, which narrows a worker's tool surface to the card's declared set |
| `src/app/router-role-plan.ts` | The Router's role plan: roles, rounds, handoffs and plan revisions, with the round usage and evidence a plan accumulates, so the Router can hand work between named roles without losing which round is in flight |
| `src/client/router-workspace-client.ts` | The client's reader for `GET /orchestrator/api/router-workspace`: the Router Workspace's id and path, so the panel lists the Router's own conversations where they actually live |

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. The bundle's `cordis.patch.yml` inserts the three plugins, with Feishu disabled.

| `src/app/progress-reader.ts` | Bounded read-only worker event projection |
| `src/app/worker-progress.ts` | Worker progress observation and compact evidence |
| `src/model-router.ts` | Browser-safe nullable profile, vendor/route and transport schemas |
| `src/core/model-router.ts` | Pure task feature extraction, hard eligibility and scoring |
| `src/app/model-router.ts` | Catalog authority, session assembly/request hooks and durable feedback |
| `src/client/model-router-settings.tsx` | Router settings and profile editor |
| `src/client/model-router-view.tsx` | Scene preview and evidence view |
| `src/client/model-router.css` | Router panel styles |

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, and a host that stops |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/patrol.spec.ts` | The silent patrol as pure functions: a recent report is nothing, a blocked worker is not stalled, every open question keeps its own key, a signature ignores order and text, and the cases where it must stay quiet — an unchanged set, a set that only shrank, a key already reported — with a new signature carried on every outcome and the whole current set in `current` |
| `tests/patrol-runtime.spec.ts` | The patrol's production wiring on a real Store and real Runtime: one report for a stall and silence afterwards, a queued report that is not a delivered one, an enqueue that throws leaving the baseline untouched, a restart that re-derives the same set, a new problem listed beside the reported one, a blocked worker and its question, stuck replies only past the threshold, a stopped Router holding its report, the one timer cleared by `dispose`, and a tick that fires on its own clock |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/worker-watchdog.spec.ts` | `WorkerWatchdog` on a real Store and a variable clock: an ordinary answer completing a run, a Ticket run refusing prose and needing `reported`, a stated intention detected as no answer, grace then a status request then a resume, a resume budget spent becoming a terminal failure, a conversation missing twice over `responseMs`, a long-running turn and a worker with background work left untouched, a timed-out and a thrown observation, blindness that neither manufactures a stall nor spends the response window, restart dedupe and replay of a persisted send intent, a single flight across racing callers, and a held pass while the Router is stopped |
| `tests/worker-watch-integration.spec.ts` | The three cases the watchdog exists for, end to end through the real `probeAgent` and a real Store: a worker that answered closes as completed, a worker that ended its turn saying nothing gets a status request, a notice and one resume of the original assignment before the run is failed for want of an answer, and a conversation the host reports as gone is confirmed twice over the confirm window before it is failed — while a host that cannot answer is only `unknown`, a worker that is still running (or whose shell job outlives its turn) is never touched however long it works, and a hand-off that expected no answer is closed without a word |
| `tests/worker-completion.spec.ts` | Production completion-copy integration: fast/watchdog order dedupe, actual turn evidence, bounded Unicode reports, disabled-copy isolation, round/failure handling and first-attempt Router delivery diagnostics |
| `tests/watch-evidence.spec.ts` | The same five scenarios as a printed record rather than an assertion: it writes out each run's durable state, its transition ledger on the record, the messages the watchdog sent and the notices it queued, so an operator reviewing the mechanism can read what it actually did instead of trusting a green tick. It imports the TypeScript sources through Vitest, because a plain `node` run refuses the parameter properties those classes use, and a proof that has to be rewritten to run is not a proof |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/router-trace.spec.tsx` | The trace strip through what a person reads: a call is shown as its tool and arguments rather than a function body (no `def`/`python` anywhere in the strip), the newest call is the first row, a still-running call is labelled running while a failed one carries its identity, the exhausted budget is stated instead of promising more help, a readable-but-empty trace says so plainly, an unreadable one states the error and never the empty sentence beside it, a long argument preview is cut with a visible marker, and outcome is read from what the host observed (a failure outranks `done`) |
| `tests/router-chat.spec.ts` | Transactional admission, native input, event sequence correlation and interrupted turn recovery |
| `tests/router-worker-batch.spec.ts` | Concurrent direct dispatch, per-request receipts and retries, module refusal isolation and asynchronous completion copies |
| `tests/router-message-lifecycle.spec.ts` | The Router message lifecycle end to end at the store: one `requestId` admitted exactly once across ten retries with every repeat reported as a replay (and a different body or session refused), each stage (`accepted → waiting → read → responding → answered`) carrying the event sequence behind it on the `router-message` stream, a reconnected panel rebuilding the row from durable receipts alone, a background relay and a notice never shown as a person while a `human` marker or a panel admission is, and an older database gaining the trusted `source` column without losing its receipts |
| `tests/router-directory.spec.ts` | Where the Router's Workspace lives, from the configuration alone: an unset `routerDir` resolves to `<stateDir>/router-workspace` rather than to nothing, a named one is honoured in every absolute form the state directory accepts, a relative one is refused so a Workspace path is always answerable, and the default never collapses into the state directory itself. Kept out of `deployment.spec.ts` because that file's fixture creates a symlink, which this platform refuses, so a case there would be unverifiable |
| `tests/router-trace-route.spec.ts` | The bypass check the unit cases cannot make: the `router-trace` answer is served as JSON over a real loopback request from a server the test starts, with the route expression assembled exactly as the Runtime assembles it. It pins the field set the strip needs (names, arguments, `done`, `current`, the intervention budget) and that a replaced generation crosses the wire as `retired` — so a panel is never told a recovery is still available when the conversation is gone |
| `tests/router-trace-replay.spec.ts` | The real `LoopGuard` over a real committed Router log (`ROUTER_REPLAY_LOG`), out of band: it folds the log's own `tool/call` and `tool/result` events, asserts that every shown action is a call the log contains rather than an invention, and that the number of interventions equals the number of recorded ones. It exists because the declared event shapes and the ones a Router actually writes disagreed once — a native result carries no tool name and correlates only by `message.toolCallId` — and only a real log showed it. Skipped, visibly, when no log path is supplied |
| `tests/router-refresh-ui.spec.tsx` | The refresh control in the conversation header: visibility on Router sessions, polling, disabled refresh state, and opening the committed successor without a session-list row |
| `tests/loop-guard.spec.ts` | `LoopGuard` against the committed event shapes: a proven repeat cancels the live turn and then steers a directive naming the counted evidence, eight different actions are left alone however long the turn runs, the intervention budget is spent once and `exhausted` says so instead of repeating itself, a duplicated frame cannot reach a threshold alone, a result is paired to its own call by `callId` rather than to the newest call of that name, a refusal delivered as result text counts as a failure, a run of tool-free messages trips the talk signal, `snapshot` reports only the newest actions for a status row, `stableFailure` treats two differently-timed network errors as one failure, and each signal gets its own directive |
| `tests/router-ui-defaults.spec.ts` | The panel's stored defaults and the task rail's data: an absent preference is filled while an explicit choice and a draft are preserved, project snapshots are merged while unreadable and truncated boards are reported rather than hidden, the board's own `blocks` edges become the walk order (and a cycle is appended instead of dropping work), and no current step is invented when nothing is in progress |
| `tests/workboard-render.spec.ts` | The board rendered to two documents in `.artifacts/` for review by eye: the same markup and the same real stylesheet at the right pane's 232 px and at 420 px, because the test runner measures nothing and a 178 px card in a 232 px pane can only be judged by looking. The host's theme tokens are stood in for, so colours in the artifact are approximate while every length, gap, wrap and clip is real. It asserts only that the exported drawing still contains a gate, so an empty artifact cannot pass as evidence |
| `tests/workboard.spec.ts` | The work board's geometry and the two claims it must never make, on invariants a reader can check by eye rather than on pixel offsets: a row sits one column deeper than every row that blocks it and the deepest blocker wins, a blocker that is not on the board is ignored so a filtered row cannot push the rest right, a cycle is cut and still gets both rows a column, every row gets its own cell, a line joins only two placed rows and there is one per real edge, the canvas grows with depth, and same-depth rows stack rather than overlap. Rendered to markup it prints no 「可以开始」 when the read carried no edges, counts a gated row the same way in both drawings, and stands up a state's count only when that state is present |
| `tests/board-layout.spec.ts` | The lifted placement arithmetic and the two judgments the board reads: unrelated cards become their own islands, a dependent lands one column past its prerequisite, `up`/`down` are restricted to the drawn set, a wire is one cubic path, the lod thresholds and zoom clamps hold, a small drawing is centred, `rankOf` puts running then ready then owing work then done (a gate first), `bucketOf` reads gate/shelved/run/done/todo in that order, and every `tokens.css` selector is rooted at `.superworker-page` with no `:root`/`body` rule |
| `tests/board-keys.spec.ts` | The board's word table: exactly 37 keys in both languages, every Chinese word non-empty and English typed to the same set, `deps.owed.head` empty in English only because the phrase lives in `tail`, no key from a panel that was not ported, placeholder substitution in one pass, an unknown placeholder left standing, and `defaultTranslate` answering in Chinese with its placeholders filled |
| `tests/board-render.spec.tsx` | The ported board rendered to markup: the page owns a `.superworker-page` root and points at no id it lacks, an inactive pane is hidden, an empty workspace says so instead of drawing, the band offers the global scope and both drawings, a state is counted only when it has rows, a blocked row wears the failed mark, a row owing prerequisites says how many instead of claiming it may start, and the map draws one addressed card per node |
| `tests/board-data.spec.ts` | The host→board seam: every board status maps to one state and no other, blocked work draws as a fault rather than "not started", accepted/cancelled work is a wait and not a delivery, only in-progress work runs, prerequisites come from `blockedByIds` alone, `ready` is refused on a read with no edges and granted only to an unblocked not-started row, the five sections partition the rows, the rail's rows win over the view's, `sequence`/`detail` pass through, and one edge is built per real relation |
| `tests/board-css.spec.ts` | The board's stylesheet: every selector in both sheets is rooted at `.superworker-page`, no rule comes from a pane that was not ported, the mount order is tokens then cascade, and the ladder is declared once (in `tokens.css`) and only consumed afterwards |
| `tests/module-gate.spec.ts` | The gate on its own: scope loaded only at running with loading/degraded/failed/not-loaded kept as their own words, process judged by its port regardless of state, unknown failing open; the refusal sentence and the `blocked + reason + automatic resume` contract; and schema 12's up/down on a real SQLite database (column added idempotently, row survives the rollback). |
| `tests/environment-probe.spec.ts` | The probe with fakes only: 未配置 for Kali/paddleocr with nothing set, 未部署 for a closed port, 探测失败 when the probe throws, 部分可用 for python without paramiko, 已就绪 for gh/proxy/disk, loaded-vs-total for the module layer, unknown when its service is absent, plus the ssh-config and ctf_agent readers. |
| `tests/environment-view.spec.tsx` | The page renders six statuses with six different words, shows the fix sentence for an unconfigured Kali and a failed probe, and 重新检测 asks the route again. |
| `tests/module-state.spec.ts` | The module judgement on its own: scope loaded only at running, loading/degraded/failed/not-loaded each kept as its own word, process judged by its port, and an absent or unrecognised answer staying `unknown` (fail-open); plus that only an unambiguous single owner maps a workspace to a module |
| `tests/tasks-view.spec.tsx` | The task view: the seven column headers, finished work hidden until asked, a drawer that says 未记录 for a worker row (no stop button, dependencies say 未知 with the reason on the header), Escape closing the drawer back onto the row that opened it, 状态未知 for an unverified row, and the English wording |
| `tests/board-virtual.spec.tsx` | The list's long-list gate: every row is mounted below `VIRTUAL_MIN`, a 260-row list mounts a window rather than the whole set (and never zero rows), and the spacers above and below keep the scroll height honest |
| `tests/board-mount-styles.spec.ts` | The two "whole layer missing" guards: the board's style tag is mounted once and is actually called from the client entry (after the panel's own sheet, tokens first), and every `var(--superworker-…)` the sheets read has a definition in them — including the four row/list lengths that the port once used without defining |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/control.spec.ts` | The Router switch (its own record, a stop leaves the Executor's `paused` alone, a no-op stop or start is refused, the audit trail keeps the newest entries), deletion's permission boundary (confirm, never the Router conversation, never a conversation this plugin did not create) and what leaves disk: only a session directory holding nothing but session log generations, with an ambiguous or unreadable layout retaining the bytes |
| `tests/router-module-tools.spec.ts` | What the Router admits from a mounted module: the tools a mounted layer contributes are added beside the profile's own, none are admitted when nothing is mounted, the answer stays stable when recomputed under its own restriction, the Router Session really receives them, and they are dropped again once the layer unmounts |
| `tests/router-sessions.spec.ts` | The Router's conversation list, row by row: only a Session whose durable header ran the router preset enters, a worker never does (whatever its preset, id prefix or projected title says, including this machine's running worker), a subagent stays out, and the order is newest first with the permanent conversation leading |
| `tests/router-panel.spec.tsx` | The Router page's control writes: archive-and-refresh for the live generation of a bound Router, delete for a replaced one and never for the live generation, a listed conversation still opens, and no visibility switch is left for a duplicate row that no longer exists |
| `tests/router-footer.spec.tsx` | The Router foot button: it opens the conversation the host reports as permanent, falls back to the management panel when none resolves, and drops its text on the collapsed rail while keeping the accessible name |
| `tests/session-link.spec.ts` | `clipUtf8` cutting on a code point inside DSH's byte budget, `workerTitle` keeping the prefix, `sessionLink` escaping its own label, `loadSessionTitles` surviving either host read failing, and `sessionIdOfHref` reading the scheme and the hash spelling and nothing else |
| `tests/worker-workspace.spec.ts` | `workspaceKeyOf` comparing one directory through its separators and case, `WorkspaceParking` holding a second launch in the same Workspace without making another wait, and a worker Session created with `workspaceId` only and named before its first message |
| `tests/worker-workspace-configured.spec.ts` | The Executor's `workspace` setting: its empty default and absolute-path validation, a worker Session joining the configured directory's Workspace once for every Ticket and joining it in place when it is already registered, and an unset setting keeping the legacy placement — the deepest registered parent, or the ticket directory itself when nothing contains it |
| `tests/state-lock.spec.ts` | The state directory's lock: a lock directory its holder stopped refreshing is taken after the wait, one still held is refused with the holder's trace, and a Runtime that cannot take it mounts in `lockWait` and answers the wait instead of failing |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-worker.spec.tsx` | The borrow page: only conversations that can be borrowed are offered and binding a pending Ticket needs a confirmation, the Router conversation opens in the host's own chat view with its latest line, and plugin discovery says it is unavailable rather than showing a form when the host offers no index |
| `tests/panel-overview.spec.tsx`, `tests/panel-source.spec.tsx`, `tests/panel-trigger.spec.tsx`, `tests/panel-eval.spec.tsx`, `tests/panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-settings.spec.tsx`, `tests/panel-prompts.spec.tsx`, `tests/panel-deployment.spec.tsx`, `tests/panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/tasks.spec.ts` | `GET tasks` against a real SQLite board built by the test: the projects and their tasks newest first, the case-insensitive `?project=` filter, archived rows left out and the per-project row budget, an unknown status reading as the board's fallback, a missing board answering a sentence, the five-second cache, the store's location from the service then `$DSH_HOME` then home, and the route's same-origin fence |
| `tests/panel-tasks.spec.tsx` | The task-list rail: every project's unfinished tasks with their status badges, finished ones behind "show finished", the project filter and the copy-identifier click, the `进行中 / 待审 / 阻塞` counts, the collapse that keeps its count across a remount, and the two degraded answers — a board that is not there and a route that fails — neither of which throws or toasts |
| `tests/turn-recovery.spec.ts` | Malformed SSE fallback, native retry precedence and disabled policies, structured permanent failures, cancellation/pause/replacement, durable attempt counts, terminal deduplication, project-Router delivery, no master self-wake, and no extra ticket turn after native exhaustion |
| `tests/failures.spec.ts` | The deterministic failure log: one record and one Router message per failure, the exit code only when there was one, the sixty-second dedupe window per ticket/session/kind, the bounded log, and the report route — the stored record, a suppressed duplicate, the same-origin fence, and the required `detail` with the strict schema |
| `tests/panel-live.spec.tsx` | The panel on the live channel: the rail reads once and makes no request past the old thirty-second interval, one announcement costs exactly one refetch, a dropped stream shows 「已断开」 with a manual refresh and still does not poll, and the 异常 list renders a recorded failure with its kind, target and exit code and leads with a pushed one |
| `tests/claims.spec.ts` | File claims: the paths a Mandate declares, how they are normalized on either separator, and which of them a second ticket may not quietly take |
| `tests/claims-mandate.spec.ts` | The declared paths carried from the assessment onto the Mandate, including the `claims: ["."]` root that a separator mismatch once let through |
| `tests/context-relief.spec.ts` | `planRelief`: the model-free oldest-span cut of a conversation whose summariser is unavailable, and the refusal to cut text that was never archived |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |
| `tests/project-knowledge.spec.ts` | The project knowledge store: original text archived byte-exact (including a NUL) and deduplicated by source range, the editable latest-state snapshot with its revision, project isolation, survival across a reopen, and the read receipt that refuses a stale revision, a forged Router or a second use, with a failed checkpoint rolling back its partial archives |
| `tests/router-registry.spec.ts` | Stable Router identities against refreshable Session generations: registration and immutable binding, one preparation at a time, the archive-before-switch commit, the refusal of an unverified replacement Session, a stale generation, and a changed project snapshot, and recovery of a prepared refresh from the durable row |
| `tests/router-refresh.spec.ts` | Archive-before-refresh end to end through the Session boundary: the exported complete prefix and its summary are archived before the pointer moves, and a failure at export, summary, create or verify leaves the old Session, its history and its pointer untouched with the preparation aborted |
| `tests/router-ui-defaults.spec.ts` | The two browser defaults are offered only where nothing was chosen (a stored process-tree style including `code`, and a stored or draft-bearing conversation view, are kept byte-identical), a partial merge never passes for a complete one, the board's own `blocks` edges survive the read and are mirrored to the blocked side, an unreadable relation set is reported rather than assumed empty, and `trackOrder` walks a chain in dependency order, appends a cycle instead of dropping its work, and invents no current step when nothing is in progress |
| `tests/router-session-host.spec.ts` | The DSH Session boundary of a refresh: a deterministic content-addressed export of the complete flushed log, the refusal of a short stored prefix or a flush no listener confirmed, admission held only for an idle drained Session and released once, the replacement created with a Workspace and the router preset and verified blank, the refusal to stage it without a Workspace, and the deterministic summary that reads the archive instead of a model's memory |
| `tests/router-gate.spec.ts` | The authority a project Router receives: its own project and that project's durable summary, no decoration for an unrelated Session, no other project's text, and — checked the way the tool guard checks it, at execution time — the superseded Session losing its tools the moment a refresh commits while a different Router keeps its own |
| `tests/worker-watchdog.spec.ts` | The watchdog's refusals as much as its conclusions: a real `Store` on a temporary SQLite file makes "the same process after a restart" a second instance over the same file, and the clock is a plain variable so a grace or response window is crossed without waiting. Nothing touches the network, port 3080, the operator's state directory or a worker Session; `observe`, `send`, `notify` and `fail` are the host's edges and each case records exactly what crossed them |

| `tests/regions.spec.ts` | The region algebra without a host: a worktree write mapping onto its Workspace, whole-path division of overlapping declarations, a total order that keeps wait-die acyclic, and cycles found on a chain, a two-node loop and one entered from outside |
| `tests/coordination.spec.ts` | `WorkspaceCoordinator` over a fake store and clock: two tickets in one Workspace get disjoint regions, a colliding write is denied with the holder named and the holder's own write allowed, a parked ticket starts on release, wait-die queues the older requester and refuses the younger, an ended holder is pruned without a release call, a refused expansion is not queued, the runtime.ts incident is replayed, a conversation the Router started directly is policed through its durable record (a write into a live ticket's region is denied) while a person's own conversation in the same directory is left alone, and 200 deterministic random admit/request/release steps never leave two regions overlapping or the wait graph cyclic |
| `tests/workspace-provision.spec.ts` | Provisioning against a real temporary git repository: a checkout is registered without being created, a non-repository directory is refused by name, a missing directory is cloned through `gh` and verified, two worktrees stay independent, and a resumed launch does not add a second one |
| `tests/router-tasks.spec.ts` | The Router's own task board: `GET tasks` stays available with no Taskboard and carries the worker's session id; a mounted board merges as optional `source: taskboard`; worker upserts are idempotent by request key; ticket rows follow the ticket lifecycle; a message marks the row active; and the rail orders by supplied round ids when present, else by status |
| `tests/router-tasks-e2e.spec.ts` | The write path end to end on a real Runtime: `orchestrator_worker_create` lands a row carrying the Session, `orchestrator_worker_message` touches that row without duplicating it, `ticket.created → assignment.started → ended(done) → resumed → stopped(canceled)` moves the ticket row, `GET tasks` answers `available: true` with no Taskboard and merges a mounted one with `source` tags, and `GET tasks/rail` reports its order |
| `tests/router-task-migration.spec.ts` | Opening a store written before `router_task.project_id` existed: the column is added before the project index is created, the rows from before it survive, and the migration is idempotent — the ordering that used to throw `no such column: project_id` and fail the whole plugin mount |
| `tests/router-readopt.spec.ts` | A plugin instance mounted over live Agents adopts what it already owns: disposing the previous decoration releases the dispatch tools, `adoptLiveSessions()` re-registers them on the same Router Agent, and a conversation the plugin does not own is left untouched |
| `tests/task-iteration.spec.ts` | The iteration contract without a host: the Router group is pinned first while stale groups sink by recency, ties stay deterministic and the input is not mutated, a group with no timestamps sorts last, a task links to its conversation, a task without one refuses a message, create bodies are trimmed and bounded, rows group by project rather than Workspace, and project groups start folded |
| `tests/task-routes.spec.ts` | The workbench's write/lookup contracts: a create body is trimmed and defaulted and keeps an optional project, a non-object or unusable title is refused by code, message bodies obey the same ceilings, the detail view carries a deep link only when a conversation exists, and a row with no Session reports `noSession` |
| `tests/router-replacement-workspace.spec.ts` | A replacement Router stages in the Router's own Workspace (`routerDir`), not the replaced Session's `cwd`: a real `Runtime` with a predecessor whose header points elsewhere still creates the new Session in the Router directory, falsified against the previous "inherit the predecessor's folder" wiring |
| `tests/role-cards.spec.ts` | Role cards: the bundled defaults parse, an unknown or stale card id is refused rather than silently downgraded, and `filterAllowedTools` keeps exactly the card's declared tools |
| `tests/role-card-skills.spec.ts` | Skills belong to the card, not the profile: a card lists and loads only what it declares, an installed but undeclared name is refused, a card that declares skills without allowing the `skill` tool is rejected, and the four forensics roles own four disjoint evidence surfaces (binary, adb, capture, live SSH) rather than four names over one surface |
| `tests/role-card-skill-shadow.spec.ts` | The premise the card-scoped loader rests on, against the real `@deepseek-ai/dsh-tools` registry: a Session-layer registration of `skill` wins the resolution over the host's, so DSH does not publish its profile-wide `<available_skills>` catalog for that Session, and releasing the decoration restores the host loader |
| `tests/round-iterator.spec.ts` | The round iterator: ordered rounds advance only on a passing verdict with evidence for every condition, a session end is intervening or blocked and never a pass, exhausted attempts block, and state survives a save/load round trip unchanged |
| `tests/worker-incident.spec.ts` | Worker incidents on a real Store: two aborts are one incident with two demands and no third, three identical asks escalate once, different questions stay separate, a self-reported capability gap reaches the Router without a tool, residue stays outstanding until every declared resource is released and a session end degrades it, the re-audit plan follows the round phase and refuses to un-pass accepted work, the first disposition wins while a recurrence reopens, an undelivered revision survives a restart, malformed state is reported rather than repaired, and pruning keeps an open incident |
| `tests/router-role-plan.spec.ts` | The Router role plan: roles, rounds and handoffs validate, a stale plan revision is refused, and round usage and evidence accumulate without a newer revision being overwritten |
| `tests/direct-role-surface.spec.ts` | The tool surface a directly-created worker receives from its role card, and the card binding's staleness rules at creation |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; and `async.ts`.

| `tests/module-gate-automount.spec.ts` | Module gate automatic mount behavior |
| `tests/progress-reader.spec.ts` | Read-only event projection boundaries |
| `tests/worker-progress.spec.ts` | Worker progress observation |
| `tests/model-router.spec.ts` | Pure feature, eligibility and ranking regressions |
| `tests/model-router-service.spec.ts` | Backend hook/off/manual/transport/catalog delisting regressions |
| `tests/model-router-view.spec.tsx` | Router panel evidence and scene preview rendering |

## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

The main Session has 15 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |
| Workspaces | `orchestrator_workspace` |

`orchestrator_route` accepts 1鈥?0 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session also has DeepSeek Harness's `skill`, `bash`, `read`, `read_image`, `job_output`, `job_list` and `job_kill`. Avoiding code reads is a prompt rule, not a tool restriction.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`). Shell commands and job waits return after 5 seconds. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker.

The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has six application tools:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill and todo tools, and no delegation tools. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/鈥, `github/鈥 | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
