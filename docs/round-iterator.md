# The Router's round iterator

This document answers one question: how does the Router carry a piece of work across many rounds, accept each round on its own conditions, and refuse to call a round done just because its session ended?

It records what is implemented, who judges, what the judgement is made of, where the Router is pulled in when a round is not accepted, how it was verified, and what is deliberately **not** claimed.

## The five answers

### 1. How round conditions are expressed

A run is a goal plus an ordered list of rounds. Every round carries its own `acceptance` list of conditions, and every condition has a stable `id` and a human-readable `statement`:

```ts
interface RoundSpec {
  id: string
  title: string
  acceptance: { id: string; statement: string }[]   // at least one
}
```

`defineRounds` freezes this contract. A round cannot be added without at least one condition, condition ids are unique within the round, and round ids are unique within the run. The stored record adds `phase`, `attempts`, `maxAttempts`, the optional bound `session`, the last `verdict`, and the `unmet` ids that were outstanding when the round was stopped.

Phases are `pending → active → (passed | intervening)`; `intervening → active` on a resume (consuming attempt budget) or `→ blocked` when the budget is spent. `passed` is the only success and `blocked` is the only terminal failure. A later round's `start` is refused until every earlier round is `passed`.

The durable record is one key per run (`round-iterator:<runId>`), written inside `Store.atomic` with the same `{ generation, revision }` optimistic discipline `RouterRolePlan` uses for its fixed T0–T4 plan. A stale writer is rejected; malformed stored state throws on read instead of being replaced with something that looks like progress.

### 2. Who judges

A verdict is a **named** judge's verdict: `judge: 'verifier' | 'router'`.

- `verifier` is the read-only reviewer role card: it reviews the diff and supplied evidence and returns a pass/fail per condition. It does not run shell tests itself.
- `router` is used only when the Router itself observed the result.

The iterator does not infer a verdict, and it does not treat an absent verdict as agreement. Recording who judged is what makes "the round passed" auditable rather than assumed. (The existing `role-cards.ts` / `router-role-plan.ts` line owns the role definitions; this iterator consumes that vocabulary, it does not redefine it.)

### 3. What the judgement is made of

`recordVerdict` accepts a verdict only if it covers the round's declared conditions exactly:

- one result per declared condition, with a status of `pass` or `fail`;
- a `pass` is counted only when its `evidence` is a **non-empty** string — a pass with blank evidence is treated as unmet;
- a result naming an undeclared condition, a duplicate result, or a missing condition is refused;
- a verdict aimed at another generation or at an older revision is rejected as stale before anything changes.

If every condition has a non-empty `pass`, the round becomes `passed` and its successor may start. If anything is short, the round becomes `intervening`, `unmet` lists the outstanding condition ids, and the run does **not** advance.

### 4. What the Router does when a session ended but the conditions are unmet

This is the rule the module exists for: **ending is not passing.**

Two entry points produce the same outcome:

- **A failed verdict** (`orchestrator_round` with `action=judge` and any shortfall) → `intervening`.
- **A session-end without a passing verdict** (`observeSessionEnd` / `orchestrator_round` with `action=session_ended`, or the automatic watchdog path) → `intervening`.

`observeSessionEnd` never marks a round `passed`, even when every observable sign says the session "finished". A round that is already `passed` ignores the event, so a late completion cannot un-pass accepted work. An unstarted round is a caller error.

The Router intervention path is the same delivery path the loop guard and watchdog already use:

1. The runner builds the directive from `directiveFor`: it names the round and the unmet condition ids, says plainly that the round has NOT been accepted, forbids advancing, and says what to resolve on the next attempt.
2. The runner delivers it with `notifyRouter(requestId, text)`, idempotent per `(runId, round, attempt, reason)`. In production that is `Sessions.routerMessage(...)`, so a stopped Router holds the directive in its queue instead of being woken by it.
3. The Router reads the directive as an ordinary next turn and takes the corrective action it owns: re-dispatch the worker with a targeted instruction, or take the round itself, then judge again with evidence. The iterator never touches a worker, never cancels a turn and never advances by itself.
4. If the round's `attempts` have reached `maxAttempts`, the outcome is `blocked` with "no attempt remains" and a request to report what was tried — not another lap. This mirrors the loop guard's single bounded intervention and the watchdog's bounded recovery.

The automatic path is `sessionCompleted(store, host, sessionId)` in `src/app/round-iterator.ts`: it scans runs for an `active` round bound to that session and ends it. An empty result means nothing was bound to the session (an ordinary worker whose answer the Router already handles), **not** that the round passed.

### 5. How it was verified

