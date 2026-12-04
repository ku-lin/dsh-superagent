# 010 Workspace coordination: several workers in one workspace

This document describes the coordination layer that lets more than one worker run in the same
Workspace without quietly writing over each other, and the GitHub-backed provisioning that creates
such a Workspace and its per-ticket worktrees.

Earlier documents describe one worker per ticket directory as the isolation boundary
([003 Execution](003-execution.md)). That boundary still exists, but it is not the whole story once
`execution.workspace` names a directory several workers join: two worktrees of one repository, or two
workers editing one checkout, touch the same logical files. A `git merge` conflict discovered days
later is the failure mode this layer exists to surface at write time.

## The problem, stated precisely

Four hazards, all of them real today:

1. **A parallel write.** Worker A and worker B both edit `src/panel/rows.tsx`. In separate
   directories neither call fails; the collision surfaces when one branch is merged, or never (if the
   other edit is force-pushed away).
2. **A deadlock.** A worker that holds `src/panel/` and asks for `src/core/` while another holds
   `src/core/` and asks for `src/panel/` would wait for ever if requests blocked. Today requests do
   not block at all, which trades the deadlock for a silent collision.
3. **An undivided workspace.** Nothing decides which part of a checkout belongs to which worker, so
   every worker is implicitly allowed to touch everything.
4. **A workspace nobody can create.** The plugin validates a GitHub account at setup and gives each
   ticket a directory, but it cannot take a repository and turn it into a Workspace whose tickets
   work on git worktrees — an operator has to clone by hand and write a `prepare` command.

## Model

| Term | Meaning |
| --- | --- |
| Workspace | A directory several workers share: the configured `execution.workspace`, or a ticket's own directory when none is configured. Keyed by its resolved path. |
| Region | The set of workspace-relative paths one live ticket may write. |
| Claim | The in-memory allocation of a region: ticket, session, absolute paths, and when it was taken. Tickets remain the durable authority; claims are re-derived after restart. |
| Logical path | A write's path measured in Workspace coordinates. A write inside a ticket's own worktree maps to the same relative path inside the Workspace, which is what makes two worktrees comparable. |

A ticket's initial region comes from `Mandate.claims`, the paths its assessment declared (see
`docs/role-card-rounds.md` and commit records for the declaration path). A ticket that declared
nothing starts without a region; it can still request paths at runtime. A live ticket worker or a
Router-created direct worker is blocked by other tickets' claims. Personal conversations and unknown
sessions are deliberately outside this guard, as are shell writes; this is coordination, not isolation.

## Allocation: automatic division, no hold-and-wait

When a ticket is admitted for launch, the coordinator:

1. resolves its declared paths inside the Workspace (a declaration outside the Workspace is withheld,
   not fatal — the ticket keeps the rest and is told which path it lost and why);
2. subtracts every path an overlapping live holder covers (`division` in `src/core/regions.ts`);
3. grants the remainder, records the withheld paths on the ticket, and returns one of:
   - `granted` — it holds at least one path and starts;
   - `unprotected` — it declared nothing and starts as before;
   - `parked` — it declared paths and *none* survived; the launch waits behind the holders instead of
     starting with nothing. This includes declarations whose paths are all invalid.

Admission and runtime expansion re-read the current ticket from the Store. An ended or removed ticket
cannot reacquire claims through an old object: admission returns `parked` with no holdings or demand,
and expansion returns `refused`. The Executor already checks liveness before launching; the allocator
also keeps the same rule at its own boundary.

Parked launches reuse the Executor's existing parking queue (`DshExecutor.park` / `drainWorkspaces`):
every five seconds a parked launch is retried, admission is recomputed, and it starts as soon as a
holder releases. Because a parked ticket holds nothing while it waits, **the wait itself cannot
participate in a deadlock**.

Two properties follow, and they are what the tests pin down:

- a region is held only by a live stored ticket, through admission or runtime expansion; allocation
  is all-or-nothing per requested path;
- the paths one worker may write are disjoint from every other live worker's, by construction.

## The incident this was written from

