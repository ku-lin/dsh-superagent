# Role cards and bounded Router rounds

## One catalog, two different notions of rounds

`src/app/role-cards.ts` owns the role-card schema, `RoleCard` type, and `DEFAULT_ROLE_CARDS`. `ROLE_CARDS` in `router-role-plan.ts` is a compatibility alias to that exact array, not another catalog. The canonical roles are `router`, `scout-planner`, `implementer`, `verifier`, and four forensics roles split by evidence surface: `forensics-reverse` (binaries), `forensics-mobile` (devices), `forensics-server-static` (captures, databases, disk images) and `forensics-server-dynamic` (live hosts over SSH). Reconnaissance and planning intentionally share one card; there are no independent `scout`, `planner`, or `integrator` cards here.

## Skills belong to the card

A card declares its own `skills` — exact names or wildcards, with `*` standing for any run of characters anywhere in a name (`ctf-*`, `mcp__rea__*adb*`). Two consequences:

- The host's installed catalog is **not** a worker's surface. A card that declares nothing gets no `skill` tool at all; a card that declares three skills cannot load a fourth, even when that fourth is installed for the operator's own conversations.
- The loader is per Session. `Sessions.installCardSkills` registers the same tool name in the Session's own layer, which wins the resolution for that Session alone. DSH publishes its `<available_skills>` catalog only while the caller resolves the *host's* registration, so a card-scoped loader also withdraws that catalog for that Session — the model never sees the names it cannot use.

A card that declares skills must also allow the `skill` tool; `parseRoleCard` rejects the combination otherwise, because the declaration would be unreachable. The card version is re-read on every call, so a worker whose binding was replaced cannot keep reading skills under the old card.

The four forensics cards are separated by real capability, not by label. A binary analyst has no adb tool and no `ssh`; a phone analyst cannot open a desktop binary or a capture; a static analyst never logs into a live host; a live responder never rewrites the disk it reads (`write`/`edit` are in no forensics card). `filterAllowedTools` alone proves the split, and `tests/role-card-skills.spec.ts` pins it.

The small `RoundState`/`nextRound` helper exported by `role-cards.ts` models a worker's numeric round counter. The `RoundState` exported directly by `router-role-plan.ts` models the T0–T4 staged plan below. They are not interchangeable. The package's existing `RoundState` export remains the numeric helper type for compatibility.

## T0–T4 contracts

Each phase must start explicitly, and all earlier phases must be completed first. Completion requires one nonempty evidence entry for **each** declared acceptance criterion. This checks the presence of evidence, not the truth of a claim in that evidence.

| Phase | Participating cards | Required recorded acceptance | What is not established merely by completing it |
| --- | --- | --- | --- |
| T0 | Router | `cards_load`, `denylist_intact` | Host tool filtering is not proven by a stored status. Verify the actual exposed tools separately. |
| T1 | Router, scout-planner | `bounded_route`, `plan_evidence` | No statistical routing accuracy or production baseline is inferred. |
| T2 | Implementer, verifier | `changed_paths`, `commands_run`, `verdict` | Saving artifact names does not run tests or validate their contents. |
| T3 | Scout-planner, implementer, verifier | `claims_disjoint`, `merge_checked` | Parallel scheduling, path-claim locking, and conflict-free merging are caller/integration responsibilities. |
| T4 | Router, verifier | `budget_checked`, `quality_reviewed` | No cost saving, latency improvement, or quality non-regression follows without measured comparison data. |

Phase budgets derive from the shared cards: input tokens, tool calls, and output tokens are the sums of the participating cards' corresponding per-attempt limits. `maxAttempts` is their minimum `max_rounds`. These are **configured ceilings**, not measurements, and are enforced on the usage supplied by the caller. A retry does not replenish the phase's cumulative token/tool/output budget. This module does not measure LLM traffic or count host tool calls automatically.

## Durable state and optimistic mutation

`RouterRoleStore` requires only synchronous typed `get`, `set`, and `atomic`. It imports the KV key type only, not the Store or SQLite implementation. The actual application's `Store` implements these methods without an adapter. An arbitrary map providing `get`/`set` alone is insufficient: `atomic` must provide a synchronous transaction covering the read, revision check, and write.

Each router has one state record at `routerRolePlanKey(routerId)`. Router IDs are encoded to avoid key-component ambiguity. The record contains the schema version, current generation, monotonically increasing revision, retired generations, all five phase snapshots, and handoffs. No private copy of the role catalog is stored. Old unversioned `cards`/`rounds`/`handoff:*` records are not silently imported into this stronger contract.

