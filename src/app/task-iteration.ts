/**
 * The Router's iteration contract: the data shapes the workbench reads, and the ordering it promises.
 *
 * Kept as pure functions on purpose. The Taskboard projection and the HTTP routes are wiring; what a reader depends on is
 * this shape and this order, so both are stated here once and tested without a host. Style follows the frontend reference
 * in `S:\share\dsh_work_place\ui`: exported types with a comment per field, one source of truth per decision, and views
 * that a component can map over rather than branch on.
 *
 * The ordering rule has one job: a project the person still uses must not sit below a project they abandoned. `ROUTER`
 * is pinned first because it is the Router's own work, not a project among projects; everything else is ordered by the
 * most recent activity it can show, so a stale board (say `ark`) sinks on its own without a manual sort.
 */

/** How a task came to exist: published by the Router, raised by a ticket, or typed on the workbench. */
export type TaskOrigin = 'worker' | 'ticket' | 'manual'

/** One row of the iteration, in the shape the panel draws and links. */
export interface IterationTask {
  /** Stable identity: `worker:<request>`, `ticket:<id>` or `manual:<uuid>`. */
  readonly id: string
  /** Short human handle, e.g. `T-4CB4A80B`. */
  readonly identifier: string
  /** The line a person reads. */
  readonly title: string
  /** The board's status verbatim. */
  readonly status: string
  /** Where the row came from. */
  readonly origin: TaskOrigin
  /** Last change, ISO 8601; the ordering below reads it. */
  readonly updatedAt: string
  /** The conversation the task was published to, when it has one. */
  readonly sessionId?: string
  /** The ticket behind the row, when it came from the engine. */
  readonly ticketId?: string
  /** The Router's idempotent request key, when it published the row. */
  readonly workerId?: string
}

/** A project group as the panel lists it. */
export interface IterationGroup {
  /** Stable group identity (the board's project id, or `router`). */
  readonly id: string
  /** Short key shown beside the name. */
  readonly key: string
  /** Display name. */
  readonly name: string
  /** Newest `updatedAt` across the group, so a fresh group can outrank a stale one. */
  readonly latestAt: string
  /** The group's rows, in the order the caller supplied. */
  readonly tasks: readonly IterationTask[]
}

/** The canonical deep link a task's conversation opens with; the panel navigates, it never shows the id. */
export const taskSessionLink = (sessionId: string): string => `dsh://session/${sessionId}`

/**
 * Whether a message can be delivered on a task: it needs a conversation to deliver into.
 * @param task - the row a person picked.
 * @returns the Session id to deliver to, or the sentence that says why not.
 */
export function messageTarget(task: IterationTask): { ok: true; sessionId: string } | { ok: false; reason: 'noSession' } {
  return task.sessionId === undefined || task.sessionId === ''
    ? { ok: false, reason: 'noSession' }
    : { ok: true, sessionId: task.sessionId }
}

/**
 * Order the groups for the workbench: the Router's own group first, then by most recent activity, then by key.
 *
 * A group's recency is the newest `latestAt` it carries; a group with no timestamp sorts last within its rank, which is
 * what makes an untouched project fall below every project in use.
 * @param groups - the groups to order, in any order.
 * @param routerKey - the key of the Router's own group (defaults to `ROUTER`).
 * @returns a new array; the input is not mutated.
 */
export function orderGroups(groups: readonly IterationGroup[], routerKey = 'ROUTER'): IterationGroup[] {
  const at = (value: string): number => {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
  }
  const pinned = (group: IterationGroup): number => (group.key.toUpperCase() === routerKey.toUpperCase() ? 0 : 1)
  return [...groups].sort((left, right) => pinned(left) - pinned(right)
    || at(right.latestAt) - at(left.latestAt)
    || left.key.localeCompare(right.key))
}

/**
 * The newest timestamp a group can claim, so `orderGroups` has one number per group instead of scanning rows at sort time.
 * @param tasks - the group's rows.
 * @returns the newest `updatedAt`, or `''` when the group has none.
 */
export function latestOf(tasks: readonly { updatedAt: string }[]): string {
  let newest = ''
  let newestAt = Number.NEGATIVE_INFINITY
  for (const task of tasks) {
    const parsed = Date.parse(task.updatedAt)
    if (Number.isFinite(parsed) && parsed > newestAt) { newestAt = parsed; newest = task.updatedAt }
  }
  return newest
}

/** What a create request carries: everything else the Router decides. */
export interface TaskDraft {
  /** The line a person typed. */
  readonly title: string
  /** Optional starting status; `todo` when omitted, because a new task has not started. */
  readonly status?: string
}

/**
 * Validate a create request at the boundary, so an empty title never reaches the store.
 * @param draft - the caller's body.
 * @returns the trimmed title and status, or the reason it was refused.
 */
export function normalizeDraft(draft: TaskDraft): { ok: true; title: string; status: string } | { ok: false; reason: 'emptyTitle' | 'tooLong' } {
  const title = draft.title.trim()
  if (title === '') return { ok: false, reason: 'emptyTitle' }
  if (title.length > 200) return { ok: false, reason: 'tooLong' }
  return { ok: true, title, status: (draft.status ?? 'todo').trim() || 'todo' }
}