This feature's first real case was not synthetic. Two agent lines were working the same repository at
the same time:

- one held uncommitted changes in `src/app/runtime.ts` (a live diff that kept moving as it worked);
- the other had delivered its own modules and tests but needed *that same file* to wire them in, and
  deliberately did not take it, because taking it would have raced the first line's saves.

So each waited for the other to "hand the file over", and neither could proceed. Nobody was writing
badly; the failure was the absence of a mechanism that says who holds a file, who must wait, and how
the wait ends. It is textbook hold-and-wait on one resource — and it is exactly what this layer makes
impossible to repeat silently:

- the first line to start declares `src/app/runtime.ts` and is admitted;
- the second is `parked` if that is all it needed, or gets the disjoint part of its declaration, and
  is told the path is held and by whom;
- if the second asks for it at runtime, wait-die refuses the younger requester at once instead of
  letting it wait for a release that will never come; it reports `blocked` to the Router;
- when the holder's ticket ends, the holder is pruned on the next look and the parked one starts.

The limits are the same ones stated above and worth repeating for this case: a person (or an agent)
editing the file outside `write`/`edit` — an editor, a shell redirect — is not stopped. What the layer
removes is the *polite deadlock*, the one where everyone behaves reasonably and the work still stops.

## Runtime expansion and deadlock handling

A running worker can ask for more (`orchestrator_region`, `op: request`). That is hold-and-wait, so
the coordinator uses **wait-die** over a strict total order:

- order = explicit before inferred, then valid timestamps before malformed timestamps, then earlier
  `createdAt` for valid timestamps, then ticket id; malformed timestamps fall back to id within their
  own group, so mixing valid and invalid records cannot break transitivity;
- a requester older than *every* holder of a requested path is queued (`queued`), and is granted
  automatically when those holders release (`promote` after every release);
- a requester younger than any holder is refused at once (`refused`), with the holders named, so the
  worker reports `blocked` instead of waiting.

Edges therefore only ever point from an older ticket to a younger one, which cannot form a cycle.
A cycle detector (`cycleIn`) still runs over the wait-for graph after every request and release, as a
last line of defence against a bug in the ordering: if a cycle appears, its youngest member's demand is
refused and the Router is told. The graph is rebuilt from live state, so there is no cached lock to go
stale.

Each new admission or runtime grant reconciles existing queued demands against the actual holders.
Reads also reconcile current ticket priorities. A new holder or changed priority can make an existing
wait illegal; that demand becomes `refused`, rather than leaving a stale or hidden wait edge. Promotion
uses ticket priority even for requesters that hold no initial region, deduplicates blocked paths, and
removes paths already granted from the remaining demand.

Runtime requests are additive while a demand is queued: a second request keeps the first request's
unfulfilled paths and original `since`. A replay does not report already held paths as new grants.
Invalid-only requests are refused without cancelling a prior demand. A refused demand is diagnostic
state, is not returned under `RegionView.queued`, and is not automatically granted on release. Status
and assignment notes recompute current conflicts, including runtime demand, rather than naming a
former holder. Invalid declarations remain visible after an unrelated path is promoted.

Stale holders are pruned, never timed out: before every admission, request, check and snapshot, a
holder whose ticket is gone or ended is released. Assignment notes and per-ticket status do the same.
A swept ticket and a person's stop therefore free the path on the next look. Host restart discards the
in-memory claims and re-admits resumed assignments. A missing worker session while its ticket remains
live is a different state: it requires an explicit host lifecycle decision; time alone never steals its
claim. The test clock advances fifteen hours and still observes the live claim, then deletes its
holder ticket and observes promotion.

## Notifications and reentrant callbacks

The coordinator keeps one current notice per ticket and workspace. Identical conflict fingerprints
(kind, full path/holder set, title and reason) do not re-enqueue the same notice on every retry; the
fingerprint includes holders beyond the four names shown in the text. A changed conflict or a later
conflict episode gets a fresh delivery key. Retries of a failed host callback reuse the same key.
Entering an unprotected or fully granted state clears obsolete conflict notices.

