# Port plan — `dsh-superworker`'s node view → `dsh-superagent`'s task rail

Read-only study. Targets: `.artifacts/superworker` (A) and `src/client` (B). Nothing under either was modified.

Line counts quoted are from the files at study time; they exist to size the work, not as documentation.

**Headline, stated up front because it changes the shape of the answer:** B *already contains* an inspired
port — `src/client/workboard.tsx` ("the task pane redrawn as a node board, after dsh-superworker's `nodes`
page"), a 348-line map+list with `Bucket = 'run'|'gate'|'fault'|'todo'|'done'`, `placeOf`, `Canvas` pan/zoom and
`.sa-board-*` CSS. The real question is therefore not "reuse or rewrite" but **"does the real thing beat the
imitation, and what does it cost"**. Answer in §5.

---

## 1. Component inventory — A's node-management view

The view is one pane, `BoardPane`, composed of a band, a map and a list. A's whole panel (`panel.tsx`, 782
lines) is *five* panes behind a tab row (`VIEW_IDS`: `overview`, `nodes`, `notes`, `issue`, `config`). Only
`nodes` is asked about here.

### 1.1 The tree, with exact named imports

| File | Renders | Props | Imports from siblings (exact names) |
|---|---|---|---|
| `src/client/board.tsx` (148) | Pane shell + band + both drawings, both stay mounted | `{ active, noNodes, project: ProjectReading \| null, mode: NodeMode, onMode(mode), go: NodeGo \| null, stranded: Record<string,string>, onRefresh(), openingNode: string \| null, onOpenNode(nodeId, cycle) }` | `belongsTo, nodesOf` ← `../model/index.ts`; `useT` ← `./locale.ts`; `type WordKey` ← `./locales/index.ts`; `NODE_MODES, type NodeMode` ← `./prefs.ts`; `PaneFrame` ← `./widgets.tsx`; `MapBody, type NodeGo` ← `./map.tsx`; `HELD_GROUPS, DetailBody` ← `./detail.tsx`; `BucketMark` ← `./marks.tsx`. Local: `MODE_WORDS` (`'board.mode.map'`, `'board.mode.detail'`) |
| `src/client/map.tsx` (643) | DAG canvas, wires, cards, camera, corner tools | `MapBody { active, hidden, project, go, stranded, onRefresh, scope: string \| null }`; exports `type NodeGo { targetOf(node): string\|null; open(target) }` and `edgeOf(node): string` | `belongsTo, bucketOf, ownersOf` ← model; `useT`, `type Translate` ← locale; `CAP, CARD_W, CARD_H, emphasisOf, fitView, focusView, lodOf, panView, place, rankedOf, rubberView, wirePath, zoomAt, type Size, type View` ← `./map-layout.ts`; `runningTitle, StrandedMark` ← `./marks.tsx`; `nodeHover, nodeName` ← `./nodes.ts`; `gateWord, timeOf` ← `./words.ts` |
| `src/client/map-layout.ts` (667) | Nothing — pure placement + camera arithmetic | `PlaceInput { nodes, edges, cap?, focus? }` → `Placement { drawn, columns, pos, width, height, up, down }` | `type GraphEdge, type NodeReading` ← model; `belongsTo, depthsOf, ownersOf, rankOf` ← model. **No DOM, no React, no clock.** Exports also `Point, Size, View, Emphasis, Bounds, Lod`, `clampView, panBounds, lodOf` |
| `src/client/detail.tsx` (231) | The list: five folding sections of rows | `DetailBody { project, hidden, cycle: CycleReading \| null, go, stranded, openingNode, onOpenNode }`; export `HELD_GROUPS` | `type CycleReading, DetailGroupKey, GateReading, NodeBucket, NodeReading, ProjectReading` ← model; `dispatchCycleOf, nodesOf, ownersOf` ← model; `useT`; `type WordKey`; `gateTitle, gateWord, NODE_WORDS, timeOf, unit` ← `./words.ts`; `nodeName, nodeHover` ← `./nodes.ts`; `FoldSection` ← `./widgets.tsx`; `DepsChip, StateMark` ← `./marks.tsx`; `type NodeGo` ← `./map.tsx` |
| `src/client/marks.tsx` (133) | The shared alphabet of marks | `BucketMark { bucket, title? }`, `StateMark { node, at, dead? }`, `StrandedMark { cycleId, nodeId }`, `DepsChip { node }`, `CheckGlyph/PauseGlyph/FaultGlyph { stroke, size? }`, `runningTitle(t, node)` | `type NodeBucket, NodeReading`; `bucketOf, readDeps`; `type Translate, useT`; `depsSentence, elapsedOf, gateTitle, strandedTitle` ← `./words.ts` |
| `src/client/nodes.ts` (27) | Name/hover text only | `shortId(id)`, `nameWithin(name,width)`, `nodeName(node)`, `nodeHover(node)` | `type NodeReading`. `ID_WIDTH = 8` |
| `src/client/widgets.tsx` (299) | Shared shell: pane, foldable section, splitter, pill, modal | `PaneFrame { id, active, noNodes, className?, fill?, ariaLabel?, children }`, `FoldSection { title, figs?, figsClass?, folded, onToggle, children }`, `Grip`, `Pill`, `ModalShell`, `CommitNumberInput` | `NOT_ENABLED_WORD` ← `./constants.ts`; `useT`; `PaneBoundary` ← `./pane-boundary.tsx` |
| `src/client/pane-boundary.tsx` (65) | Error boundary around a pane body | `{ pane, active, said }` | react only |
| `src/client/locale.ts` (303) | The `t()` port and provider | `Translate = (key: WordKey, params?) => string`; `useT()`, `LocaleProvider`, `localeOf`, `createLocalePort`, `LOCALE_NS='superworker'`, `FALLBACK_LOCALE='zh'` | `WORD_TABLES, zh, type WordKey` ← `./locales/index.ts`; `createStore, upstreamBinding` ← `./store.ts` |
| `src/client/locales/index.ts` (24) | Table registry | `WORD_TABLES`, `en`, `zh`, `type WordKey`, `type WordTable` | `./en.ts`, `./zh.ts` |
| `src/client/locales/zh.ts` (366) | Key-set source of truth, 196 keys | `zh`, `type WordKey = keyof typeof zh` | — |
| `src/client/locales/en.ts` (321) | English table, typed against `zh` | `en` | `./zh.ts` |
| `src/client/words.ts` (251) | Fact → sentence, the one vocabulary home | `unit, NODE_WORDS, gateWord, gateTitle, depsSentence, dayLabel, timeOf, elapsedOf, strandedTitle, failureWord, issueWord, groupWord, overviewEmptySaid, legacyNoticeWords` | `type Translate`; `type Failure, FailureCode`; `type WordKey`; `clock, dayParts, elapsedParts, everySourceIs` ← model |

Model layer (used by the above, all pure):

