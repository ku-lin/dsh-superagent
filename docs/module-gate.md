# Module gate — judgement, refusal contract, and the schema-12 step (not yet run)

This is the host-side half of「模块没加载的工作区，里的任务不显示、也不开工」. The display half is already wired
(`src/client/module-state.ts` + the task view). This note fixes the execution half **before** it is wired, so the call
sites and their tests agree on one wording and one behaviour.

## 1. The judgement (`src/app/module-gate.ts`)

| Reading | Loaded? | State word |
|---|---|---|
| `isolation: 'scope'`, `state: 'running'` | yes | `running` |
| `scope`, `loading` / `degraded` / `failed` / `not-loaded` | no | that word |
| `isolation: 'process'`, `listening: true` | yes | `running` |
| `process`, `listening: false` | no | `not-loaded` |
| absent / unrecognised isolation / unknown state | **yes (fail-open)** | `unknown` |

One implementation, `judgeModule`; `gateModule` adds the refusal; `moduleRefusal` is the sentence.

## 2. What a refusal must do (contract; wiring pending)

| Door | Action | Reason |
|---|---|---|
| Worker row (`Sessions.createDirectWorker`) | no Session created, no message delivered; `RouterTasks.touchSession(sessionId, 'blocked')`, and the row keeps `blocked_reason` once schema 12 runs | 「模块 X 未加载（state）」 |
| Ticket (`DshExecutor.launch`) | launch abandoned through the Engine's own failure path (never a thrown turn); ticket reads blocked with the same reason | same sentence |
| Resume | **automatic**: once the module layer reports loaded again, the Engine's retry path resumes the ticket and the worker row returns to `todo`. No person clicks anything | — |
| Unknown | never reaches this contract — `judgeModule` lets it through (fail-open); the task view shows 「模块状态未知」 | — |

The shape is codified as `ModuleGateRefusalContract` (touchSession `blocked`, `blockedReason`, `resume` `automatic`).

## 3. Schema 12 — written, not run

`src/app/migration-blocked-reason.ts` holds `upBlockedReason` / `downBlockedReason` for
`router_task.blocked_reason` (+ partial index). They are **not called by the Runtime**: the database stays at schema 11
until the gate is wired. The up/down are idempotent and are proven by `tests/module-gate.spec.ts` on a real SQLite file
(column added, row survives, column and values removed on the way down).

## 4. Wired (2026-12-06)

The host has no channel to `dsh-module-layer` yet (it exposes HTTP routes only, and the host cannot self-address the web
server). The module-layer line is adding a DSH service (`ctx.provide`) with a name and signature. Once it lands:

1. ~~wire the service read into a `ModuleStateSource`~~ — done: `gateWorkspace` in `src/app/module-gate.ts`;
2. call `gateModule` at `src/executor/dsh.ts` `launch()` (after the workspace is known, before any Session work) and at
   `src/app/sessions.ts` `createDirectWorker()` (after `workspaceId` is known, before `sessionController.create`);
3. done: schema 12's `upBlockedReason` ran on the live store (backup taken); rollback rehearsed on a copy (28 rows before/after);
4. resume remains automatic: the Engine's retry path re-launches once the module reports loaded; a refused launch is not retried by backoff (`ModuleBlocked` is treated like a prepare failure).
## 5. Why `GET tasks` still has no server-side module fields (2026-12-07)

The task view computes `moduleId`/`moduleState` in the browser from `/module-layer/state` + `/workspaces` plus the
host's session list. The server side is synchronous: `TaskBoard.read()` runs inside the route and inside every pass,
while `stateOfWorkspace` is async and answers per workspace. Enriching the route would make every `GET tasks` await N
workspace lookups (one per distinct session) inside a polling route, and it would need the same fail-open rule duplicated
in a second place. The client read is one call for all rows, already cached by the module layer (1.2 s), and one judgement
(`module-state.ts`). Server-side fields stay unimplemented on purpose until the route is willing to be async end to end.