Host callbacks run after allocation changes finish, from a finite copy of pending notices. A callback
can read status or release/requeue a ticket without replaying an old captured demand. A callback
failure does not stop the remaining promotions or remove write denials. Undelivered notices retry on
the next coordinator operation; they are in-memory until the host callback accepts them into the
existing durable effect queue. Reentrant callbacks that produce more notices leave them for the next
operation instead of extending the current delivery loop indefinitely. Shutdown can discard notices
that the host never accepted; this is not a second durable outbox.

The write guard performs its final collision lookup after notification callbacks finish and does not
flush again after that verdict. A callback that acquires another claim therefore cannot turn an
already-computed allow into a silent conflicting write.

## Enforcement

`WorkspaceCoordinator.install` subscribes to the host's `tools/pre-execute` waterfall. For a call from
a live ticket's own Session (`worker-<ticketId>`), for the `write` and `edit` tools, it resolves
`file_path` against the Session's `cwd`, maps it to a logical path, and denies the call when another
live ticket's claim covers it. A worktree nested under the Workspace is mapped through its own root
first, so `.worktrees/<ticket>/src/a.ts` and `src/a.ts` name the same logical file. The denial text
names the holding ticket and its title and tells the worker to report `blocked` rather than route
around it — the same words `src/core/claims.ts` already uses. A Router-created direct worker without
a ticket is recognized by its stored direct-worker record and blocked by existing ticket claims; it
has no independent region or expansion tool.

Limits, stated so nobody reads more into it than it does:

- **A shell is not inspected.** `pwsh`/`bash` writing a file is not caught. Claims narrow the common
  collision; they are not a sandbox. (Same boundary the upstream `claims.ts` documents.)
- **A write outside both the Workspace and the ticket's own directory is unprotected.** There is
  nothing to measure it against.
- **`write`/`edit` only.** `read` and search are never touched.

## GitHub-backed Workspaces and worktrees

`workspace-provision.ts` turns the configured GitHub account into a Workspace and its tickets into
worktrees. It is **opt-in**, because a directory several workers join may equally be a plain folder a
person made by hand, and detecting which was meant from the outside is not possible:

- `workspaceRepository` (plugin configuration, `owner/name`, default empty) says which repository the
  Workspace is cloned from. Empty disables the clone entirely and keeps today's behaviour.
- `ensureWorkspace` — with that setting and an `execution.workspace` directory that does not exist,
  clone the repository into it with the configured `gh` (the account setup already verified, with push
  access) and register the directory as a DSH Workspace. An existing non-repository directory is
  refused with the reason instead of being used. The clone happens once per process, before the first
  ticket needs a directory inside it.
- `ensureWorktree` — the first launch of a ticket whose `execution.prepare` is empty creates
  `git worktree add <ticketDirectory> -b dsh/<ticketName> <base>` instead of an empty directory, when
  the Workspace is a git working tree. This works even without `workspaceRepository`: a Workspace a
  person cloned themselves still gets worktrees. The operator's `prepare` command always wins.

A ticket's worktree and the Workspace therefore share one logical path space, which is what the
enforcement above measures.

## Where it is wired, and what is still open

Commit status: the three modules, their tests and this design landed first (`99327b1`), because the
Executor wiring needed `execution.workspace` from the workspace-settings line, and committing it early
would either have dragged that line's unfinished files in or produced a build that did not compile.
Both prerequisites arrived with the consolidation commit `3641717`, which carries the Executor wiring
(admission, guard install, `orchestrator_region`, worktree creation) and the `workspaceRepository`
configuration, so the feature has its caller from that commit on.

The Executor owns the coordinator (`DshExecutor.coordination`) and constructs it from its own host
dependencies. That is deliberate: the Executor is the one place that knows both the ticket about to
start and the Session that will write, and `src/app/runtime.ts` was being edited by a parallel line
while this was built (the same reason the round iterator's wiring is deferred — see
`docs/round-iterator.md`). Consequences, stated plainly:

| Behaviour | Wired today | Where |
| --- | --- | --- |
| Write guard on `write`/`edit` | yes | `DshExecutor.install` → `WorkspaceCoordinator.install`, a global `tools/pre-execute` listener filtered to `worker-<ticketId>` Sessions |
| Parked launch when every declared path is held | yes | `DshExecutor.launchQueued`, reusing the existing `WorkspaceParking` queue |
| Region stated to the worker | yes | the first assignment message's `region` field, plus the `orchestrator_region` tool registered on the worker's own scope |
| Runtime expansion / wait-die | yes, on the worker | `orchestrator_region` `op: request` |
| Release when a ticket ends | yes, by pruning | every admission, request, check and status drops a holder whose ticket is gone or ended |
| Clone a Workspace from GitHub | yes, when `workspaceRepository` is set | `DshExecutor.ensureWorkspace` before the first launch |
| Worktree per ticket | yes, when `prepare` is empty | `DshExecutor.prepareDirectory` |
| A panel field for `workspaceRepository` | **no** | it is plugin configuration (`cordis.patch.yml`), not a settings-panel field |
| A Router tool that creates a Workspace | yes | `orchestrator_workspace` in `src/app/tools/main.ts`: `list`, or `create` with an owner/name repository, an absolute directory and `confirm: true`. It is a `mainTools` tool, so it is registered on the Router's own scope and needs neither a `runtime.ts` edit nor an allow-list entry |

## Follow-up checklist (2026-12-03)

Each implementation item was tested and committed locally; no push or 3080 restart was used. The
existing holder-title change `3f62a52` was retained.

| Priority / item | Result | Acceptance evidence |
| --- | --- | --- |
| P1: ended/missing ticket expansion and admission | Done: `917a7bc`, `470002a` | Old objects cannot recreate holders or demands; current Store claims and strength are used. |
| P1: orphan claims and status | Done: `78e94e8`, `cafd67d` | Snapshot, status and assignment notes prune ended/deleted owners; promotion skips ended requesters; invalid paths remain visible. |
| P1: real wait graph after grants / changed priority | Done: `9a8ece3` | Changed priority, a new child claim under a queued parent, and a new admission cannot create hidden or recorded cycles; random operations compare actual conflicts with recorded edges. |
| P1: reentrant write-guard callbacks | Done: `a2be7a6` | Both promotion and failed-delivery retry callbacks can acquire claims before the final guard verdict; conflicting writes are denied. |
| P2: refused vs queued and multi-holder priority | Done: `181e73a`, `02865a1` | Mixed older/younger holders refuse; only actual queues appear under `queued`; a requester without holdings is still ordered by ticket priority; partial promotions shrink the remaining paths. |
| P2: additive requests and replay | Done: `518c5ff` | A second request keeps earlier pending paths and wait age; replay grants no duplicate path. |
| P2: notice storms, failure and transition identity | Done: `1289936`, `f8aa69a` | Twenty unchanged retries produce one notice; failed delivery retries its key; callbacks do not interrupt other promotions; a changed fifth holder and a later conflict produce new notices. |
| P2: all-invalid admission / malformed priority | Done: `bcfbe94` | All-invalid claims park; valid and malformed timestamps have a transitive order. |
| P1: nested worktree guard coverage | Done: `ed6d2c3`; ancestor-directory regression covered in its follow-up | Nested worktree writes map to the same repository path; a ticket directory containing the Workspace preserves Workspace-first coordinates. Both directions deny another ticket's claimed file. |
| P3: timeout policy | Verified without a TTL | A fifteen-hour clock advance keeps a live holder; ending/deleting its ticket allows promotion. |
| P1: session/assignment orphan handoff | Done: `7866a5b`, corrected in `fa89b8d` | A retired holder keeps its region until the stop of its writes settles: a cancelled turn must reach idle, jobs must end, and a failed stop counts as unknown rather than settled; an idle-but-live worker keeps its claim until disposal; a late disposal of a replaced Agent does not release its replacement; a host-failed assignment stops and releases without ending its ticket. A worker that ended its own turn with a ready or dropped report, and a borrowed conversation the ticket does not own, are not held behind that wait — retention rests on the stop itself, never on an Agent status that may still read running. |