| File | Exports used by the node view |
|---|---|
| `src/model/contract.ts` (362) | `ProjectReading`, `NodeReading`, `NodeState`, `NodeBucket`, `NodeRank`, `GateReading`, `StepReading`, `DepsReading`, `CycleReading`, `HoldingReading`, `CycleState`, `ColumnReadings`, `GraphReading`, `GraphEdge`, `PoolReading`, `IssueReading`… |
| `src/model/records.ts` (187) | `SuperworkerNode`, `SuperworkerCycle`, `SuperworkerReading`, `PoolWeights`, `RecordSourceKey` (0 imports) |
| `src/model/reading.ts` (128) | `bucketOf`, `rankOf`, `ownersOf`, `belongsTo`, `dispatchCycleOf`, `nodesOf`, `lineStateOf`, `everySourceIs`; `DetailGroupKey = 'shelved'\|'run'\|'ready'\|'wait'\|'done'` |
| `src/model/graph.ts` (79) | `depthsOf(ids, up)`, `readGraph(nodes)`, `readDeps(node)` |
| `src/model/format.ts` (64) | `clock`, `dayParts`, `elapsedParts` (0 imports) |

`src/model/project.ts` (`readProject`, 429) is the assembler: it turns the four raw records into a
`ProjectReading`. **The node view never imports it** — `panel.tsx:340` calls it. That matters for §3.

### 1.2 Minimal closed sets

**(a) board band** (scope select + mode switch + held counts)
`board.tsx` + `HELD_GROUPS`/`GROUPS` from `detail.tsx` + `nodesOf` (model) + `BucketMark`/`marks.tsx` +
`PaneFrame`/`widgets.tsx` (or a plain `<section>` — see §6) + `useT`. Reads: `project.nodes`, `project.cycles[].id`,
`project.columns.*` (indirectly, via `nodesOf`), `belongsTo` per cycle. Keys: `board.scope.aria`, `board.mode.aria`,
`board.mode.map`, `board.mode.detail`, `common.global`, `state.running`, `state.ready`, `state.shelved`,
`state.todo`, `state.done`.

**(b) DAG map with pan/zoom + node cards**
`map.tsx` + `map-layout.ts` + `marks.tsx` (`runningTitle`, `StrandedMark`) + `nodes.ts` +
`words.ts` (`gateWord`, `timeOf`, `elapsedOf`) + `bucketOf`/`ownersOf`/`belongsTo` (model) + `useT`.
Data actually consumed: see §2.2.

**(c) detail list grouped by section**
`detail.tsx` + `widgets.tsx` (`FoldSection`) + `marks.tsx` (`StateMark`, `DepsChip`) + `nodes.ts` +
`words.ts` (`gateTitle`, `gateWord`, `NODE_WORDS`, `timeOf`, `unit`) + `nodesOf`/`ownersOf`/`dispatchCycleOf`.

**(d) shared marks/pills/state vocabulary**
`marks.tsx` + `words.ts{NODE_WORDS, GATE_WORDS}` + `model/reading.ts{bucketOf, rankOf}` +
CSS `.superworker-state` (in `tokens.css`, not `map.css`), `--superworker-state-*` tokens.

Union of (a)–(d) = **17 client files (≈3 590 TS lines) + 5 model files (≈820) + 5 CSS sheets (1 322)**.
`prefs.ts` contributes exactly one thing (`NODE_MODES: readonly NodeMode[]`, `type NodeMode = 'map'|'detail'`);
`constants.ts` contributes one key (`'panel.not-enabled'`); `values from store.ts/style-tags.ts/styles.ts` are the
mount-once plumbing, already solved in B's `src/client/styles.ts` (which imports `client.css?raw` into one
`<style data-plugin-css>` tag).

### 1.3 What is *not* in the closed set (and why)

`panel.tsx` (782, the five-pane frame + the port + prefs + the frame subscription), `overview.tsx` (87 KB),
`overview-geom.ts`, `overview-fold.ts`, `overview-main.ts`, `overview-mode.tsx`, `overview-empty.tsx`,
`overview-launch.tsx`, `brief.ts`, `pool.tsx`, `pool-gauge.ts`, `notes.tsx`, `config.tsx`, `config-rows.ts`,
`settings.tsx`, `data.ts` (693), `remote-mount.ts`, `index.ts`, `mount.ts`, `session-events.ts`,
`sessions-view.ts`, `session-bridge.ts`, `timed-marks.ts`, `workspaces.ts`, `prefs.ts`, `failure.ts`,
`outcome.ts`, `legacy.tsx`, `delete-confirm.tsx`, `styles/overview.css` (42 KB), `styles/notes.css`,
`styles/register.css`, `styles/settings.css`.

Dropping `overview.css` alone removes 42 KB of the panel's 46 KB of page CSS beyond the node view.

---

## 2. The exact data contract

### 2.1 `ProjectReading` (from `model/contract.ts`)

```
ProjectReading {
  at: Date
  nodes: readonly NodeReading[]
  nodeById: Readonly<Record<string, NodeReading>>
  columns: ColumnReadings            // { completed, running, shelved, todo, ready, blocked } : readonly NodeReading[]
  cycles: readonly CycleReading[]
  cycleById: Readonly<Record<string, CycleReading>>
  instructions: readonly InstructionReading[]   // in force at `at`
  graph: GraphReading
  pool: PoolReading
}

NodeReading {
  id: string
  title?: string
  state: 'todo' | 'shelved' | 'completed'
  running: boolean                  // some cycle holds it, not yet completed; holdings are the authority
  ready: boolean                    // itself todo && every dependency completed && !running   (all three)
  recordStatus?: string; mode?: string; session?: string
  dependencies: readonly string[]   // prerequisites, verbatim
  openDependencies: readonly string[]
  heldBy: readonly string[]; heldSince: Date | null
  createdAt: Date | null; completedAt: Date | null
  startedAt: Date | null; endedAt: Date | null
  seconds: number | null; elapsedSeconds: number | null
  parkedSince: Date | null
  steps: readonly StepReading[]
  cycleIds: readonly string[]
  gate: GateReading | null           // { kind: 'shelved'|'manual'|'checkpoint', since: Date|null }
  stampAt: Date | null              // the one moment the card prints
}

GraphReading { layers: readonly (readonly NodeReading[])[]; maxDepth: number; edges: readonly GraphEdge[] }
GraphEdge    { from: string; to: string; span: number }        // from = prerequisite, to = dependent

CycleReading { id; title?; state: 'running'|'waiting'|'idle'; holding: readonly {nodeId, since}[]; path; lastStep; parked: readonly string[] }
```

Invariants the components rely on (and that an adapter must not break):
- `columns` are mutually exclusive and together equal `nodes` (`project.ts:430 columnsOf`);
- `ready ⇒ state==='todo' && openDependencies.length===0 && !running` (`project.ts:319`);
- `graph.layers` is longest-path tiering over `dependencies` restricted to ids present (`graph.ts:46`);
- a dependency naming an id not on the books is silently skipped (no edge, no depth).

### 2.2 Fields the two drawings actually read

**Map** (`map.tsx`, `map-layout.ts`) — and nothing else:

| field | used by |
|---|---|
| `project.nodes` | filter by `belongsTo(node, scope)` |
| `project.graph.edges` | the wires (`edge.from/edge.to`); `span` is **not** read by `place` |
| `project.at` | every stamp on a card |
| `node.id` | key, `data-id`, focus |
| `node.title` | `nodeName` / `nodeHover` |
| `node.dependencies` | `place` → `depthsOf` (columns), `up`/`down` |
| `node.cycleIds`, `node.heldBy` | `ownersOf` (the `superworker-mtag` line), `belongsTo` (scope) |
| `node.running` | the ring slot in `Card`'s meta row |
| `node.gate` | `gateWord(gate)` when non-null |
| `node.elapsedSeconds` | `runningTitle` (`marks.running.elapsed`) |
| `node.stampAt` | `timeOf` |
| `node.ready`, `node.state` | `rankOf` → `rankedOf` (triage order, `CAP=1000`) |
| `state`/`gate`/`running` | `bucketOf` → `edgeOf` frame class |

