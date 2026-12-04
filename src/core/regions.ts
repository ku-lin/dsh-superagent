/**
 * Workspace regions: the algebra that decides which part of one Workspace a worker may write, and
 * which part it may not.
 *
 * A *region* is a set of absolute paths inside a Workspace held by one live ticket. It is built from
 * the claims an assessment declared (`Mandate.claims`), measured in Workspace coordinates so that two
 * git worktrees of one repository are comparable. The point is narrow and worth stating: in separate
 * worktrees two workers editing `src/panel/rows.tsx` never *collide* — each call succeeds — and the
 * collision appears later as a merge conflict. This layer makes the two edits the same logical path,
 * so the second one is refused while the first is still in flight.
 *
 * Nothing here does I/O or keeps state; `app/coordination.ts` owns the live holders, and these
 * functions are the parts that are worth testing without a host. The overlap primitives come from
 * `claims.ts` so the vocabulary (a path covers its children, a sibling sharing a prefix does not) is
 * shared with the write guard rather than re-implemented beside it.
 */
import path from 'node:path'
import { conflictsWith, type Claim } from './claims.ts'
import type { Strength } from './model.ts'

/** A path a ticket asked for and did not get, with the holder that kept it. `ticket` is `''` for an invalid declaration. */
export interface Withheld {
  /** The path that was withheld, in Workspace coordinates (absolute). */
  readonly path: string
  /** The ticket holding it, or `''` when the declaration itself was unusable. */
  readonly ticket: string
  /** The Session holding it, for messages; `''` alongside an empty `ticket`. */
  readonly owner: string
  /** The holder's path that covers `path`, or `''` when the declaration was unusable. */
  readonly holderPath: string
  /** Why it was withheld, when the reason is not simply another ticket's claim. */
  readonly reason?: string
}

/** One ticket's place in the allocation order. */
export interface Priority {
  readonly ticket: string
  readonly strength: Strength
  readonly createdAt: string
}

/**
 * The spelling of `target` relative to `root`, or `undefined` when `target` is outside it.
 *
 * `'.'` means the root itself. Whole path segments are compared (`path.relative`), so `/work-old`
 * is not inside `/work` — the string-prefix bug `claims.ts` documents, kept out of this module too.
 */
export function relativeInside(root: string, target: string): string | undefined {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  if (rel === '') return '.'
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return rel
}

/**
 * The logical path a physical write targets, in Workspace coordinates.
 *
 * Two spellings name the same place: a write directly inside the Workspace (`<root>/src/a.ts`) is
 * already logical, and a write inside the ticket's own worktree (`<ticket>/src/a.ts`) means the same
 * file in the repository the Workspace owns. The second mapping is what makes a claim declared as
 * `src/a.ts` cover both workers. A write that is neither is outside the Workspace and returns
 * `undefined` — the caller then leaves it alone rather than guessing.
 */
export function logicalPath(workspace: string, ticketDirectory: string | undefined, target: string): string | undefined {
  // A worktree can itself be inside the Workspace. Its repository-relative path still takes
  // precedence over the physical '.worktrees/<ticket>/' prefix when comparing two tickets.
  if (ticketDirectory !== undefined && relativeInside(workspace, ticketDirectory) !== undefined) {
    const own = relativeInside(ticketDirectory, target)
    if (own !== undefined) return own === '.' ? undefined : own
  }
  const inside = relativeInside(workspace, target)
  if (inside !== undefined) return inside === '.' ? undefined : inside
  if (ticketDirectory === undefined) return undefined
  const own = relativeInside(ticketDirectory, target)
  return own === undefined || own === '.' ? undefined : own
}

/** The absolute form of a logical path inside `workspace`, or `undefined` when it would escape it. */
export function absoluteIn(workspace: string, logical: string): string | undefined {
  const candidate = path.resolve(workspace, logical)
  return relativeInside(workspace, candidate) === undefined ? undefined : candidate
}