```ts
const plan = new RouterRolePlan(store, routerSessionId)
let state = plan.initialize('generation-unique-to-this-run') // first revision: 1
plan.updateRound('T0', 'active', {
  generation: state.generation,
  revision: state.revision,
})
state = plan.snapshot()!
plan.updateRound('T0', 'completed', {
  generation: state.generation,
  revision: state.revision,
}, {
  inputTokens: 300, toolCalls: 1, outputTokens: 120,
}, [
  { criterion: 'cards_load', evidence: 'Reference to the actual card-validation result' },
  { criterion: 'denylist_intact', evidence: 'Reference to the actual exposed-tool check' },
])
```

The numbers above demonstrate arguments only; they are **not observed performance results**. In production, use real usage counters and evidence references. Usage arguments are additive deltas for that transition, not totals. Report the spent usage when completing or blocking an active phase. `updateRound` returns the changed phase; retrieve `snapshot()` for the new plan revision. `saveRounds` and `saveHandoff` return the entire resulting plan snapshot.

All ordinary mutations require `{ generation, revision }`. A stale generation or revision is rejected inside `Store.atomic`; callers must reread and decide what to do, not blindly resubmit stale work. `initialize(newGeneration, expectedCurrentRevision)` intentionally begins a new run, preserves revision monotonicity, and retires the previous generation. Current or previously retired generation IDs cannot be reused. Generation history and handoffs are bounded to 1,000 entries; exhaustion fails closed instead of deleting history or evading stale-generation rejection. The caller must provide unique generation IDs; this module does not create IDs.

The only phase transitions are:

- `pending → active`
- `active → completed` or `active → blocked`
- `blocked → active`, consuming another attempt
- `completed` is terminal within a generation

Usage must be finite nonnegative safe integers, never decrease, and never exceed the fixed phase budget. `saveRounds` permits exactly one valid phase transition and cannot change the phase order, roles, goal, acceptance criteria, or ceilings. Completion evidence cannot be attached to noncompleted phases. Invalid writes do not increment the revision. Uninitialized reads can show pristine phase templates, but mutations require initialization. Persisted malformed/version-mismatched state throws on read; it is not replaced with a default success-looking snapshot.

## Validated handoffs

A handoff carries `version: 1`, `taskId`, `generation`, canonical `from`/`to`, `round`, `status`, nonempty `inputs` and `acceptance`, `outputs`, and an ISO UTC `createdAt`. Its source role must participate in the phase, and new handoffs may only be saved while that phase is active. The allowed edge is the source card's `handoff.next_role` from the shared catalog. Thus, for example, Router → implementer is not accepted when the catalog specifies Router → scout-planner.

For `ready` and `complete`, `outputs` must name every artifact in the source card's `handoff.required_artifacts`. `blocked` may lack those output artifacts, but still needs inputs and acceptance context. Artifact names are references supplied by the caller, not proof that files exist or checks passed. A saved task ID cannot be overwritten within a generation, including changing `blocked` into `ready`; use a distinct task-attempt ID for a new handoff. Resetting to a new generation clears the active handoff set while retiring the old generation, so delayed old-generation writes are rejected. Previously saved handoffs remain readable after their phase completes.

## Real acceptance versus aspirational metrics

The focused automated checks use the **actual SQLite Store**, including close/reopen persistence, separately constructed clients/connections, stale revision/generation rejection, malformed stored data, phase order and terminal-state guards, attempt limits, all three usage dimensions, required completion evidence, and handoff shape/edge/artifact guards. These are executable local correctness checks, not benchmark claims.

Useful future evaluation metrics include routing accuracy on a labeled task set, loop rate, token/tool consumption per completed ticket, p50/p95 elapsed time, and quality regression rate against a fixed baseline. None is assigned a fabricated value or claimed improved here. Collect a task set, exact model/tool configuration, sample counts, real usage/cost observations, timing method, failures/skips, and comparison policy before making those claims.

Focused verification commands (no build or service restart required):

```sh
pnpm exec vitest run tests/router-role-plan.spec.ts tests/role-cards.spec.ts
pnpm typecheck
```

Session/tool integration is maintained separately. These checks alone do not establish end-to-end dispatch, enforcement of a host-visible tool allow-list, parallel execution, automatic usage metering, deployment readiness, or live performance on the user's running instance.

## The tool surface a card worker actually gets (measured)

A card-bound direct worker runs the `dsh-superagent-role` preset — filesystem, shell, jobs and `skill`, plus the
prompt/compaction plumbing, and deliberately no delegation, web or todo. Its surface is then the card's:

```
session: agentPreset=dsh-superagent-role   (request/header of card-e2e-10, role_card_id=forensics-mobile)
tools:   7 ['glob','grep','job_output','pwsh','read','read_image','skill']
catalog: ABSENT — no <available_skills> block was injected
reply:   ctf-forensics                     # the one skill the card declares
```

`catalog: ABSENT` is the card-scoped `skill` loader doing its job: DSH publishes the profile-wide catalog only while a
Session resolves the host's own `skill` registration, and the card's loader wins that resolution for its Session.

### The write/edit trade-off, stated plainly

`tool-fs` registers `read`, `write`, `edit` and `read_image` as one family, and `tool-jobs` registers
`job_output`, `job_list`, `job_kill` as one. `restrict` cannot mask an own-layer registration, so a card that does not
name the extra members would be refused by the isolation check and could not start at all.

The choice taken: mount those families and let the card name the extras in `pipeline_tools`. Consequence — the schema
of `write`/`edit`/`job_list`/`job_kill` is **visible** to the model (it costs context), while every **call** is still
refused by the card's execution guard (`cardAllows`). The alternative — not mounting `tool-fs` — also removes `read`
and `read_image`, which no forensics card can work without. The four forensics cards therefore name
`['write','edit','job_list','job_kill']`; the four generic cards stay empty and keep the strict fail-closed behaviour.

### One more prerequisite that is not about the card at all

A tool registered through `Sessions.registerTool` must reach the model as plain JSON: zod's `toJSONSchema` output fails
the tool service's lossless-JSON snapshot as-is, and an unprojectable `parameters` throws inside `schemas()` — which the
agent loop reads while preparing a step, so the turn ended `blocked` with no step and no `request/header`. The
registrar now round-trips the schema through JSON before registering; that is what let the measurement above happen.
### This trade-off is settled, not pending

The four cards' `pipeline_tools` are considered stable: `['write','edit','job_list','job_kill']` for every forensics
card, empty for the four generic ones. Nothing here waits on a further decision. If schema-level purity is ever wanted
(no `write`/`edit` in the model's tool list at all), the only route is a filesystem plugin that registers `read` and
`read_image` without `write`/`edit` — that is a plugin to write, not a flag to flip, and it is deliberately not done.

## Skill declarations are now gated (2026-12-04)

`card.skills` is a prompt-level declaration: it feeds the card's `skill` loader and the card JSON in the system prompt,
and the measured tool surface says nothing about those names. That gap is now a test, not a note:

- `tests/role-card-skills.spec.ts` → *every declared skill resolves against a real registry*. It reads the machine's
  actual skill roots (`$DSH_HOME/skills`, `~/.agents/skills`, `~/.deepseek-harness/skills`; SKILL.md bundles and flat
  markdown), then asserts **every pattern a card declares resolves to an installed skill** — a failure names the card
  and the pattern. That is the failing gate; it is not a warning.
- The same file reports declarations that are installed but **outside the card's own scope** (family table:
  `forensics-reverse` → `ctf-reverse*`/`ctf-malware*`/`reverse-*`, `forensics-mobile` → `ctf-forensics*`/`ctf-mobile*`,
  and so on). This one is a printed list, fatal only when `ROLE_CARD_SKILL_STRICT=1`, so whether a mismatch is a defect
  stays the operator's call — a scope judgement must not be smuggled in as a silent test change. Last run: no mismatches.
- A third case pins the gate itself: shrinking the catalog by one declared name, or adding a bogus declaration to a
  card, must produce a non-empty `missing` list. Both were run by hand and both failed as required.

And the loader now has a real-registry integration test: `tests/role-card-skills.spec.ts` builds a real
`@deepseek-ai/dsh-tools` runtime, gives the Agent scope a skills service backed by actual skill directories, creates a
`forensics-mobile` worker through `orchestrator_worker_create`, and asserts that `runtime.get('skill', agent)` is the
card's loader — it lists only declared names, loads `ctf-forensics`, refuses `ctf-crypto` (installed, not this card's
business), and its description names only the declaration. `tests/fixtures/host.ts` gained an optional skills service so
the fixture can carry that catalog.

## Follow-ups this round does not cover

1. **Per-card tightening of `pipeline_tools`.** The four cards share one minimal set because `tool-fs` and `tool-jobs`
   register their families whole. Narrowing per card (for example, a card that never needs `job_list`) is data-only work
   but has not been done, and would not change the visible schema without a plugin change.
2. **Skill content fit is judged by family, not read.** The gate proves a declared skill exists and belongs to the
   card's family; it does not read the skill body to judge whether its instructions suit the role.