**Detail list** (`detail.tsx`):

| field | used by |
|---|---|
| `project.columns.shelved/running/ready/blocked/completed` | `nodesOf(key, cycle, project)` — the five sections |
| `project.at` | `timeOf(moment, at)` |
| `node.id`, `node.title` | key, `nodeName`, `nodeHover` |
| `node.stampAt` | `superworker-rowtime` |
| `node.cycleIds`+`heldBy` | `ownersOf` (mtag, only over the whole workspace), `belongsTo` (scope) |
| `node.cycleIds` | `dispatchCycleOf` (which line a fresh session opens under) |
| `node.gate` | `gateWord`, unless the section's `silences` already says it |
| `node.state` | `is-quiet` on the gate chip |
| `node.ready` + `node.openDependencies` | `readDeps` → `DepsChip` (only in the `wait` section, `group.deps`) |
| `node.completedAt` | sort inside `nodesOf('done')`, newest first |

**Band**: `project.nodes.length` (the `noNodes` flag lives on the *pane*), `project.cycles[].id`, and
`nodesOf(group.key, line, project).length` for the three `HELD_GROUPS`.

Two facts worth carrying into the port:
1. `bucketOf` reads only `gate`, `running`, `state` — so a status→bucket map is the entire state vocabulary.
2. `rankOf` reads `ready`, which is the one field an adapter cannot honestly synthesise without knowing the
   edges (see §3.4).

---

## 3. The seam to the host, and what feeding `GET tasks` through it costs

### 3.1 How A's client obtains the reading

`src/client/data.ts` (693) is the only file that names a transport. It builds a `PanelPort` with 18 methods and
resolves one of three layers, best first (`RANK = {none:0, carrier:1, remote:2}`):

1. **remote** — the mounted namespace `remote.superworker` (`NAMESPACE = 'superworker'`), found by
   `serviceAt(ctx, 'remote.superworker')` or `ctx.get('remote')['superworker']`. Arguments are positional per
   `REMOTE_PARAM_ORDER` (exported, also consumed by `remote-mount.ts`); `REMOTE_STREAMS = new Set(['watch'])`.
2. **carrier** — `ctx.connection.rpc.call('/api', 'superworker/<method>', { args })`.
3. **none** — every read rejects `{ code: 'not-connected' }`.

Methods: `read`, `readSessions`, `watch` (stream), `addInstruction`, `archiveInstruction`, `reviveInstruction`,
`removeInstruction`, `readConfig`, `setConfig`, `readLineConfig`, `setLineConfig`, `unsetLineConfig`,
`readGlobalConfig`, `setGlobalConfig`, `openNodeSession`, `consultMigration`, `consultRoute`, `consultConduct`.

Host side (`src/host/gateway.ts`, 774): `REMOTE_METHODS` is exactly that list; `STREAM_METHODS = Set(['watch'])`;
`SuperworkerRecordsGateway` is bound with `bindTypertRemote(this, 'superworker')` in its constructor and installed by
`src/host/index.ts:89` as **`ctx.provide('superworker', new SuperworkerRecordsGateway(ctx))`**. The host half's
`inject = ['workspaceFiles', 'sessions', 'sandboxPolicy', 'tools']`.

`watch` pushes one `SuperworkerFrame { workspaceRoot, at, reading: SuperworkerReading|null, sessions:
SuperworkerSessionsReading|null, failure?: {code, detail?} }`. `panel.tsx:340` then runs
`readProject({ nodes, cycles, instructions, issues, poolWeights, at })` in the browser. **The browser computes the
reading; the host ships raw records.**

The node view needs exactly three things out of all that: a `ProjectReading`, a `stranded: Record<nodeId,
cycleId>`, and an `onOpenNode(nodeId, cycle)` that lands on `openNodeSession`. `onRefresh` is just a re-read.

### 3.2 What our host already publishes

`GET tasks` → `TasksView` (`src/app/tasks.ts:38`):

```
TasksView { available: boolean; detail: string; at: string /*ISO*/; projects: TaskProjectEntry[] }
TaskProjectEntry { id: string; key: string; name: string; tasks: TaskEntry[] }
TaskEntry { identifier: string; title: string; status: TaskStatus; priority: TaskPriority;
            updatedAt: string /*ISO*/; id?: string; source?: 'router'|'taskboard';
            sessionId?: string; ticketId?: string; workerId?: string }
TaskStatus = 'backlog'|'todo'|'in_progress'|'in_review'|'blocked'|'done'|'canceled'
TASKS_PER_PROJECT = 200
```

Transport: `fetch('/orchestrator/api/tasks', { credentials:'omit', headers:{'x-orchestrator-request':'1'} })`,
typed through `caller()`/`call('GET tasks')` in `src/client/api.ts`. Change notification: the live stream's `tasks`
topic (`src/app/stream.ts:23 STREAM_TOPICS`, published by `RouterTasks.onChange` → `this.stream.publish('tasks')`),
consumed as `useLive().revisions['tasks']`. **No polling is required** — that is already how `task-list.tsx` works.

### 3.3 The adapter

A new module (`board-data.ts`, ~120 lines) that maps `TasksView` → the reading shape. Mapping:

| Reading field | Source |
|---|---|
| `at` | `new Date(view.at)` |
| `nodes[].id` | `task.id ?? task.identifier` |
| `nodes[].title` | `task.title` |
| `nodes[].state` | `status==='done'\|'canceled'` → `'completed'`; else `'todo'` (`'shelved'` unreachable) |
| `nodes[].running` | `status==='in_progress' \|\| status==='in_review'` |
| `nodes[].recordStatus` | `task.status` verbatim (for the hover/tooltip) |
| `nodes[].ready` | `false` unless `openDependencies.length===0` **and** edges were actually read — see §3.4 |
| `nodes[].dependencies` / `openDependencies` | `blockedByIds` when the source carries it, else `[]` |
| `nodes[].cycleIds` / `heldBy` | `[project.key]` / `[]` — the adapter must inject the owning project, which `TaskEntry` does not carry |
| `nodes[].stampAt` | `new Date(task.updatedAt)` |
| `nodes[].createdAt/completedAt/startedAt/elapsedSeconds/steps/parkedSince` | `null` / `[]` |
| `nodes[].gate` | always `null` |
| `nodes[].session` | `task.sessionId` (used only for `cellGo.targetOf`) |
| `cycles[]` | one pseudo-cycle per `TaskProjectEntry`: `{ id: project.key, title: project.name, state:'idle', holding:[], path:[], lastStep:null, parked:[] }` |
| `columns` | recompute with the same rule as `project.ts:430` (`bucketOf`), keeping the invariant |
| `graph` | `readGraph(nodes)` — imported verbatim |
| `instructions` | `[]` |
| `pool` | empty: `{ line:null, weights:null, rows:[], groups:[], standing:[], weight:null, census:{total:0,standing:0,open:0,acknowledged:0,rejected:0,resolved:0} }` |
| `stranded` | `{}` |