The following require another line's occupied host files and are deliberately deferred. Their
acceptance is recorded so they can be integrated when those files are available:

| Priority / deferred item | Occupied integration surface | Required acceptance |
| --- | --- | --- |
| P2: Router-created direct workers as holders | `src/app/sessions.ts`, `src/app/runtime.ts`, `src/app/tools/main.ts` | Persist explicit ownership/declared paths, resolve direct workers' nested cwd to the configured Workspace, support scoped requests, and release only at observed teardown. Personal sessions must remain unaffected. |
| P2: publish actual claim waits on Router tasks | `src/app/router-tasks.ts`, `src/app/tasks.ts`, `src/app/http.ts`, `src/app/runtime.ts`, `src/client/client.css` | Claim wait edges must be published with their own source and lifecycle, without inventing task/round dependencies; ending a holder updates the published wait. |
| P2: recovery of still-live claims after plugin restart | `src/executor/dsh.ts`, `src/app/runtime.ts` | Before adopting existing workers or admitting competitors, restore protected paths for still-live waiting/blocked assignments and verify no collision window. |

Host settings changes that move a live ticket between Workspaces, symlink/junction aliases, other
coordinator processes and shell writes are not normalized into a global filesystem lock. No automatic
TTL, task-DAG edge or session-death inference was added. These require explicit host ownership facts
or a broader locking contract.

## Verification

`tests/regions.spec.ts` — the algebra: logical mapping through a worktree, disjoint division, overlap
detection, priorities, cycle detection.

`tests/coordination.spec.ts` — the coordinator end to end over a fake host: two workers admitted into
one workspace get disjoint regions; a write into another's region is denied and the holder is named;
the holder's own write is allowed; a parked ticket starts when the holder releases; wait-die queues
the older requester and refuses the younger; a stale holder is pruned; the runtime.ts incident is
replayed; and a deterministic random sequence of 200 admit/request/release operations checks after
every one that no two live regions overlap and the wait-for graph has no cycle.

`tests/workspace-provision.spec.ts` — a real temporary git repository: provisioning refuses a
non-repository directory, creates worktrees with the ticket name, and two worktrees stay independent.

`tests/worker-workspace-configured.spec.ts` (added case) — through the runtime fixture: a launched
worker really has `orchestrator_region`, and it answers for its own ticket.

Out of band against the built `lib/index.js` (no DSH restart, 3080 untouched): the exported
`WorkspaceCoordinator` admitted two tickets into one Workspace, denied the colliding write, granted it
after release; `ensureWorktree` created a worktree on its own branch in a real temporary repository;
`cycleIn` and `logicalPath` behaved as tested. `pnpm typecheck` and `pnpm build` were clean at that earlier verification.

Follow-up verification on 2026-12-03:

- `pnpm exec vitest run tests/coordination.spec.ts tests/regions.spec.ts` — 75 passed after adding both
  nested-worktree and ancestor-ticket-directory regressions (57 coordinator, 18 region tests).
- `pnpm exec vitest run tests/coordination.spec.ts tests/regions.spec.ts tests/claims.spec.ts tests/worker-workspace-configured.spec.ts tests/effects.spec.ts tests/model-surface.spec.ts tests/index.spec.ts tests/docs.spec.ts`
  — 135 passed before the final two containment-direction cases were added; shared-tree
  `pnpm exec tsc --noEmit` exited 0. The final two cases and shared-tree typecheck also passed separately.
- While a parallel line temporarily broke shared-tree typecheck, the exact coordination source/tests
  were checked in a detached verification checkout under `.artifacts/coordination-verify-20261203`
  with `pnpm exec tsc --noEmit --project .artifacts/coordination-verify-20261203/tsconfig.json` (exit 0).
  No other line's source was repaired or staged as part of this work.
- Independent read-only probes reproduced the four earlier wait/notification failures and confirmed
  they were closed. Review found an ancestor-directory mapping regression; explicit algebra and guard
  tests were added and passed before its follow-up commit.
- No claim of a new production load, build deployment or live 3080 acceptance is made.