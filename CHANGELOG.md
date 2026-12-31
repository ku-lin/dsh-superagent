# Changelog

All notable changes to this repository are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims at
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Because this package ships inside DeepSeek Harness, the `engines.dsh` range is part
of the compatibility surface: a change that raises it is a breaking change. The
`1.x` line is the first published line; the upstream prototype it is based on called
itself `0.1.0`, which is why this repository starts at `1.0.0` instead.

## [Unreleased]

## [1.4.0] - 2026-12-31

### Router 默认并发与消息回执

- 默认启用 `parallelDispatch`。Router 优先把独立任务分给多个 worker，使用 `orchestrator_worker_batch` 一次提交、逐项接收回执。设置为 `false` 可恢复原单派入口和指引。
- `DirectDispatch` 让单派和批派共享直接派发额度。就绪任务按先后顺序启动，超额任务自动排队。用 `depends_on` 声明前置任务，用 `writes` 声明文件或目录；写入范围重叠时串行执行，释放后自动接续。队列为进程内状态，写入保护依赖声明。
- P0-1：前台默认异步返回，限制重复等待和进度查询，避免 Router 因等待 worker 而无法接收新问题。
- P0-2a：以 `requestId` 去重，用 `messageId` 关联接收、入箱、消费和回答事件。独立保存消息回执，通过 `router-message` SSE 推送状态，区分真人输入与后台通知。
- P0-2b：面板显示待投递、已入队、已读取、正在回复和已回答等阶段。断线重连后补齐记录，重复或迟到的事件不会产生重复气泡或让状态倒退。
- P0-2c：独立沙箱使用真浏览器、原生 DSH 和受控模型桩。20 条忙时消息的本地反馈、HTTP 确认、回执可见时间 P95 分别为 12、14.7、35.6 毫秒；同一请求重试 10 次只受理一次，20 条消息无丢失、无重复，`worker_stalled` 通知期间插话有回执和回答，未重复派发。以上为沙箱观测，不代表线上模型延迟。

### Fixed

- **A task's status is what its conversation is doing, not that it was created.** `router_task` rows were written `in_progress` when a worker was published and never revisited, so a dozen long-idle tasks still read 进行中 while only one conversation was running. Worker-bound rows are now reconciled against the host's live Sessions on every read: running → in_progress (never over blocked/done/cancelled), idle → todo, a conversation the host no longer has → done; when the host cannot answer, the row keeps its stored status, is marked `stateUnknown`, and the board prints 状态未知 instead of counting it as running. Ticket rows keep their own lifecycle. The first read after the upgrade is also the backfill — no migration script.

- **The rail no longer calls a round order a status order.** The one line above the board had two answers — "by real edges" or "by status" — while the board itself could be drawing its columns from a run's rounds, so a live instance showed 「看板无依赖边，按状态排序」 over two round columns. It now answers three ways: `按 N 轮排序` when a run published a `sequence`, the edge count when a board published `blocks`, and status order only when neither authority spoke. Found by looking at the board in a real throwaway DSH instance, not by a test: each statement was true on its own.

### Added