`onOpenNode` becomes `ctx.uiWorkspace.openSession(task.sessionId)` guarded by the same "is it in the session
list" test the current `TaskListPanel`'s copy path and `cellGo` already do — or omitted entirely (§3.4 item 6).

### 3.4 What is lossy or impossible, ranked

1. **Dependency edges — the whole DAG.** `TaskEntry` has no edges. `GET tasks/rail` (`RailTaskView`) *declares*
   `blocksIds`/`blockedByIds` but `router-tasks.ts:174` hardcodes `blocksIds: [], blockedByIds: []`; only the
   Taskboard-RPC fallback (`loadBoardRailTasks`, `task.rail-data.ts:168`) ever produces real ones, and only when
   the Taskboard plugin is mounted. `router_task` has **no relation columns** (schema at `router-tasks.ts:65`).
   Consequence: `graph.edges = []`, `readGraph` puts every node in layer 0, the map draws **zero wires and one
   column**, and `place()` degenerates to a vertical stack. This is the single blocking gap.
2. **`ready`.** With edges unknown, `openDependencies` is unknown, not empty. Claiming `ready` for every
   `todo`/`backlog` row would print 「可开工」/“ready” over work whose prerequisites nobody checked — precisely
   what A's own `docs/design-principles.md` §1 forbids ("Never fabricate missing metrics"). Either the host
   publishes edges, or `ready` must be forced `false` and the `ready` section must not exist.
3. **Human gates.** `NodeReading.gate` (`shelved`/`manual`/`checkpoint`) has no counterpart. Our `blocked` status
   is *not* a gate — it is an attention/failure state, which A models as a *stranded* claim, not a gate. Mapping
   `blocked → gate` would print a pause mark meaning "a person must decide", and `gate: {kind:'manual', since:null}`
   would additionally say nothing about *when* it started.
4. **`state === 'shelved'`.** Unreachable. The `shelved` section, the `is-gate` frame's second source, and
   `parkedSince` all go dark. Our `blocked` would have to land in `gate` (dishonest) or `todo` (invisible).
5. **Failures.** A has no "fault" bucket (`NodeBucket = 'gate'|'run'|'shelved'|'todo'|'done'`). B's workboard adds
   `fault` (red `FaultGlyph`) for `blocked`. Porting A's `marks.tsx` verbatim **loses the red fault mark**, i.e.
   loses the one thing our readers most need ("where is the work stuck"). `FaultGlyph` exists in A but is used only
   by the *overview* (`overview.css`, `overview.tsx`), not by the map.
6. **Sessions.** `cycleIds`/`heldBy`/`dispatchCycleOf`/session notes all come from `.superworker/meta/sessions`
   and `.superworker/meta/launch`. We have `sessionId` on a task and a live session catalog. `dispatchCycleOf`
   returns the *last cycle that walked the node*; our analogue would be the project key — a claim the record does
   not make. `cell.stranded`'s sentence additionally instructs
   `` `cycle retry {cycle} {node} --drop` `` — a superworker CLI command that does not exist in this repo. Copying
   `words.ts` verbatim would print a remedy that cannot be run.
7. **Durations.** `startedAt`/`endedAt`/`seconds`/`elapsedSeconds` have no source. The running ring loses
   `marks.running.elapsed` and falls back to the bare 「进行中」.
8. **Priority.** `TaskPriority` has nowhere to go; `marks`/`detail` print no priority chip. (Arguably correct by
   A's principles — machine telemetry — but it is a visible feature loss versus `task-list.tsx`'s
   `taskPriority.<p>` title.)
9. **Identifier vs id.** A prints `title ?? shortId(id)` and truncates the id to 8 chars (`ID_WIDTH`). Our
   `identifier` (`T-3F2A91CC`, `KALIFOR-22`) is the human key and must not be cut. The adapter should put the
   identifier in the row's `title` attr and keep `title` as `node.title`; otherwise the id column disappears.
10. **Issue pool / instructions.** Both empty; `notes.tsx` and `pool.tsx` are out of scope anyway.
11. **Scope semantics.** A's scope is a *cycle*; `belongsTo` needs `cycleIds`/`heldBy`. Ours is a *project*. An
    adapter-owned `cycleIds: [project.key]` works, but then `ownersOf(node)` always yields one tag, which the
    detail row suppresses under scope and the card shows only over the whole workspace — fine, but the band's
    `<option disabled={!nodes.some(...)}>` "this line has done nothing here" reading becomes vacuous.

---

## 4. Dependency reality check

### 4.1 `dsh.client.inject`

| A (`.artifacts/superworker/package.json`) | B (`package.json`) |
|---|---|
| `["@deepseek-ai/dsh-client-connection", "@deepseek-ai/dsh-client-locale"]` | `["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-settings", "@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-layout", "@deepseek-ai/dsh-client-ui-sidebar", "@deepseek-ai/dsh-client-ui-workspace"]` |

### 4.2 Imports in A's *browser half*

Exhaustive (all `src/client/**/*.ts|tsx`, resolved): **`react` and `virtual:superworker-styles`. Nothing else.**
No `@deepseek-ai/*` specifier appears in the browser half — the two packages in `dsh.client.inject` are *service
names resolved at runtime through `ctx.get`/`ctx.inject`*, not import specifiers (`locale.ts` probes
`ctx.get('locale')` structurally; `data.ts` probes `ctx.connection.rpc` and `ctx.get('remote.*')`).

So at the import level **nothing in A's client breaks**:

| need | in B's package.json | in `node_modules` | verdict |
|---|---|---|---|
| `react` (18.3.1) | devDep `18.3.1` | ✅ | compatible; A's bundle marks it external, ours does too |
| `@deepseek-ai/dsh-client-locale` | peer + dev `0.2.1-alpha.2` | ✅ | compatible (A: `^0.2.2-rc.1` — probed structurally only) |
| `@deepseek-ai/dsh-client-connection` | ❌ absent | ❌ **absent** | breaks *only if* we copy `dsh.client.inject` or rely on `ctx.connection` |
| `@deepseek-ai/dsh-typert-protocol` | ❌ absent | ❌ absent | host-half only (`gateway.ts`, `bindTypertRemote`); relevant only if we adopt their host service |
| `superworker-core` | ❌ absent | ❌ absent | reached by `host/contract.ts` (`RECORD_DIR_NAME`) and `gateway.ts`; type-only through the client's `import type` chain |
| `rolldown` | ❌ absent | ❌ absent | A's `tools/build-client.mjs` cannot run here |
| `virtual:superworker-styles` | — | — | not resolvable outside A's own build script |

### 4.3 What concretely breaks, if copied as-is