- `tests/round-iterator.spec.ts` — 12 tests against the **real SQLite `Store`** (not a mock), covering:
  - session end without a verdict → `intervening`, not `passed`, and the next round refuses to start;
  - a pass needs a pass and non-empty evidence for every condition (partial, blank-evidence and undeclared-condition cases);
  - attempt budget → `blocked` instead of looping;
  - stale revision / stale generation rejected without changing state;
  - persistence across a real close/reopen, and run isolation;
  - malformed stored state rejected rather than repaired;
  - `sessionCompleted` finds the bound active round and delivers exactly one directive, and a passed round ignores a late session-end;
  - the single `orchestrator_round` tool end-to-end across all six actions: open → start → judge(fail) → finish(resume) → judge(pass) → next round → session_ended, plus a refusal for an unknown run.
- `pnpm exec vitest run tests/round-iterator.spec.ts` → 12 passed.
- `pnpm exec tsc --noEmit` → **no error in the round-iterator files** (one unrelated error was present in another line's in-flight `src/app/coordination.ts` at the time of this run; it is not touched here).
- Falsification: see the verification log below. A deliberate regression was introduced and the relevant test was confirmed to fail, then the regression was reverted.

### Verification log (2026-11-30)

| Command | Result |
| --- | --- |
| `pnpm exec vitest run tests/round-iterator.spec.ts` | 12 passed |
| `pnpm exec vitest run tests/round-iterator.spec.ts tests/role-cards.spec.ts tests/router-role-plan.spec.ts` | 25 passed (no neighbour regression) |
| `pnpm exec tsc --noEmit` | no error in the round-iterator files; one unrelated error existed in another line's in-flight `src/app/coordination.ts` |

Two falsifications, each reverted after the failure was observed:

1. **Blank evidence counts as a pass.** Removed the non-empty-evidence clause from `recordVerdict`'s unmet test. The `passing needs a pass and non-empty evidence` test failed (`RoundIteratorError: passed round 0 has an unmet condition` — the parser's independent invariant caught the bad recorded state as well). Reverted → 12 passed.
2. **Ending is treated as fine.** Made `observeSessionEnd` return `ignored` for an active round. The `a session ending is never a pass` test failed (`expected 'ignored' to be 'intervening'`). Reverted → 12 passed.

The second is the headline rule: removing it makes the test that protects it fail, which is the evidence that the test is not vacuous.

## Wiring (one deliberate step, not yet applied)

The self-contained pieces are `src/core/round-iterator.ts`, `src/app/round-iterator.ts` and `src/app/tools/rounds.ts`. The only host edits are additive and were **not** applied while `src/app/runtime.ts` was being edited by a parallel line; apply them once that file is free:

```ts
// src/app/runtime.ts
import { sessionCompleted } from './round-iterator.ts'
import { roundTools } from './tools/rounds.ts'

// in the Sessions `tools` lambda:
tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket)
  : [...mainTools(this.toolHost, agent), ...roundTools(store, agent)]

// in the watchdog `notify` callback, after the existing routerMessage:
if (name.startsWith('worker-answer:') || name.endsWith(':failed'))
  sessionCompleted(store, { notifyRouter: (id, text) => sessions.routerMessage(id, text, run.routerId) }, run.sessionId)
```

**Current status (2026-11-30):** only the automatic watchdog hook is landed in `runtime.ts` (the `sessionCompleted` call). The tool registration is **deliberately not landed yet**: registering the single `orchestrator_round` tool puts the orchestrator's prompt+tools at **64176 characters against the 63000 contract** (`tools` alone 21594 vs a 20418 allowance, over by 1176). Without it that budget test passes, so the existing tool surface leaves less than ~1.2k characters of headroom — a cross-line saturation, not something to fix by editing the test. Options, pending a decision: raise the budget contract by ≥1.2k, have the line that added the newest tool descriptions trim ~1.2k, or ship the iterator without a Router-facing tool (automatic + programmatic only). `roundTools` returns that one tool; re-adding it is the single spread line above plus its import.

Until then, the tool and the automatic path are exercised by the tests with a fake host; the tool is not reachable from a live Router. That is stated rather than implied.

## What is deliberately not claimed

- **No statistical quality or routing-accuracy claim.** The tests check correctness of the state machine and its evidence rules, not model quality.
- **No live 3080 effect.** Nothing was pushed, published or restarted; the change takes effect only when the host next loads this build naturally.
- **The judge's honesty is not verifiable here.** The iterator enforces that every condition has a named, evidenced verdict; it cannot prove the verifier actually ran the test it cites. That is an evidence-quality problem for the reviewer, not a state-machine one.
- **Binding is explicit.** The automatic session-end path only fires for a round whose `session` was bound (via `orchestrator_round_start`'s `session`, or an explicit `orchestrator_round_session_ended`). A round never bound is not guessed at.