- **A second source is reported beside the answer, never folded into it.** When the Router's rail answer has no axis of its own (no sequence, no edges), one extra board read is made: if a mounted Taskboard holds real `blocks` edges, the pane states how many, and borrows none of them. The two id spaces differ — `router_task.id` against a board `identifier` — so a merge would invent pairings neither side stated, which is exactly the one thing a dependency drawing must not do. Once the answer has a sequence there is nothing to add, and nothing is said.
- **The rail's round sequence reaches the pane at all.** `roundOrder()` was implemented on the Runtime but never put on the host object the routes are built from, so `GET tasks/rail` fell back to `status` for every deployment and every stored round was invisible: the map could only ever draw one column. The member is handed over now, each round is published with the Session it bound to, and a published task finds its column through that binding — no `router_task` column, no migration, and nothing for the Router's publish path to know about. A task whose round never bound a Session stays in the unnamed column rather than being placed.
- **The rail says which authority it ordered by, and the board draws columns from it.** `GET tasks/rail` now carries `sequence` (the run's round keys verbatim, omitted — not empty — when no run supplied them), `edgeSource` (`rounds` / `taskboard` / `none`), and a `sequenceIndex` per row. The board reads that instead of assuming: a published sequence *is* the columns, gated between whole rounds rather than between cards, and a row the sequence never named stands in a last unnamed column. `edgeSource: 'none'` means nobody said what precedes what, so no row claims to be ready — the one claim this pane must not make. No card-to-card edge is ever invented from a round sequence.
- **The task pane is a board, not a spine.** The right pane's **Iteration** tab now draws the work twice from one state classification: a dependency map (cards on a depth grid, real `blocks` edges as curves, drag to pan, wheel or the corner controls to zoom) and a list grouped by state with the work waiting on a person first. Both drawings read the same `bucketOf`, so the band's counts cannot disagree with either. A row says **ready** only when the read carried dependency edges at all — an edge that was not read is unknown, not absent — and a cycle is cut rather than followed, so a board mistake cannot hang the layout or push a whole ring one column out. `src/client/workboard.tsx`, with `depthsOf`/`placeOf` pinned by `tests/workboard.spec.ts`.

- **The Router's task aside is the iteration board.** The aside that listed the task board's rows as grouped text now draws the board itself: the same rows, read once and drawn twice (dependency map and state list), with the aside's project filter and "show finished" switch narrowing what the board is handed. The 18 rules of the old list and its badge set are gone; a row's press still copies its identifier, or the conversation link when the rail named one. The collapse tab keeps its count.
- **The rail publishes the relations it was actually given.** `rail()` took no relations and wrote `blocksIds`/`blockedByIds` as empty arrays on every row, so every deployment saw `edgeSource: 'none'` and no row could ever be called ready. It now takes an optional map keyed by identifier and publishes exactly that; a row the map does not name stays edge-free, which is "not supplied", not "nothing precedes it". No migration, no new column, and `tasks.ts` untouched.

## [1.3.3] - 2026-11-30

### Fixed

- **A sourceless deployment consumes its effect queues.** `Runtime.paused()` (`src/app/runtime.ts`) tested `!setup.configured()`, while `Setup.ready()` is the predicate that counts a deployment with no Source at all as finished. In a sourceless deployment `configured()` is false forever, so the `assessment` effect (limit 4) and the `reply` effect (limit 1) held at concurrency 0: candidate cards never reached the Router and outbound messages stayed `pending` — even though the panel said processing was not paused, because the Executor's launch/delivery path already read `ready()`. Both paths now share one `paused()` predicate on `Setup.ready()`, and the Router's prompt receives the Executor's own environment variables instead of claiming setup is still waiting. A deployment whose configured Source failed to resolve is still not ready, so it starts no worker.

## [1.3.2] - 2026-11-30

### Fixed

- **The scoped package can find its own root.** `packageRoot()` (`src/infra/paths.ts`) only accepted a `package.json` whose name was exactly `dsh-superagent`; the published scoped copy is `@kulin/dsh-superagent`, so it threw `dsh-superagent package root not found` at import and the host registered no plugin routes. It now also accepts a name ending in `/dsh-superagent`. `1.3.1` is deprecated.

## [1.3.1] - 2026-11-30

### Fixed

- **A loadable scoped package.** The published `@kulin/dsh-superagent@1.3.0` was skipped by DSH on install: `scripts/publish-scoped.mjs` rewrote the plugin self-references to `@kulin/...` without quoting, and an unquoted YAML scalar may not begin with `@`, so the bundle overlay failed to parse (`YAMLException: bad indentation of a mapping entry` at `name: @kulin/dsh-superagent`). The package installed but the plugin never started. The self-references are now quoted; `1.3.0` is deprecated and this is the first loadable scoped release.

## [1.3.0] - 2026-11-30

The Router stops being a special sidebar group and becomes an ordinary conversation that lives in its own Workspace,
and it can be replaced without losing what it knew: the old conversation's text is archived before the replacement
takes over. A worker or a conversation that stops is reported to the Router by a fixed code path.

### Added

- **A round iterator with `orchestrator_round_*` tools** (`src/core/round-iterator.ts`, `src/app/round-iterator.ts`, `src/app/tools/rounds.ts`). A goal is an ordered list of rounds, each with acceptance conditions; a round advances only on a passing verdict backed by evidence for every condition, a session ending is recorded as intervening or blocked and never as a pass, and exhausted attempts block the round. State is saved under an optimistic revision so a stale writer is refused.
- **Workspace coordination** (`src/core/regions.ts`, `src/app/coordination.ts`). Declared paths are divided into disjoint regions per Workspace; a pre-execute guard denies `write`/`edit` into another live Ticket's claim and queues or refuses a competing request by wait-die, pruning holders whose Ticket ended.
- **Workspace provisioning and the `orchestrator_workspace` tool** (`src/app/workspace-provision.ts`, `src/app/tools/main.ts`). `ensureWorkspace` clones the configured `workspaceRepository` and registers the directory; `ensureWorktree` gives a Ticket its own `git worktree`; both are idempotent, and `orchestrator_workspace` exposes the result.
- **A default state directory, so a clean install starts.** `stateDir` is now optional: unset, the plugin uses `<DSH_HOME>/superagent` (or `~/.dsh/superagent` when `DSH_HOME` is unset) and creates it on first start. A profile that installs the plugin with no configuration therefore no longer fails the host's startup on a missing required key; an explicit absolute `stateDir` is still honoured, and a relative one is still refused.
- **A configurable Workspace for worker conversations** (`executor.workspace`, the Execution settings' *Workers'
  Workspace*). A worker Session is created with a `workspaceId` and no `cwd`, so its Workspace decides its directory —
  and until now that Workspace was whichever one contained the ticket directory. Because the ticket directory defaults
  to `<stateDir>/work` and a state directory usually sits inside the deployment's own checkout, every worker was filed
  among the project's own conversations. Setting this field puts them all in one directory's Workspace instead, created
  and registered on first use, while the Tickets keep directories of their own. `createDirectWorker` follows it too,
  after a directory the person names. Left empty — the default, and every existing installation — the legacy placement
  is unchanged.
- **A Workspace of the Router's own.** Router conversations are created with `cwd` set to a directory this plugin owns
  (`routerDirectory()`, `$DSH_HOME/state/superagent/router-workspace`), registered as its own Workspace, so the sidebar
  lists them natively and the Router is accounted to nothing else. `selectRouterSessions` now reports `atHome`, which
  says whether a row already lives there; a Router created before that directory existed keeps its old `cwd`, still
  lists, and is the only case where a duplicate native row is hidden.
- **The Router's door in the sidebar foot.** One `sidebar.footer.action` button (`src/client/router-footer.tsx`) opens
  the permanent conversation from anywhere. Its id comes from the host's own list, so a replaced Router never leaves it
  pointing at a dead Session; with no conversation to open it falls back to the management panel. It only navigates.
- **Stable Router identities over refreshable generations** (`src/app/router-registry.ts`). One preparation at a time,
  `commit` archives the complete source Session before it moves the pointer, and `read`/`operate` refuse an inactive
  generation or a pending refresh, so a Session replaced by a refresh cannot keep operating its project. The gate is
  rechecked at execution time, which is what takes the tools away from the superseded Session the moment a refresh
  commits.
- **Archive before refresh** (`src/app/router-refresh.ts`, `src/app/router-session-host.ts`). Hold the Session's
  admission, export its complete flushed log, summarise deterministically, create and verify the replacement, then
  commit once; a failure at any step aborts the preparation and leaves the old Session, its history and its pointer in
  place. The four management routes answer it, and `scripts/accept-router-refresh.mjs` drives them against a live host.
- **Project knowledge** (`src/app/project-knowledge.ts`). The project's original conversation text is archived
  byte-exact by `(project, Session, source range)` with a SHA-256 and idempotent re-import, kept apart from the editable
  latest-state summary with its CAS revision. `read` mints a single-use receipt naming the Router, project and revision;
  `operate` consumes it in the same transaction as the caller's durable write and refuses a stale revision, a forged
  Router or a changed binding.
- **A silent patrol** (`src/core/patrol.ts`, `src/app/patrol.ts`). `findings` derives what is worth telling the Router
  from facts the Store already holds — a worker gone quiet, an Assignment running too long, a question only a person can
  answer, an Input that could not be handed over, a `reply` the queue gave up on. Only additions wake anyone, and a key
  already reported never re-announces itself; the host arms one timer for `nextDue` instead of polling, and the baseline
  moves only after the notice left the queue, so a failed notice is re-sent rather than recorded as delivered.
- **`planRelief`** (`src/app/context-relief.ts`): a model-free oldest-span cut for a conversation whose summariser is
  unavailable. Not installed by `src/index.ts` — reducing Router context without archiving it loses decisions, so that
  path goes through `router-refresh.ts` instead.
- **Stall detection for conversations the patrol cannot see** (`src/app/worker-watchdog.ts`, `src/app/watch-host.ts`).
  A Ticket has an Assignment the patrol can read; a conversation the Router opened with `orchestrator_worker_create`, or
  messaged with `orchestrator_worker_message`, has only the moment it was handed the work — so a worker that ended its
  turn without answering left nothing any timer noticed. `WorkerWatchdog` keeps one durable record per hand-off and acts
  on exactly one verdict: an idle conversation with no answer past `idleGraceMinutes` is asked for a status first, and
  only if that goes unanswered past the response window is it reported to the Router and the original assignment
  re-driven once before the run ends as failed with a recorded reason. A worker that is `running`, or whose shell jobs or
  subagents outlive its turn, is **never** cancelled, drained or recovered — only reported once when quiet past
  `quietMinutes`. A probe that times out, or a host that refuses for any reason other than `session-not-found`, is
  `unknown`: it neither opens nor closes an idle or missing sighting, and the response window accrues only from idle time
  witnessed at both ends, so a host that stops answering cannot manufacture a stall. State transitions, notices and
  terminal failures share one `store.atomic` transaction, and a send intent is persisted before delivery and retried
  under a stable id, so both a crash and an ambiguous send survive. Windows are the new `watch` settings block
  (`idleGraceMinutes`, `quietMinutes`, editable in the Execution settings), applied on the next tick without a restart.
- **The Fixture of a silent end is distinguishable from a hand-off.** A worker's own `orchestrator_report` and the
  `waiting` report the Executor writes when a turn ends look identical in the Store, which is why the `waiting` exemption
  in the patrol used to swallow exactly the case it should have reported: a turn that ended with nothing. The Executor's
  stand-in is now marked (`by: 'executor'`, and `unreported` when the worker said nothing at all), and the patrol reports
  that state under its own key — an idle, reachable worker whose cheapest next move is a status request, not a restart.
  The borrowed-Session path had the same hole (no text and no report returned silently) and is covered too.
- **`scripts/` for the acceptance work**: refresh/concurrency/durability against a live host, the real-archive replay,
  the router guard and tool surface read from the host, `session-header`/`session-progress`/`session-roundtrip`, the
  delegated-Session inventory and the preset-label check. `docs/009-router-acceptance.md` records what each one proved
  on this machine and which conclusions came from a test rather than a host.
- **The loop guard, and the trace it feeds.** A Router that circles — the same call with the same arguments, the same
  failure, or several turns of talk with no tool at all — is now noticed by the plugin rather than by the person reading
  the conversation. `core/loop-watch.ts` counts those facts from the Session's own committed events and decides; the new
  `app/loop-guard.ts` acts, by cancelling the running turn once and steering a directive that names the count and asks for
  a different class of action, then stopping: one automatic intervention per Session, after which it reports the budget as
  spent instead of promising more. Counts are repeats, never seconds, so a long turn doing many different things is left
  alone. A generation whose every call is refused as *replaced by a refresh* is reported as retired and steered nothing —
  the work continues in its successor, and advice sent here would reach nobody.
- **`routerDir`: a deployment can name where the Router lives.** The Router's own Workspace was fixed at
  `<stateDir>/router-workspace`, so a deployment whose Router works on one project could not file that conversation with
  the project — it sat beside the plugin's database instead. The new optional key names the directory (empty keeps the old
  default, resolved at startup so no caller re-decides it), and a replacement Router joins it rather than inheriting its
  predecessor's folder.