| copy | breaks on | fix |
|---|---|---|
| `src/client/data.ts` | its `import type` chain: `../host/contract.ts` → `superworker-core` + `@deepseek-ai/dsh-session/types`; runtime probe of `ctx.connection` (no such service in our inject list → `source:'none'`) | **do not copy** — replace with a 60-line port over our existing `call('GET tasks')` + `useLive()` |
| `src/client/remote-mount.ts` | needs `remote.$mount` and `REMOTE_PARAM_ORDER`; meaningless without a typert host half | drop |
| `src/client/index.ts`, `mount.ts` | register `sidebar.panellist` + `main` keyed seats; `ctx.provide('superworkerPanel')`; `settings.section` from `settings.tsx` | drop; keep our `ctx.slots.inject` calls |
| `src/client/styles.ts` + `styles.ts`'s `virtual:superworker-styles` | tsdown has no `virtual:` resolver | add a 12-line rolldown-style plugin to `tsdown.config.ts`, **or** join the five sheets into one `.css` and use the existing `?raw` plugin (already in `tsdown.config.ts:5`) |
| `tools/build-client.mjs` | `import { rolldown } from 'rolldown'`; also `tools/lib/sheets.mjs`/`cssrules.mjs` | not needed — our tsdown already emits the identical shell (`window.__ModuleLoader__.load({ id, factory: (require) => {` … `return module.exports; } })`, `format:'cjs'`, `react` never-bundled). Keep `rolldown` out of the package. |
| model files `contract.ts` / `reading.ts` | import path `'../model/index.ts'`; `index.ts` is a barrel that pulls `overview.ts` (80 KB), `pool.ts`, `sessions.ts`, `brief.ts` | **rewrite the import lines** to a local barrel; keep `contract.ts`, `records.ts`, `reading.ts`, `graph.ts`, `format.ts` only |
| `words.ts` | imports `everySourceIs` (needs `SuperworkerReading`) and prints `failure.*`/`panel.legacy.*`/`overview.*` words | trim to the node-view functions; drop `failureWord`, `legacyNoticeWords`, `overviewEmptySaid`, `groupWord`, `issueWord`, `otherStatesWord`, `strandedTitle` |

`@deepseek-ai/dsh-client-locale` is the only peer either side actually touches, and **B already has it as both a
peer and a dev dep** — A's `locale.ts` would run unchanged against it.

---

## 5. Verdict: **ADAPTED PORT** — selective lift, one real rewrite, gated on a host change

Not DIRECT REUSE: the components are drop-in *only* against a `ProjectReading`; feeding them from `GET tasks`
requires fabricating `ready`, `gate`, `heldBy`, `cycleIds`, `graph.edges` — five fields whose absence A's own
design principles say to draw as nothing, and whose fabrication prints claims our record never made (「可开工」,
the pause mark, a `cycle retry` command, a session a node never had). Plus four mechanical mismatches:
`PaneFrame`'s `aria-labelledby="tab-nodes"` (no such tab in our slots), `NODE_MODES`/`prefs.ts`,
the single-namespace `WordKey` table, and `virtual:superworker-styles`.

Not REWRITE-INSPIRED-alone: `map-layout.ts` (667 lines of deterministic island-packed layered placement,
barycentre ordering, transposed row solving, rubber-band pan bounds, five camera functions) is data-shape
compatible with a `NodeReading`-shaped object, has no DOM and no clock, and is strictly better than `workboard.tsx`'s
`depthsOf`/`placeOf` (one column per depth, no island packing, no camera fit). Rewriting it would be the same code,
worse. The marks (`CheckGlyph`/`PauseGlyph` 12-unit paths), `nodes.ts`'s 8-char handle rule, and the
`tokens.css` mark ladder are likewise "already right".

### 5.1 Port order (executable, no re-reading of the repo)

Target directory in B: `src/client/board/`. Paths below are A → B.

**Step 0 — decide the surface (blocking, 0 files).** `board.tsx`'s band/map design assumes a full-width pane:
`CARD_W = 380`, and the map drops titles below `TITLE_AT = 0.62`. The `.dt-tasks` aside lives in a
`grid-template-columns: minmax(0,1fr) 280px` shell (`client.css`), leaving ~232 px of usable width → fit scale
≈0.5 < `TITLE_AT`, i.e. a map of unlabelled boxes. Two honest options: (i) the **list only** in the 280 px aside;
(ii) the **full board** in the right-pane tab where `TaskRail` already sits (`sidebar.right.pane.tab`, key
`dsh-superagent`). Recommended: (i) now, (ii) after step 1 of §5.3.

**Step 1 — lift the pure modules verbatim (5 files, 0 rewrites of logic).**

| from | to | edit |
|---|---|---|
| `src/client/map-layout.ts` | `src/client/board/layout.ts` | rewrite the two `'../model/index.ts'` import lines |
| `src/client/marks.tsx` | `src/client/board/marks.tsx` | rewrite imports; drop `failureWord` dependency (none) |
| `src/client/nodes.ts` | `src/client/board/names.ts` | rewrite one type import |
| `src/model/contract.ts` + `records.ts` + `reading.ts` + `graph.ts` + `format.ts` | `src/client/board/reading.ts` (single merged file) | drop `everySourceIs`; drop `readGraph`'s unused `layers` if desired |
| `src/client/styles/tokens.css` | `src/client/board/tokens.css` | see step 4 |

**Step 2 — lift the components with import rewrites (3 files, ~900 lines, ~40 lines of real edits).**

| from | to | edits |
|---|---|---|
| `src/client/detail.tsx` | `board/detail.tsx` | import paths; drop the `openSession` action (`node.open`) or rebind it; drop `gate` rendering if `gate` is always null (keep the code — it costs nothing and returns when gates arrive) |
| `src/client/map.tsx` | `board/map.tsx` | import paths only; add a `fault` bucket to `edgeOf`/`BUCKET` if `blocked` must stay visible (see §3.4 item 5) — **this is the one deliberate deviation** |
| `src/client/board.tsx` | `board/board.tsx` | import paths; replace `PaneFrame` with the existing `.dt-tasks` aside markup, or with a `<section className="superworker-page superworker-pane">` wrapper — **`superworker-page` is load-bearing**: `tokens.css` declares every `--superworker-*` on it (`tokens.css:91,106`) |

**Step 3 — write the two new files (the actual work).**
- `board/board-data.ts` (~140): `TasksView` → `ProjectReading`-shaped reading per §3.3, `readGraph` imported from
  step 1, plus `useTasksReading()` that subscribes to `useLive().revisions['tasks']` and refetches once per change
  (the `task-list.tsx:66 queue` pattern, reused).
- `board/keys.ts` (~90): the trimmed word table. **37 keys**, not 196: `state.{done,running,todo,shelved,ready,next}`
  (6), `gate.{manual,checkpoint}` (2), `board.{scope.aria,mode.aria,mode.map,mode.detail,row.go}` (5),
  `map.{region.aria,overview.aria,refresh.aria,card.aria,card.go}` (5), `detail.folded.cells.{one,other}` (2),
  `node.open`, `marks.running.elapsed`, `deps.owed.{head,tail}` (2), `date.{today,yesterday,before-yesterday,month-day}` (4),
  `span.{seconds,minutes,minutes-seconds,hours,hours-minutes}` (5), `common.global`, `view.nodes`,
  `panel.crashed`, `panel.not-enabled`. Reuse A's `zh.ts`/`en.ts` values verbatim for these. Keep A's typing shape
  (`type WordKey = keyof typeof zh`, `en: Record<WordKey,string>`) so the compile-time completeness check survives.