/**
 * Split what a ticket asked for into what no live holder covers and what they do.
 *
 * A wanted path that overlaps a holder is withheld **whole**. Subtracting a file from a wanted
 * directory would turn one declaration into a set of holes, and a region with holes is a thing no
 * worker can reason about; naming the lost path and its holder is the honest answer. A ticket never
 * conflicts with itself, which is what lets a resumed assignment keep its own region.
 */
export function division(wanted: readonly string[], ticket: string, holders: readonly Claim[]): { grant: string[]; withheld: Withheld[] } {
  const grant: string[] = []
  const withheld: Withheld[] = []
  for (const want of wanted) {
    const hits = conflictsWith([want], ticket, ticket, holders)
    if (!hits.length) { if (!grant.includes(want)) grant.push(want); continue }
    for (const hit of hits) withheld.push({ path: want, ticket: hit.claim.task, owner: hit.claim.owner, holderPath: hit.other })
  }
  return { grant, withheld }
}

/** The tickets a withheld set waits on, in first-seen order. An invalid declaration waits on nobody. */
export function waitedOn(withheld: readonly Withheld[]): string[] {
  const out: string[] = []
  for (const item of withheld) if (item.ticket !== '' && !out.includes(item.ticket)) out.push(item.ticket)
  return out
}

/** `-1` when `a` goes first, `1` when `b` does, `0` only for the same ticket. */
export function comparePriority(a: Priority, b: Priority): number {
  if (a.ticket === b.ticket) return 0
  const rank = (strength: Strength): number => strength === 'explicit' ? 0 : 1
  const byStrength = rank(a.strength) - rank(b.strength)
  if (byStrength !== 0) return byStrength
  // Keep valid timestamps ahead of malformed ones before comparing within either group. Falling
  // back to id for a mixed pair but time for a valid pair would make the order non-transitive.
  const left = Date.parse(a.createdAt)
  const right = Date.parse(b.createdAt)
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left < right ? -1 : 1
  if (Number.isFinite(left) !== Number.isFinite(right)) return Number.isFinite(left) ? -1 : 1
  return a.ticket < b.ticket ? -1 : 1
}

/** Whether `requester` is strictly older than `holder` and may therefore wait for it. */
export function mayWait(requester: Priority, holder: Priority): boolean {
  return comparePriority(requester, holder) < 0
}

/**
 * A cycle in a wait-for graph, as the nodes on it (first node repeated at the end), or `undefined`.
 *
 * The graph is `waiter -> the tickets it waits for`. With wait-die ordering an edge can only point to
 * a strictly younger ticket, so a cycle is a bug rather than an expected state — this exists to turn
 * "the host hangs" into "one demand is refused and the Router is told". Iterative on purpose: a long
 * wait chain is not worth a stack overflow in the one function meant to rescue the process.
 */
export function cycleIn(edges: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const OPEN = 1, DONE = 2
  const state = new Map<string, number>()
  for (const start of edges.keys()) {
    if (state.get(start) === DONE) continue
    const stack: Array<{ node: string; next: number }> = [{ node: start, next: 0 }]
    const path: string[] = [start]
    state.set(start, OPEN)
    while (stack.length) {
      const top = stack[stack.length - 1]!
      const successors = edges.get(top.node) ?? []
      if (top.next >= successors.length) {
        state.set(top.node, DONE); stack.pop(); path.pop(); continue
      }
      const next = successors[top.next]!
      top.next += 1
      if (state.get(next) === OPEN) {
        const at = path.indexOf(next)
        return [...path.slice(at === -1 ? 0 : at), next]
      }
      if (state.get(next) === DONE) continue
      state.set(next, OPEN); path.push(next); stack.push({ node: next, next: 0 })
    }
  }
  return undefined
}

/** The youngest ticket on a cycle, which is the one a broken deadlock refuses. */
export function youngestOn(cycle: readonly string[], priorities: ReadonlyMap<string, Priority>): string | undefined {
  let youngest: string | undefined
  for (const ticket of cycle) {
    const candidate = priorities.get(ticket)
    if (candidate === undefined) continue
    if (youngest === undefined || comparePriority(candidate, priorities.get(youngest)!) > 0) youngest = ticket
  }
  return youngest
}