- **`GET router-trace`, and the right-pane strip that reads it.** One row per call as the model actually made it — the
  tool's name and its arguments verbatim, and whether it finished, failed, or is still running — beside the intervention
  budget and the silent-turn count. This is the deliberate opposite of the process tree's rendering, which drew a call's
  arguments as generated Python and made a Router that ran `bash` and read files look like it was writing Python it never
  wrote. A trace that cannot be read says so rather than drawing an empty one.

### Changed

- **The Router admits the tools a mounted module contributes.** The tool set a Router Session runs with is the
  profile's own plus what the mounted layer registers, nothing when nothing is mounted, stable when recomputed under its
  own restriction, and dropped again once the layer unmounts.
- **`sessions.ts` creates a Router the same way it creates any other conversation**: with a Workspace and the router
  preset, named before its first message, and verified blank before a refresh stages it.
- **A replacement Router now joins the Router's own Workspace, not its predecessor's directory.** Creating the first
  Router already resolved the dedicated directory, but the refresh path derived the replacement's Workspace from the
  replaced Session's `cwd` — so every generation inherited whatever folder the last one happened to sit in, and the Router
  could never be placed on its own without the next refresh undoing it. The replacement now asks `routerWorkspace()` first
  and keeps the previous rule only as the fallback for a host that cannot prepare that directory, which is what the old
  behaviour silently did in every case.