**Step 4 — CSS (1 build edit + 5 sheets).** Copy `tokens.css`, `main.css`, `map.css`, `board.css`, `detail.css`
(1 322 lines) in `tools/lib/sheets.mjs` order. Two options:
(a) add to `tsdown.config.ts` a second plugin resolving `virtual:superworker-styles` by concatenating that order in
place (≈12 lines, keeps single-source-of-truth and lets you keep A's leak check), or
(b) concatenate the five sheets once into `src/client/board/board.css` and import it `?raw` (the existing `raw`
plugin at `tsdown.config.ts:5–8` already does exactly this). **Recommend (b)**: one file, no new plugin, and the leak
check is a one-off (the five sheets are all `.superworker-page`-rooted — `tools/lib/sheets.mjs`).
Success criterion: `.superworker-page` must appear on an ancestor of the board, or every mark paints nothing.

**Step 5 — swap the surface.** Replace the body of `TaskListPanel` in `task-list.tsx` with `<BoardPane …/>` (list
mode). Keep `task-list.tsx`'s `sessionStorage` prefs (`'dsh-superagent/tasks.v1'`), `showDone`, the project filter
(now the band's scope select) and the offline line (`live.offline` → `tasksOffline`). `workboard.tsx` and
`task-rail.tsx` stay untouched — they are the right-pane tab, a different surface.

**Drop (29 TS + 4 CSS = 33 files):** `panel.tsx`, `overview*.{ts,tsx}` (7), `brief.ts`, `pool.tsx`, `pool-gauge.ts`, `notes.tsx`,
`config.tsx`, `config-rows.ts`, `settings.tsx`, `data.ts`, `remote-mount.ts`, `index.ts`, `mount.ts`,
`session-events.ts`, `sessions-view.ts`, `session-bridge.ts`, `timed-marks.ts`, `workspaces.ts`, `prefs.ts`,
`failure.ts`, `outcome.ts`, `legacy.tsx`, `delete-confirm.tsx`, `styles/overview.css`, `styles/notes.css`,
`styles/register.css`, `styles/settings.css`.

### 5.2 Effort

| bucket | files | lines |
|---|---|---|
| copied almost verbatim | 3 TS (`map-layout`, `marks`, `nodes`) + 5 model + 5 CSS | ~1 650 TS + 1 322 CSS |
| copied, imports rewritten | 3 TSX (`board`, `map`, `detail`) + 1 TS (`words.ts` trimmed) | ~1 270 |
| new | `board-data.ts`, `keys.ts`, 1 CSS join | ~250 |
| never copied | 29 TS + 4 CSS | — |
| edits to B | `task-list.tsx` (body swap), `tsdown.config.ts` (0–12 lines), `client.css` (remove the superseded `.dt-tasks-*` rules, keep `.dt-shell`) | ~60 |

**Total: ~13 files added under `src/client/board/`, 3 B-side files edited, ~700 lines genuinely new or rewritten.**
Estimate 3–4 engineer-days, of which **1 day is the adapter and 1–2 days are the visual re-check** (the map has
never been drawn at 232 px). Without the §5.3 host change, the map is a single column and the estimate drops to
1.5 days — but so does the value.

### 5.3 The change that decides whether the map is worth porting

Publish dependency edges. Minimum host delta (out of scope for this read-only study, listed so the estimate is
honest): `router_task` gains a relation table (or `blocked_by` columns) in `router-tasks.ts:65`; `TaskEntry` /
`TaskEntry.blockedByIds` in `tasks.ts:15`; `rail()` stops hardcoding `blocksIds: [], blockedByIds: []`
(`router-tasks.ts:174`). ~3 files, ~80 lines, one migration. Until then: `ready = false` everywhere, one column,
no wires, no `ready` section — honest, and visibly poorer than today's `workboard.tsx` only in that it loses the
`fault` mark.

---

## 6. Risks

1. **CSS token coupling — no `--sw-*`.** All 11 custom properties are `--superworker-*`
   (`--superworker-ink-1..4`, `-mark-floor`, `-mark-floor-dense`, `-pad`, `-state-{done,fail,gate,run}`), declared
   on `.superworker-page` (`tokens.css:91` and `:106`), aliasing DSH's own `--dsw-alias-*`. There is no `:root` or
   `body` rule anywhere in the five sheets, so nothing leaks. **But the `.superworker-page` class is mandatory**:
   declared on `:root` the ladder would resolve against `html` and come out empty (`tokens.css:86–90`). Also note
   `--superworker-state-*` alias `--dsw-alias-state-{success,warn,error}-primary` and `--dsw-alias-link`; our
   `client.css` already uses 45 `--dsw-*` names including all of those, so the two sheets are theme-compatible.
   `--superworker-state-fail` is declared but the map never uses it (only `overview.css`) — that is why the fault
   mark disappears (§3.4 item 5).
2. **Locale key sets.** A's `zh.ts` is the typed source of truth (196 keys, `en` must match or it fails to
   compile). Port **37** of them and keep the typing shape; do not copy the tables whole — `failure.*` (19),
   `overview.*` (25), `brief.*` (32), `config.*` (47) are for panes that are not ported, and `cell.stranded`
   prints a `cycle retry … --drop` command that does not exist in this repo. Our panel's registry is
   `ctx.locale.register('dshSuperagent', {zh, en})` with a 91 KB `locales.ts` (`DshSuperagentKey`) — a second
   namespace (`board`) is cleaner than merging 37 keys into a table that is already 91 KB, but then two
   `useT`-shaped hooks coexist. Pick one; do not register both under `dshSuperagent`.
3. **Mount/slot divergence.** A registers `sidebar.panellist` (order `PANEL_ORDER = 1`, `label` as a function,
   `locale: LOCALE_NS`) + one `main` keyed seat and expects to be a whole tabbed panel. B registers
   `main` / `settings.section` / `plugins.row.config` / `sidebar.footer.action` /
   `conversation.session.header.actions` / `sidebar.right.pane.tab`. `PaneFrame` emits
   `role="tabpanel" aria-labelledby="tab-${id}"` and a `hidden` toggle — inside our aside there is no `tab-nodes`
   element, so the ARIA reference dangles. Either keep `PaneFrame` and add a real `id="tab-nodes"` heading, or
   drop `PaneFrame` in `board.tsx` (recommended; it also drops `pane-boundary.tsx` from the closed set).
   `PaneFrame`'s `noNodes` sentence uses `'panel.not-enabled'` — an extra key, or replace with our own.
4. **Build.** Both plugins ship the same artifact shape: a CJS bundle wrapped in
   `window.__ModuleLoader__.load({ id, factory: (require) => { … return module.exports; } })`, `react` external,
   `lib/client.js`, `exports["./client"]`. A builds it with `rolldown` in `tools/build-client.mjs` (joining the
   sheets, then enforcing that every selector leads with a layer class — a wrong prefix escapes onto DSH's shell,
   so that check *stops the build*); B builds the client with `tsdown` and a 4-line `?raw` plugin. `rolldown` is
   **not installed here**, so `tools/build-client.mjs` cannot be adopted as-is; the layer check is the only thing
   worth reproducing, and only if option (a) in §5.1 step 4 is taken. Our CI is `pnpm build` (tsdown) — adding a
   virtual-module plugin means touching `tsdown.config.ts`, which also builds the host entry; keep the client
   config object's `plugins` array local to the second entry.
5. **Silent divergence — the real danger.** Three places where the port can *look* right and be wrong:
   - `bucketOf` returns `'todo'` for anything without gate/run/completed. Our `blocked`/`in_review` rows would
     silently become "not started" and vanish from the band's held counts (`HELD_GROUPS` counts only
     `shelved/run/ready`). Verify with a fixture containing one row of every `TaskStatus` that the band's three
     numbers sum to the rows the map draws.
   - `ready` is read by `rankOf` (triage order) **and** by `readDeps` (the 「可开工」/「等 N 项」 chip). Forcing
     `ready=false` and leaving `openDependencies=[]` makes `readDeps` return `null` → the `wait` section shows
     rows with **no dependency chip at all**, which reads as "no prerequisites". The chip must be gated on
     "edges were read", not on "the list is empty".
   - `columns` invariant. If the adapter computes `columns` by hand and forgets one node, the section vanishes
     from the list while the map still draws it — the exact failure `detail.tsx:1–13` says the shared `nodesOf`
     exists to prevent. Reuse `project.ts:430 columnsOf`'s rule verbatim.
6. **`project.ts` is not ported, so the reading is ours.** A's `readProject` is the only place `ready`, `gate`,
   `columns` and `parkedSince` are judged. Re-implementing it in `board-data.ts` means the port inherits a second
   opinion on node state that A's tests never pinned. Mitigation: copy the *rule* comments from
   `project.ts:319` (`ready`) and `project.ts:430` (`columnsOf`) into the adapter and add one unit test per
   invariant — B already runs `vitest`.
7. **Rail width.** 380 px cards into a 280 px rail (§5.1 step 0). If the board ships in the aside before the
   width does, the first screenshot will show unlabelled boxes (`lod = 'dot'` below `TITLE_AT`), and someone will
   "fix" it by shrinking `CARD_W` — which breaks `map-layout.ts`'s column arithmetic and `map.css`'s
   `--card-w`/`--card-h` custom properties (`map.tsx:501`). Change the surface, not the card.

---

*Not read (deliberately out of scope):* `src/model/overview.ts` (80 KB), `overview-fold.ts`, `overview-main.ts`,
`src/host/{executor,relay,pump,wake,instruction-*,skills/*}.ts` — none of them is on the node view's import graph
except through `data.ts`'s type imports, which the plan discards.

---

# 7. R6 契约 — 把上面的计划落成可验收的轮次

§1–§6 是只读研究；本节是执行合同。每轮独立可验收，按 R6.1 → R6.8 推进，一次只做一轮：**自测通过 → 本地 commit（不 push）→ 报下一项**。标 **BLOCKED** 的轮次需要别人持有的文件，未获让出前一行不动，届时只报「需要哪个文件的哪几行」。

落点目录：`src/client/board/`。契约默认 **Step 0 取 (i) 列表优先**（§5.1）；(ii) 全幅看板列为 R6.6-alt，见该轮。

## R6.0 · 契约冻结

目标：本文件成为可执行合同，不开工实现。
验收：本节存在且每轮都有「验收 / 验证 / 状态」；不改任何实现文件。
验证：`pnpm exec tsc --noEmit`；`pnpm exec vitest run tests/docs.spec.ts`
状态：**已完成（2026-12-02）**——契约随本文件提交。

## R6.1 · 纯模块搬运（5 文件，零逻辑改写）

目标：`map-layout.ts → board/layout.ts`、`marks.tsx → board/marks.tsx`、`nodes.ts → board/names.ts`、五个 model 文件合并为 `board/reading.ts`、`styles/tokens.css → board/tokens.css`。
验收：
1. `board/layout.ts` 导出 `place / fitView / panView / zoomAt / lodOf / clampView / panBounds` 与类型 `View / Size / Point / Emphasis / Lod`，与 A 同名同签名，差异只在 import 行；
2. `layout.ts` 不 import `react`、不读 `Date`/`performance`（纯函数，可逐字节复算）；
3. `board/reading.ts` 保留 `bucketOf / rankOf / ownersOf / belongsTo / dispatchCycleOf / nodesOf / depthsOf / readGraph / readDeps`，丢弃 `everySourceIs` 与 `../model/index.ts` 桶引用；
4. `tokens.css` 每个选择器以 `.superworker-page` 起头（`Select-String` 可断言，无 `:root`/`body`/裸元素选择器）；
5. `pnpm exec tsc --noEmit` 退出码 0；新文件无 `any` 泄漏。
验证：`pnpm exec tsc --noEmit`；`pnpm exec vitest run tests/board-layout.spec.ts`（新增，≥8 断言：分层/列数/平移边界/缩放下限）
状态：未开始。

## R6.2 · 词表与字型（`board/keys.ts`，37 键）

目标：只移植节点视图用到的 37 个词，保留 A 的编译期完整性检查。
验收：
1. `zh` 为类型源（`type WordKey = keyof typeof zh`），`en: Record<WordKey, string>`，缺键即编译失败；
2. 恰好 37 键，无 `failure.*` / `overview.*` / `brief.*` / `config.*` / `cell.stranded`（后者的 `cycle retry … --drop` 在本仓不存在，打印出来就是不可执行的补救）；
3. 不并入既有 `dshSuperagent` 命名空间（91 KB 表），另立 `board` 名空间并只挂一个 `useT` 形状的 hook。
验证：`pnpm exec tsc --noEmit`；`pnpm exec vitest run tests/board-keys.spec.ts`（键数与键集相等，zh/en 同集）
状态：未开始。

## R6.3 · 组件搬运（`detail.tsx` / `map.tsx` / `board.tsx`）

目标：三个组件落到 `src/client/board/`，import 重写。
验收：
1. **唯一有意偏离**：`map.tsx` 的 `edgeOf`/`BUCKET` 增加 `fault` 桶，让 `blocked` 保留红标——否则移植比现状更差（§3.4 第 5 条）；
2. `board.tsx` 用 `<section className="superworker-page …">` 包裹，不用 `PaneFrame`（会悬空 `aria-labelledby="tab-nodes"`）；
3. 零边时不渲染「可开工」；`blocked` 行不渲染成「暂停/等人拍板」的假门；
4. 每个 `TaskStatus` 至少一行夹具，五态标记与分组计数一致。
验证：`pnpm exec vitest run tests/board-render.spec.ts`（≥10 断言：五态标记、`.superworker-page` 祖先存在、零边无「可开工」、无 `sa-board-line`）；`pnpm exec tsc --noEmit`
状态：未开始。

## R6.4 · 适配器（`board/board-data.ts` + `useTasksReading`）

目标：`TasksView` → `ProjectReading` 形状，按 §3.3 映射，按 §3.4 保持诚实。
验收：
1. `ready` 只在**边真的读过**且 `openDependencies.length === 0` 时为真；边未知时恒为 `false`，且 `readDeps` 的 chip 以「边是否读过」为闸，不以「列表为空」为闸（§6.5 第二条）；
2. `columns` 用 `columnsOf` 的同一规则，且 `columns` 并集与 `nodes` 相等（属性测试，任何一行都不能只出现在图上、不出现在列表里）；
3. 订阅 `useLive().revisions['tasks']`，一次变更一次重取，不轮询；
4. `edgeSource` 三态透传（`rounds` / `taskboard` / `none`），`none` 时任何行都不得自称 ready。
验证：`pnpm exec vitest run tests/board-data.spec.ts`（≥10 断言，含每条 `TaskStatus` 一行与列并集不变量）；`pnpm exec tsc --noEmit`
状态：未开始。