### Removed

- **The virtual Router workspace** (`src/client/router-workspace.ts` and its stylesheet rules). One group injected into
  `sidebar.workspaces`, plus a `style[data-plugin-css]` rule that hid the native row of any conversation the group also
  drew, is replaced by the native listing and the foot button above. The Router page loses its duplicate-row switch and
  its locator, because there is no longer a second list to disagree with.

## [1.2.7] - 2026-11-21

The Router's right-hand side now carries the Taskboard's task list, and it is kept current by a push channel instead of
a timer. A worker that stops because of an error is reported to the Router by a fixed code path, never by a model.

### Added

- **A task-list rail beside the Router panel.** `GET tasks` answers every Taskboard project with its tasks — the
  identifier, the title, the status, the priority and when it last changed — and the panel draws it as a collapsible
  rail (280px, one column below 1080px) on the right of the management panel. A project selector and a refresh button
  sit at the top with the time of the read; the summary counts `进行中 / 待审 / 阻塞`; each row carries a status badge
  — todo grey, in progress blue, in review violet, blocked red, done green, canceled struck through — and finished
  tasks are hidden until "显示已完成" is on. It keeps its own switches across a panel remount and folds to a
  one-column tab that keeps its count.
- **The route is read-only and never repairs the board.** Every read opens `node:sqlite` with `readOnly: true` and
  closes it in the same call, so it can neither write nor rewrite a WAL; the answer is cached for five seconds, and a
  board change clears that cache. `?project=<key>` narrows the answer to one project by its key, ignoring case. The
  board's location is the mounted Taskboard service's own `config.databasePath` when it can be read, then
  `$DSH_HOME/taskboard.sqlite`, then `~/.dsh/taskboard.sqlite`, so a profile that pins an absolute path is followed
  and dsh-superagent keeps no dependency on the Taskboard package.
- **A board that is not there is a sentence, not an error.** A missing store, an unreadable file or a locked database
  answers `available: false` with one line of detail: the rail shows it and the rest of the panel, including the
  Router conversation, keeps working. No error toast, no thrown request.
- **A live channel, so the panel stops polling.** `GET /orchestrator/api/stream` is one Server-Sent Events stream per
  open panel: it opens with a `hello` frame carrying the current revision of every topic, then pushes a `change` frame
  naming the topic that moved (`tasks`, `tickets`, `failures`, `overview`, `settings`). The host publishes after the
  write commits, so a rolled-back transaction announces nothing. DSH's own web server already supports this — a prefix
  route may hold its response open, and its gzip middleware skips `text/event-stream` — so no second listener and no
  change to `node_modules` were needed. The route is registered separately from the JSON routes: a host that refuses it
  loses only push updates.
- **The task rail is event-driven, and says so when it is not.** The thirty-second `GET tasks` poll is gone; the rail
  reads once on mount and again when the host announces a board change. When the stream cannot open or drops, the rail
  shows 「已断开：不会自动刷新，请手动刷新」 with a manual refresh button, and **nothing polls in its place** — a silent
  fallback would hide the very failure that state reports. The connection retries on a bounded backoff, so it recovers
  by itself once the host is back.