## R6.5 · CSS 汇入与构建

目标：五张表按 `tools/lib/sheets.mjs` 的顺序合成 `src/client/board/board.css`，走既有 `?raw` 插件。
验收：
1. 不引入 `rolldown`、不新增 `virtual:` 解析器（`tsdown.config.ts` 的 client 配置不变）；
2. `pnpm build` 退出码 0；产物 `lib/client.js` 中可查到 `superworker-page`、`sa-board-`、以及 R6.2 的一个键；
3. 层检查（选择器必须以层类起头）以一次性脚本或测试固化，不靠人眼。
验证：`pnpm build`；`pnpm exec vitest run tests/board-css.spec.ts`（选择器前缀断言）
状态：未开始。

## R6.6 · 换面挂载 — **BLOCKED（需要别人持有的文件）**

目标：把 `task-list.tsx` 的列表主体换成 `<BoardPane …/>`（列表模式），保留 `sessionStorage` 偏好、`showDone`、项目筛选与 offline 行。
阻塞点（逐行说明）：
- `src/client/task-list.tsx`：组件体整体替换（`TaskListPanel` 的返回 JSX，约 20–30 行），该文件现由他人持有；
- `src/client/client.css`：移除被取代的 `.dt-tasks-*` 规则、保留 `.dt-shell`（约 15 行），该文件现由他人持有。
未让出前不做。**R6.6-alt**（可选、只碰我持有的文件）：在右栏 `sidebar.right.pane.tab` 与 `TaskRail` 并列加一个「看板」tab；需要确认 `src/client/index.tsx` 的 slot 注册是否可动（约 3 行）。
验证（让出后）：`pnpm exec vitest run tests/board-mount.spec.ts`；`pnpm exec tsc --noEmit`；真实例一次性 home（3099，不碰 3080）
状态：BLOCKED。

## R6.7 · 依赖边的宿主发布 — **BLOCKED（需要别人持有的文件）**

目标：让图有真边可用，`ready` 才有资格被判真；否则 §5.3 的结论是「一列、零线、`ready` 全 false」。
阻塞点：`src/app/router-tasks.ts`（`router_task` 关系列/表 + `rail()` 停止硬编码 `blocksIds: [], blockedByIds: []`）、`src/app/tasks.ts`（`TaskEntry.blockedByIds`）——`router-tasks.ts` 已明确由他人持有。
验收（让出后）：3 轮 run 的 route 级 e2e；`blocksIds/blockedByIds` 取真值；迁移在旧库上幂等；`ready` 恢复可判且与 `openDependencies` 一致。
验证：`pnpm exec vitest run tests/router-tasks.spec.ts tests/router-tasks-e2e.spec.ts`；`pnpm exec tsc --noEmit`
状态：BLOCKED。

## R6.8 · 视觉与回归收口

目标：真实例验收 + 全量回基线 + 文档同步。
验收：
1. 一次性 `DSH_HOME` + `--port 3099`（不重启 3080）截图：232px 下按 lod 落清单、宽面里地图出多列与门线；
2. 全量失败集 = 基线 5 个 host 侧 spec，无一条来自本轮；
3. `docs/007-architecture.md` 模块表、`docs/005-panel.md`、`CHANGELOG.md` 同步。
验证：`pnpm exec vitest run`；`pnpm exec tsc --noEmit`；`pnpm build`
状态：**进行中（2026-12-04）**——视觉与文档已完成，全量门待干净树复跑。

### R6.8 视觉验收记录（2026-12-04）

一次性实例：`DSH_HOME=C:\Users\zuziyi\AppData\Local\Temp\dsh-router-visual-20261204-…`，`--profile visual-qa --port 45219 --no-open`，种子 6 行（in_progress / in_review / blocked / todo / done / canceled）。视口 **1440×900**（`Emulation.setDeviceMetricsOverride`，deviceScaleFactor 1），浅色与深色各一张（`Emulation.setEmulatedMedia` 的 `prefers-color-scheme`）。

| 图 | 路径 | 视口 | DOM 计数（落图前断言） |
|---|---|---|---|
| after · 浅色 | `.artifacts/shots/r68/after-light.png` | 1440×900 | `.superworker-page`=1，`.superworker-row`=3，`.superworker-mnode`=4，分区 等待处理/进行中/未开始 |
| after · 深色 | `.artifacts/shots/r68/after-dark.png` | 1440×900 | 同上 |
| before · 浅色 | `.artifacts/shots/r68/before-light.png` | 1440×900 | `.dt-tasks`=1，`.dt-tasks-row`=4，`.superworker-page`=0（旧分组清单） |
| before · 深色 | `.artifacts/shots/r68/before-dark.png` | 1440×900 | 同上 |

before 由 `2d4b4d7` 的两个文件（`task-list.tsx` `4fe7db7…`、`client.css` `5168d6d…`）重建后拍摄；after 由 R6.6 版本（`777e527…` / `f764902…`）加本轮 ui-notes 修复构建。拍前脚本断言页面里确有 `.superworker-page` 与行/卡片，否则打印当前页证据并拒拍（脚本 `.artifacts/shoot-final.mjs` / `shoot-old.mjs`）。

双主题计算样式（ui-notes 013）：同一元素浅色/深色各取一次，`rowTitleColor` `rgb(15,17,21)`→`rgb(249,250,251)`，`runMarkColor`、`pillColor`、`rowOutline` 同样不同；`body[data-ds-dark-theme]` 由宿主设置（`probe-colors.mjs`）。

### R6.8 空态（008，已收口）

产品选定 **A：给「显示已完成」按钮**。实现（`313b8a7`）：

- 因「显示已完成」关掉而空 → 一句说明（`tasks.emptyDoneHint`）+ **一个实心主按钮** `tasks.emptyShowDone`（`--dsw-alias-button-primary-fill` + 反色文字，`dt-empty-primary`），点击即打开开关并立即重渲染；这是该屏唯一的主操作。
- `showDone` 已开仍空 → 说明按项目筛选导致，文案指向顶部的项目筛选（`tasks.emptyFiltered`），**不给按钮**；两种情况不共用一句话。
- 三个文案键进 `board/keys.ts`（中英各三），无写死中文。
- 测试：只有已完成任务的项目 → 出现按钮且点击后行出现；空项目 → 无按钮、文案不同（`panel-tasks` 8/8、`board-keys` 7/7）。
- 截图：`.artifacts/shots/r68/empty-with-button.png`、`empty-filter.png`（360×300 @2x，样式取自真实 `client.css` + board 两表，宿主 token 以同值代入）。



## R6 边界（不做）

- 不移植 `panel.tsx`、`overview*`、`data.ts`、`remote-mount.ts`、`prefs.ts`、`settings.tsx`（§5.1 的 drop 清单）；
- 不引入 `rolldown` / `virtual:superworker-styles` 解析器；
- 不把 37 键并进既有 `dshSuperagent` 表；
- 不为了塞进 232px 去改 `CARD_W`（改面，不改卡，§6.7）；
- 未获让出前不动 `src/client/client.css`、`src/client/task-list.tsx`、`src/app/router-tasks.ts`。