- **A deterministic failure report, with no model in the loop.** `FailureLog` (`src/app/failures.ts`) records one
  structured alert per incident and queues it for the Router through the existing `relay` effect, so a stopped Router
  holds the alert instead of losing it and a restart keeps it. The records are also the answer to
  `GET /orchestrator/api/worker/failures` (newest first, `?ticket=` and `?kind=` narrow it), which the panel lists as
  「异常」 beside the Router workspace with the kind, the ticket, the exit code, who reported it and when.
- **Five code paths record a failure, each because an event said so:** a worker conversation disposed while its
  assignment still ran (`crash`); a turn the host closed with reason `error` (`turn-error`); `agent/error` that no
  transient retry covers (`agent-error`, or `exit` when the error carries an exit code); a worker's own
  `orchestrator_report` of `failed` or `blocked` (`report-failed` / `agent-error`); and a background job that settled
  `failed` (`exit` with its code, else `crash`). A failed launch adds `launch`, `timeout` (a prepare command that hit
  its ten-minute bound, judged by the error's cause rather than by its call site) and `exit`.
- **`scripts/report-failure.mjs`, so an external process reports the same way.** `--ticket`, `--session`, `--kind`,
  `--detail` and an optional `--exit-code` go to `POST /orchestrator/api/worker/failure`, which is same-origin fenced
  like every other write (`x-orchestrator-request: 1`, credentials omitted). Exit codes: `0` recorded or deliberately
  suppressed as a duplicate, `1` the host refused or was unreachable, `2` the arguments were wrong. `--url` selects the
  host, defaulting to `DSH_SUPERAGENT_URL` or `http://127.0.0.1:3082`. A repeat of the same ticket, session and kind
  inside sixty seconds answers `{ recorded: false, duplicate: true }` rather than failing, and that window is what keeps
  one incident's several paths from waking the Router with several alerts.

### Changed

- **The task rail no longer polls.** It reads once on mount, when the host announces a board change, and when a person
  presses refresh. A burst of announcements costs one request, and an idle panel costs none.
- **A worker that reports `failed` or `blocked` reaches the failure log in the same transaction as its report**, so the
  panel's 异常 list and the Router's queue can never disagree with the ticket. The report's own relay is still queued
  first, so what the main Session reads first is unchanged.
- **A prepare command's failure keeps its cause.** `PrepareFailed` now carries the original error, which is what lets
  the log tell a timeout apart from a non-zero exit instead of guessing from the message.

Operator control over the Router conversation: stop it, start it again, and delete the conversations this plugin owns.
All three writes are audited, require the panel's same-origin request header, and live under `/orchestrator/api/`.

### Added

- **Stop and start the Router from Settings › Superagent.** `POST router/stop` records `paused: true` with an optional
  reason and `POST router/start` clears it; `GET state` reports the switch as `router`, next to — and separate from — the
  Executor's own `paused`. Stopping deletes nothing and loses no history: every message bound for the Router conversation
  waits in the durable effect queue (the `relay` effect's new `queue` delivery) and is handed over in arrival order once
  the Router starts again. Running Tickets and their workers keep working, because the Executor's gate is untouched.
- **Delete a worker or router-level conversation.** `DELETE sessions/:id?confirm=true` archives the conversation, stops
  its work, detaches it from every Workspace that accounted for it, drops its projection-cache row and removes its stored
  log when the persistence backend exposes a root. `confirm` is required, and the permanent Router conversation refuses to
  delete itself — the panel offers no button for it either. A conversation this plugin did not create is refused, so a
  person's own conversations are never touched. The report says what happened, including whether the log was `removed`,
  `absent` or `retained` (with the reason).
- **The same three operations as model tools** (`orchestrator_router_stop`, `orchestrator_router_start`,
  `orchestrator_session_delete`), each describing the explicit human request it needs. A no-op is answered as a refusal
  carrying the current state, instead of failing the turn.
- **An audit trail** of the panel's and the tools' writes (`router-switch` and `audit` in the store, newest 200 kept),
  naming the operation, its target, the origin and whether it took effect.

### Changed

- `POST router-chat` answers `{ sent: true, queued: true }` while the Router is stopped, so the panel can say the message
  is waiting rather than delivered. A worker's answer to the Router goes through the same queue instead of waking it.

### Notes

- `router/stop`, `router/start` and `DELETE sessions/:id` are served by the host, so a running DeepSeek Harness picks them
  up only after it restarts; the Settings buttons need a page reload (or a client-plugin HMR rebuild) as well.

## [1.2.5] - 2026-11-21

### Changed

- Move Superagent management access into Settings › Superagent. The section opens the existing management console and keeps the Router group locator, duplicate-row visibility switch and router conversation list.
- Remove the Router workspace rail entry and Router footer action. The virtual Router group remains at the bottom of the workspace list.

## [1.2.4] - 2026-11-21

A display rule only: a worker conversation is no longer listed in the virtual Router workspace. It stays where it was
created — in the Workspace its ticket works in — so the Router group lists the Router's own conversations and a worker is
found under the workspace it belongs to. Worker creation, naming, routing, presets, the bundle id and the
`/orchestrator/api/` surface are unchanged, and there is no data migration.

### Changed

- **A worker stays in its own Workspace instead of the Router group.** `selectRouterSessions` selects only Sessions whose
  header ran the router preset; the worker preset, the `worker-` id prefix and the `worker-` projected title no longer
  make a Session a member (derived Sessions are still excluded). `GET router-sessions` therefore answers with the
  Router's own conversations and no worker row.
- **The group hides only the rows it renders, and only while it is in sight.** The suppression rule names the listed
  conversations alone — a `worker-` row is never named, even from a host older than the bundle that still answers with one
  — and is skipped while the group is folded or scrolled out of view (the group is pinned to the end of a populated
  workspace list), so a conversation is never hidden behind a group the person cannot see. The rule is recomputed when the
  sidebar scrolls or resizes.
- **A worker title in the Router transcript still opens that conversation.** The transcript linkifier now reads titles
  from the Router's own rows plus the management catalog (`dsh-sessions`), which lists worker Sessions, instead of from
  the group's membership (see `src/client/session-links.ts`).

### Notes

- `router-sessions` is served by the host, so a running DeepSeek Harness picks the new membership up only after it
  restarts; the client bundle needs a page reload (or a client-plugin HMR rebuild) as well.
- `tests/router-sessions.spec.ts` pins the new rule with this machine's worker (`worker-3e7503559090ac72f7c4d26f95654fee`)
  and `tests/router-workspace.spec.tsx` pins that a worker's native row is never named by the rule, that a folded group
  hides nothing, and that a group scrolled out of sight hides nothing.

## [1.2.3] - 2026-11-20

Fixes the sourceless deployment: a Router-only installation (no GitHub or Feishu Source configured) accepted a Ticket and
then never ran it, because "no Source" was read as "not set up". `engines.dsh`, the bundle id, the preset ids and the
`/orchestrator/api/` paths are unchanged; there is no data migration.

### Fixed

- **A deployment with no Source executes the Tickets it is given.** `Setup.sourceless` left `configured()` false, so
  `Runtime.paused()` stayed true and the Executor's `launch` handler reported a concurrency limit of 0: a ready Assignment
  was enqueued and never dispatched, and no worker Session ever appeared. `Setup.ready()` now separates the two states —
  a resolved Deployment, or a deliberate deployment with no Source at all — and the Executor's launches and input
  deliveries are held on `ready()` instead of `configured()`; a person's Ticket ran nowhere until now.
- **A Deployment that did not resolve still holds everything.** `ready()` is false while setup recorded a problem
  (`setupPending`, a missing repository or CLI, a foreign file in the state directory), so an installation that is half
  configured still starts no worker, keeps its effect queue, and polls nothing: the safety this bug traded on is intact.
- **A pass runs, and keeps due effects moving, once setup has finished.** `Passes` gates on the same `ready()` rather
  than on `configured()`, so a launch deferred by a full worker-slot budget or a parking lease is retried by the two-second
  tick instead of waiting for an effect that never runs; each effect kind still holds itself at limit 0 while it cannot run.
- **A worker's tools and environment no longer read a Deployment that does not exist.** `orchestrator_report`'s
  `pr_number` description named the agent's GitHub account at registration, so creating a worker Session in a sourceless
  deployment threw `dsh-superagent is waiting for setup` and failed the Ticket; `ticketEnvironment` also required the
  resolved Deployment. The account is named only when setup resolved one, and a Source's environment values (which are
  the only ones that read the Deployment) are simply absent, while the Executor's own variables such as
  `DSH_SUPERAGENT_DIR` stay.

### Tests

- A sourceless restart over a Ticket whose worker was interrupted now starts that worker again, with its directory
  prepared and its Assignment running; the same restart with a Source whose CLI is missing starts none.

## [1.2.2] - 2026-11-20

Makes a worker conversation findable from the Router the moment it exists: the title is committed at creation and
verified, and the Router's conversation names the worker with a link that opens it. Also fixes a restart defect: a
process that was killed leaves its state directory lock behind, and the next start now waits that lock out instead of
failing to mount the plugin, whose `/orchestrator/api/` routes then answered 404 and whose panel said it did not respond.

### Fixed

- **A worker is named when it is created, not after it is composed.** `session.create` takes no title, and DSH lists a
  Session as 未命名 until a `session/title` event lands. `Sessions.ensure` now renames immediately after creating the
  Session (before the role model, prompt sections, skills and tools are loaded), then again at the end, and each attempt
  is read back from the title service and retried once: a rename that the host dropped is logged instead of leaving a
  nameless row in the sidebar and in the Router workspace group.
- **The title fits the host's own budget.** The ticket's words are clipped to 56 UTF-8 bytes, so DSH's 80-byte limit
  never cuts the `worker-<id8> · ` prefix or a CJK character in half.
- **A start waits out the state directory lock its killed predecessor left.** The stale window is 5 seconds now (it was
  30) and a start makes up to ten attempts, one second apart, so a lock directory that stopped being refreshed at the
  kill ages out inside the wait instead of refusing the start: the reported cases had its mtime 7 s, 13 s and 16.5 s
  behind, inside the old window and outside the new one. The wait is synchronous and lasts about ten seconds at most.
- **A lock that is still held no longer unmounts the plugin.** Rather than throwing out of the Runtime, the start records
  `runtime` health as `lockWait` with the lock's path and the holder's last refresh, logs the same, and registers
  `/orchestrator/api/` anyway: every route answers 503 with that health entry and with the lock's path, attempts and
  wait, so the panel and `scripts/dsh-superagent status` read "waiting for the state directory lock" instead of the 404s
  of routes that were never mounted. Source plugins stay mounted too: their kinds register, and their polls stop at
  `configured() === false`.
- **The `runtime` entry tells three states apart:** `starting` while the application boots, `starting` with the
  `lockWait` code while another process holds the state directory, and `error` with the `lockError` code when the
  directory cannot be locked at all.

### Added

- **A worker's report carries its conversation.** `worker_report` and `worker_attention` relays, and the
  `orchestrator_worker_list` and `orchestrator_worker_message` results, now include
  `worker: { session, title, link }`. `link` is a Markdown link whose label is the worker's title, and the Router is
  told to copy it into what it tells a person.
- **The link opens the conversation.** DSH's Markdown renderer hands `http(s)` links to the browser and drops any other
  scheme, so the client bundle turns every worker title it knows into a button that opens that Session through
  `uiWorkspace.openSession` — the same navigation the sidebar rows use, so the Router's page stays in history. It also
  intercepts a `dsh://session/<id>` anchor whenever a host does render one.

## [1.2.1] - 2026-11-20

Fixes the 1.2.0 worker defect: worker conversations were never created, so a ticket
ran nowhere and nothing appeared in the Workspace list. `engines.dsh`, the bundle id,
the preset ids and the `/orchestrator/api/` paths are unchanged; there is no data
migration.

### Fixed

- **A worker conversation is created again.** 1.2.0 passed both `workspaceId` and
  `cwd` to `session.create`, which DSH refuses (`session.create accepts workspaceId
  or cwd, not both`), so every worker launch failed before the Session existed. A
  worker is now created with `workspaceId` only: DSH derives the directory from
  `workspace.path`, exactly as it does for a conversation a person starts by opening
  that directory.
- **A worker joins the Workspace for its ticket's directory**, not the Workspace the
  client happens to show. The directory is compared on its canonical form (resolved,
  separator-normalized, case-insensitive on Windows) against every registered
  Workspace; a directory that has no Workspace gets one registered the way opening it
  would. The conversation therefore lands in that Workspace's `sessionIds`, so it is
  listed, openable, and resumable.
- **The ticket directory is no longer the Session's `cwd`.** It stays what the
  Executor prepares and writes (worktree, logs, evidence); the Session's directory is
  the Workspace root, which is also where the worker's shell starts.

### Changed

- **One worker per Workspace at a time.** A launch whose Workspace already holds a
  worker is parked behind it and re-enqueued when that Workspace frees (checked every
  five seconds); different Workspaces keep running in parallel. Parking holds no global
  worker slot, so a long worker cannot starve unrelated directories.
- **Known limitations are documented.** The worker's shell starts at the Workspace
  root, and `danger-full-access` means no filesystem fence around it (README).

### Upgrade notes

1. **Open tickets recreate their worker on their next launch.** 1.2.0 never created
   one, so there is nothing to migrate; a ticket that failed to launch retries with the
   new placement. Nothing is deleted.
2. **Conversations from 1.1.0 stay where they are.** A worker created by 1.1.0 keeps
   its `cwd`; only new Sessions are created with a Workspace alone.

## [1.2.0] - 2026-11-19

A worker becomes an ordinary conversation you can find and talk to, and the Router
talks to it instead of waiting on subagents. `engines.dsh`, the bundle id, the preset
ids and the `/orchestrator/api/` paths are unchanged; there is no data migration.

### Changed

- **A worker conversation lives in the Workspace you have open.** `Sessions.ensure` joins
  the Workspace the client shows as its default and keeps the ticket's directory as the
  Session's `cwd`, instead of creating one Workspace per ticket directory. A worker is
  titled `worker-<id8> · <ticket title>`, so it is findable in the list, openable, and
  resumable like any other conversation.
- **A worker spawns no subagents.** `subagent`, `list_subagent_models`, `send_message`,
  `list_agents` and `interrupt_agent` are gone from `WORK_TOOLS`, and the worker preset
  loses its delegation group. A worker reports through the ticket's own
  `orchestrator_*` tools.
- **A turn's end no longer waits on subagents.** `untilQuiet` only waits for the worker's
  own shell jobs; a leftover child of a borrowed conversation cannot hold a ticket open,
  and the 30-minute limit no longer reports "subagents still ran".
- **The Router talks, it does not wait.** `orchestrator_worker_message` now defaults to
  `wait_seconds: 0`: the message is handed over and the call returns at once, and the
  worker's answer is delivered back into the Router's own conversation when that turn ends
  (`answerLater`). A positive `wait_seconds` still asks for the answer inline.

### Upgrade notes

1. **Worker conversations move into your Workspace.** After the upgrade, open tickets
   recreate their worker in the Workspace the client shows, not in a Workspace per ticket
   directory. Conversations created by 1.1.0 stay where they are; new turns use the new
   place. Nothing is deleted.
2. **Workers can no longer spawn subagents.** A worker that used `subagent` will find the
   tool gone; work that needs delegation must be split into tickets, or done by a person's
   own session. Prompt text that mentions subagents in a worker has been removed.
3. **`orchestrator_worker_message` changed meaning for its default.** Omitting
   `wait_seconds` no longer blocks up to 120 s; it returns as soon as the message is
   handed over, and the answer arrives later as a message in the Router's chat. Pass a
   positive value to keep the old inline behaviour for a specific call.

### Tests

`bundle-patch.spec.ts` now requires the worker preset to have no delegation tools;
`runtime-concurrency.spec.ts` gained a workspace/name/message-contract group; the
background and concurrency cases that encoded "a ticket waits for its worker's subagents"
were re-specified to "a leftover child does not hold a ticket open", keeping the
shell-job coverage. Nothing was skipped or deleted.

## [1.1.0] - 2026-11-19

Merges the router panel work that was still uncommitted in the development tree, and
makes the router preset a pure dispatcher. `engines.dsh` and the bundle entry points
are unchanged; the changes below are additive or affect only the panel and the router
preset.

### Added

- **The Router page, now the panel's home.** It shows the conversation with the main
  Session (opened in DSH's own chat view), the worker Sessions a Ticket can borrow with
  their status (running, borrowed, idle, unavailable), and read-only plugin discovery
  through an index URL and a text search.
- API routes behind it: `GET dsh-sessions`, `GET router-chat`, `GET router-events`,
  `GET router-event-sample`, `POST router-chat`, `GET plugin-indexes`, `GET plugin-search`
  and `POST tickets/:id/worker-session`, which binds a borrowable Session to a Ticket that
  has not started.
- The sidebar entry and the Router tab read `Router` instead of `Superagent` (the bundle,
  the presets and the API paths keep their `dsh-superagent` names).

### Changed

- **The router preset no longer runs commands.** It lost the shell group, the sandbox and
  the job tools; it keeps a read-only filesystem, skills, instructions, time context and
  compaction, and dispatches through `orchestrator_*`. A shell in the router was what let
  it work instead of routing. The worker keeps the 5-second backgrounding rule.
- The panel opens on Router. A route remembered by 1.0.0 is deliberately not reused
  (the storage key is now `dsh-superagent/route.v2`), so the first open after upgrading
  lands on Router instead of a stale page.
- A Session the client catalog does not list is now opened directly rather than reported
  as missing: the router owns its own Session, which the catalog does not always carry.

### Fixed

- `LICENSE` now records the released versions (`Released as dsh-superagent 1.0.0` and
  `1.1.0`) under the unchanged upstream copyright line.

### Tests

The suite is green again; nothing was skipped or deleted. Where the product contract
changed, the assertion was re-specified to the new contract and, where coverage would
otherwise be lost, extended:

- `bundle-patch.spec.ts` — the router preset assertions now require the absence of
  `tool-bash`, `tool-pwsh`, `bash-sandbox`, `pwsh-sandbox` and `tool-jobs` in the router
  (and their presence in the worker), matching the new preset.
- `client.spec.tsx` — the sidebar label is `Router`; the "Session not listed" case became
  "opens a Session the catalog does not list directly", plus a new case for a catalog that
  is not ready (which still reports in the interface language).
- `navigation.spec.ts` — uses the exported `ROUTE_KEY` instead of a hardcoded key and
  expects the new home page for an unknown saved route.
- `panel-execution.spec.tsx`, `panel-panel.spec.tsx`, `panel-eval.spec.tsx`,
  `panel-source.spec.tsx` — navigate to the page each test is about, since the panel now
  opens on Router; the tab list includes Router.
- `styles.spec.ts` — the new Router rules follow the one-rule-per-line convention of the
  panel stylesheet.

## [1.0.0] - 2026-11-19

First public release of this repository. It repackages the MIT-licensed research
prototype from [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)
(upstream commit `8c32a9d`) as a standalone plugin repository.

### Added

- Standalone packaging: `private` removed, `repository`/`bugs`/`homepage`/`keywords`/
  `publishConfig` added, `files` extended with `docs`, `SETUP.md`, `examples` and
  `CHANGELOG.md`, and a `prepublishOnly` build hook so `npm publish` never ships a
  stale `lib/`.
- `README.md` restructured: install steps, minimal example, configuration reference,
  permissions and security notes, compatibility table and known limitations.
- `CONTRIBUTING.md`, this changelog, `.gitattributes` (LF for every text file, so the
  python3 `scripts/dsh-superagent` keeps a working shebang — the file also keeps its
  executable bit) and a wider `.gitignore` (state directory, sqlite/WAL, local
  secrets and editor noise).
- GitHub Actions CI: typecheck, unit tests and `npm pack --dry-run` on Node 22.19 and
  24, with one retry as insurance for the suite's poll/`waitFor` tests. It uses the
  public npm registry only and needs no secrets.

### Fixed

- `tests/sources.spec.ts` ("feishu event consumer: … reports a malformed line without
  stopping") asserted that the *last* health entry was the JSON error, but the error
  arrives on stdout while `[event] ready` arrives on stderr, and the two streams are
  not ordered against each other — on Linux the ready line is processed last, so the
  assertion failed on every run. The test now records every `ctx.report` and asserts
  the error was reported, which keeps its intent and drops the ordering assumption.
  Product behavior is unchanged.

### Notes

- The bundle entry points, agent presets (`dsh-superagent-router`,
  `dsh-superagent-worker`) and the `/orchestrator/api/` surface are unchanged, so an
  existing profile configured against the upstream prototype keeps working.
- Not published to npm; install from source with `pnpm install && pnpm build`. The
  name `dsh-superagent` is free on the registry, so a later release can claim it.
- `1.0.0` states "this is the released packaging", not "production ready": see the
  disclaimer and known limitations in `README.md`.
