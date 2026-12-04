/**
 * Workspace coordination: the live half of the region model.
 *
 * `src/core/regions.ts` decides *whether* a path collides; this class remembers *who* holds what,
 * admits a ticket before it starts, enforces the result at write time, and resolves the one situation
 * that could hang a host — a holder asking for more while another holder asks for what it has.
 *
 * Three decisions shape the whole file.
 *
 * **Nothing is asked to wait at admission.** A ticket that declared paths and got none is parked
 * behind the holders by the Executor's existing queue; a parked ticket holds nothing, so waiting
 * cannot participate in a deadlock. This is what makes the common case provably safe.
 *
 * **Runtime expansion uses wait-die.** A requester that is older than every holder is queued and
 * granted automatically on release; a younger one is refused immediately with the holders named. Edges
 * therefore only point from older to younger and cannot form a cycle. `cycleIn` still runs as the last
 * line of defence, because the cost of being wrong here is a hung host.
 *
 * **Staleness is pruned, never timed out.** Every entry point first drops holders whose ticket is gone
 * or ended. A crash, a swept ticket and a person's stop all leave the same trace, so there is no timer
 * to tune and no lease that can expire while a worker is still editing.
 *
 * The claims are in memory on purpose: a claim states what work is in flight, and the tickets are the
 * durable record of that. A restart re-admits the assignments the Executor resumes, which is the same
 * state re-derived rather than a second copy that can disagree with the store.
 */
import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { claimHit, denyText, normalizeClaims, type Claim } from '../core/claims.ts'
import { liveTicket, type Strength, type Ticket } from '../core/model.ts'
import { KV } from '../kv.ts'
import { absoluteIn, comparePriority, cycleIn, division, logicalPath, mayWait, waitedOn,
  youngestOn, type Priority, type Withheld } from '../core/regions.ts'

/** The tools whose target this layer can read. A shell is deliberately not among them (see the module doc). */
const WRITING = new Set(['write', 'edit'])
/** How many holders a message names before it says "and n more". */
const NAMED_HOLDERS = 4

/** What a ticket may write, as returned by admission. */
export interface Admission {
  /** `granted` holds at least one path, `parked` holds nothing and must not start, `unprotected` declared nothing. */
  readonly kind: 'granted' | 'parked' | 'unprotected'
  /** Absolute paths in Workspace coordinates this ticket holds. */
  readonly region: string[]
  /** Paths it asked for and did not get, with the holder of each. */
  readonly withheld: Withheld[]
}

/** The answer to a runtime request for more paths. */
export interface RegionRequest {
  /** `granted` got everything asked for, `queued` waits for an older holder's release, `refused` must not wait. */
  readonly state: 'granted' | 'queued' | 'refused'
  /** The paths this call added to the region, even when some were withheld. */
  readonly granted: string[]
  readonly withheld: Withheld[]
  readonly waitingFor: string[]
  readonly reason?: string
}

/** One holder as a person or the Router reads it. */
export interface HolderView {
  readonly ticket: string
  readonly title: string
  readonly session: string
  readonly paths: string[]
  readonly since: string
  readonly strength: Strength
}

/** What `orchestrator_region status` answers. */
export interface RegionView {
  readonly ticket: string
  readonly workspace: string
  readonly region: string[]
  readonly withheld: Array<{ path: string; ticket: string; title: string; holderPath: string; reason?: string }>
  readonly holders: HolderView[]
  readonly queued: Array<{ paths: string[]; waitingFor: string[]; since: string }>
}

/** The minimum of the store this layer reads: open tickets, the configured Workspace, and the direct-worker records. */
export interface CoordinationStore {
  readonly tickets: { get(id: string): Ticket | undefined; open(): Ticket[] }
  settings(): { readonly executor: { readonly workspace: string } }
  /**
   * KV reads, optional so a host that only allocates regions needs neither.
   *
   * They exist for one case: a worker the Router started directly (`orchestrator_worker_create`) is not a Ticket's
   * `worker-<id>` Session and holds no claim of its own, but it writes in the same Workspace and must still be
   * stopped from editing another Ticket's region. Its record is the only thing that says it is ours rather than a
   * person's conversation that happens to sit in that directory, so the guard asks for it instead of guessing.
   */
  keys?(family: string | { readonly prefix: string }): string[]
  get?(key: string): unknown
}

/** Host dependencies of the coordinator. */
export interface CoordinationHost {
  readonly store: CoordinationStore
  /** Where the plugin's own state lives; claims may not cover it except its `out/` products directory. */
  readonly stateDir: string
  /**
   * The directory whose Workspace a ticket's writes are measured in: the configured
   * `execution.workspace`, or the ticket's own directory when the operator configured none, which
   * keeps every ticket isolated exactly as before.
   */
  workspaceOf(ticket: Ticket): string
  /** Epoch ms; a test passes a fake clock. */
  now?: () => number
  /** Tells the Router about an allocation it could not make silently; a stopped Router holds it. */
  notify?(key: string, text: string): void
  /** An ended/released holder still has an observed turn, job or stop in flight. Never release it early. */
  retaining?(ticketId: string): boolean
}

/** The call the write guard sees: enough of `ToolExecution` to decide, and nothing that binds us to the host. */
export interface WriteCandidate {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: { readonly id: string; readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined
}

interface Held { readonly claim: Claim; readonly strength: Strength; readonly createdAt: string; readonly title: string }
interface Demand { paths: string[]; since: number; waitingFor: string[]; state: 'queued' | 'refused'; reason?: string }
interface CoordinationNotice { key: string; kind: string; text: string; fingerprint: string; delivered: boolean }
interface Space {
  readonly key: string
  readonly root: string
  readonly holders: Map<string, Held>
  readonly withheld: Map<string, Withheld[]>
  readonly demands: Map<string, Demand>
  readonly notices: Map<string, CoordinationNotice>
}

/** The worker Session a ticket's own Agent runs as; borrowed conversations keep their own id. */
function sessionOf(ticket: Ticket): string {
  return ticket.execution?.borrowedSession?.sessionId ?? `worker-${ticket.id}`
}

/** The ticket a Session works for, from the id this plugin gives its own worker Sessions. */
function ticketOfSession(sessionId: string): string | undefined {
  return sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
}

const priorityOf = (ticket: Ticket): Priority => ({ ticket: ticket.id, createdAt: ticket.createdAt, strength: ticket.mandate.strength })

/**
 * The live allocator: one set of holders per Workspace, with admission, a write guard, runtime
 * expansion and the pruning that keeps a dead ticket's claim from outliving it.
 *
 * Constructed by the Executor, which is the only place that knows both the ticket about to start and
 * the Session that will write. Every public method is safe to call for an unknown or ended ticket: the
 * answer is "nothing held", never a throw, because the caller is often reacting to a ticket that just
 * vanished.
 */
export class WorkspaceCoordinator {
  private readonly spaces = new Map<string, Space>()
  /** Explicitly retired holders stay protected until their host has observed all writers settle. */
  private readonly retiring = new Set<string>()
  private readonly disposers: Array<() => void> = []
  private readonly now: () => number
  private readonly notificationId = randomUUID()
  private notificationSequence = 0
  private operationDepth = 0
  private notifying = false

  constructor(private readonly host: CoordinationHost) {
    this.now = host.now ?? (() => Date.now())
  }

  /**
   * Subscribe to the host's pre-execute waterfall once. A global listener sees every Session's calls;
   * the guard filters to this plugin's worker Sessions itself, so a failure to tell a worker from a
   * person cannot silently widen or narrow the boundary.
   */
  install(context: Context): void {
    const dispose = context.on('tools/pre-execute', async (exec, next) => {
      const reason = this.check(exec)
      return reason === undefined ? next() : { kind: 'deny' as const, reason }
    })
    this.disposers.push(dispose)
  }

  /**
   * Admit a ticket that is about to start: grant the declared paths no other live ticket covers, and
   * say whether it may start at all. A ticket whose every declared path is withheld is `parked` and
   * must not start — starting it would run it with an empty region under its own declaration.
   */
  admit(ticket: Ticket): Admission { return this.withNotifications(() => this.admitTicket(ticket)) }

  private admitTicket(ticket: Ticket): Admission {
    const current = this.host.store.tickets.get(ticket.id)
    const space = this.space(current ?? ticket)
    this.prune(space)
    if (current === undefined || !liveTicket(current) || this.retiring.has(ticket.id)) return { kind: 'parked', region: [], withheld: [] }
    ticket = current
    const { paths, invalid } = this.wanted(ticket, space)
    const { grant, withheld } = division(paths, ticket.id, this.claimsOf(space))
    const all = [...invalid, ...withheld]
    space.withheld.set(ticket.id, all)
    if ((paths.length || invalid.length) && grant.length === 0) {
      this.notify(space, ticket.id, 'parked', `${ticket.id} is parked: ${this.describe(space, all)}`, all)
      return { kind: 'parked', region: [], withheld: all }
    }
    if (!paths.length) {
      space.notices.delete(ticket.id)
      return { kind: 'unprotected', region: [], withheld: all }
    }
    this.hold(space, ticket, grant)
    this.promote(space)
    if (all.length) this.notify(space, ticket.id, 'partial', `${ticket.id} starts without ${this.describe(space, all)}`, all)
    else space.notices.delete(ticket.id)
    return { kind: 'granted', region: this.regionOf(space, ticket.id), withheld: all }
  }

  /** Give back everything a ticket holds. Called when it ends, and safe to call for an unknown ticket. */
  release(ticketId: string): void { this.withNotifications(() => this.releaseTicket(ticketId)) }

  private releaseTicket(ticketId: string): void {
    const retained = this.host.retaining?.(ticketId) === true
    if (retained) this.retiring.add(ticketId)
    else this.retiring.delete(ticketId)
    for (const space of this.spaces.values()) {
      const held = !retained && space.holders.delete(ticketId)
      space.withheld.delete(ticketId)
      space.demands.delete(ticketId)
      space.notices.delete(ticketId)
      if (held) this.promote(space)
    }
  }

  /**
   * Ask for more paths while running. Free paths are granted immediately; contested ones follow
   * wait-die (see the module doc). A queued demand is granted by `promote` when its holders release.
   */
  request(ticket: Ticket, paths: readonly string[]): RegionRequest { return this.withNotifications(() => this.requestPaths(ticket, paths)) }

  private requestPaths(ticket: Ticket, paths: readonly string[]): RegionRequest {
    const current = this.host.store.tickets.get(ticket.id)
    const space = this.space(current ?? ticket)
    this.prune(space)
    if (current === undefined || !liveTicket(current) || this.retiring.has(ticket.id)) {
      return { state: 'refused', granted: [], withheld: [], waitingFor: [], reason: 'Ticket is no longer live; request refused.' }
    }
    ticket = current
    const normalized: string[] = []
    const invalid: Withheld[] = []
    for (const raw of paths) {
      const absolute = this.normalizeOne(raw, space)
      if (absolute === undefined) invalid.push({ path: raw, ticket: '', owner: '', holderPath: '', reason: 'outside the Workspace' })
      else if (!normalized.includes(absolute)) normalized.push(absolute)
    }
    if (!normalized.length) {
      return { state: 'refused', granted: [], withheld: invalid, waitingFor: [], reason: 'nothing to request' }
    }
    // Requests add to the outstanding demand. Retrying or asking for a second path must not silently
    // cancel an earlier queued path, and a replay must not restart the wait's age.
    const previous = space.demands.get(ticket.id)
    const pending = previous?.state === 'queued' ? previous : undefined
    const wanted = [...new Set([...(pending?.paths ?? []), ...normalized])]
    const divided = division(wanted, ticket.id, this.claimsOf(space))
    const held = this.regionOf(space, ticket.id)
    const grant = divided.grant.filter(item => !held.includes(item))
    const withheld = divided.withheld
    if (grant.length) { this.hold(space, ticket, grant); this.promote(space) }
    if (!withheld.length) {
      space.demands.delete(ticket.id)
      space.notices.delete(ticket.id)
      return { state: 'granted', granted: grant, withheld: invalid, waitingFor: [] }
    }
    const waitingFor = waitedOn(withheld)
    const holders = this.prioritiesIn(space, waitingFor)
    const older = waitingFor.every(id => { const held = holders.get(id); return held !== undefined && mayWait(priorityOf(ticket), held) })
    const conflicts = [...withheld, ...invalid]
    if (older) {
      space.demands.set(ticket.id, { paths: [...new Set(withheld.map(item => item.path))], since: pending?.since ?? this.now(), waitingFor, state: 'queued' })
      this.notify(space, ticket.id, 'queued', `${ticket.id} queued for ${this.describe(space, withheld)}`, withheld)
      return { state: 'queued', granted: grant, withheld: conflicts, waitingFor }
    }
    space.demands.set(ticket.id, { paths: [...new Set(withheld.map(item => item.path))], since: this.now(), waitingFor, state: 'refused' })
    this.breakCycles(space)
    const reason = `Wait-die: ${this.describe(space, withheld)} is held by an older ticket. Do not wait for it; report blocked if you need it now.`
    this.notify(space, ticket.id, 'refused', `${ticket.id} was refused ${this.describe(space, withheld)}`, withheld)
    return { state: 'refused', granted: grant, withheld: conflicts, waitingFor, reason }
  }

  /** What one ticket holds, what it was refused, and who else is in its Workspace. */
  view(ticket: Ticket): RegionView { return this.withNotifications(() => this.ticketView(ticket)) }

  private ticketView(ticket: Ticket): RegionView {
    const space = this.space(ticket)
    this.prune(space)
    return { ticket: ticket.id, workspace: space.root, region: this.regionOf(space, ticket.id),
      withheld: this.withheldFor(space, ticket.id).map(item => ({ path: item.path, ticket: item.ticket,
        title: this.titleOf(item.ticket), holderPath: item.holderPath, ...item.reason === undefined ? {} : { reason: item.reason } })),
      holders: [...space.holders.entries()].filter(([id]) => id !== ticket.id).map(([id, held]) =>
        ({ ticket: id, title: held.title, session: held.claim.owner, paths: [...held.claim.paths], since: held.claim.at, strength: held.strength })),
      queued: [...space.demands.entries()].filter(([id, demand]) => id === ticket.id && demand.state === 'queued').map(([, demand]) =>
        ({ paths: [...demand.paths], waitingFor: [...demand.waitingFor], since: new Date(demand.since).toISOString() })) }
  }

  /**
   * The write guard: a denial reason when `candidate` writes into another live ticket's claim, or
   * `undefined` to leave the call alone. It reads only `write` and `edit`; anything else is the host's
   * business.
   *
   * Two kinds of worker are policed: a Ticket's own Session, and a conversation the Router started directly. The
   * second has no claim of its own — nothing authorised a region for it — but it runs in the same Workspace, so a
   * write it makes into a live Ticket's region is exactly the collision this layer exists to stop. Any other
   * Session (a person's own conversation, a subagent) is left alone: refusing those would make claims a trap for
   * the very people meant to arbitrate them.
   */
  check(candidate: WriteCandidate): string | undefined {
    // Pruning may promote a waiter and notify the Router, whose synchronous callback can acquire
    // another claim. Finish those callbacks before the final lookup, with no flush after its verdict.
    this.withNotifications(() => this.checkWrite(candidate))
    return this.checkWrite(candidate)
  }

  private checkWrite(candidate: WriteCandidate): string | undefined {
    if (!WRITING.has(candidate.name)) return undefined
    const agent = candidate.agent
    if (agent === undefined) return undefined
    const ticket = this.ticketOf(agent.id)
    if (ticket !== undefined && !liveTicket(ticket) && !this.host.retaining?.(ticket.id)) return undefined
    // `direct` only when there is no Ticket: a Ticket's Session is always governed through the Ticket.
    const direct = ticket === undefined && this.directWorkerSession(agent.id)
    if (ticket === undefined && !direct) return undefined
    const args = candidate.arguments
    const filePath = args !== null && typeof args === 'object' && 'file_path' in args ? (args as { file_path?: unknown }).file_path : undefined
    if (typeof filePath !== 'string' || filePath.trim() === '') return undefined
    const own = ticket?.execution?.directory
    const cwd = agent.session?.header?.cwd ?? own
    if (cwd === undefined) return undefined
    // A direct worker's Workspace is the one its conversation runs in; a Ticket's is the Executor's own answer.
    const space = ticket === undefined ? this.spaceAt(cwd) : this.space(ticket)
    this.prune(space)
    const target = resolvePath(cwd, filePath)
    const logical = logicalPath(space.root, own ?? cwd, target)
    if (logical === undefined) return undefined
    const absolute = absoluteIn(space.root, logical)
    if (absolute === undefined) return undefined
    // The caller's own claim is removed before the lookup rather than filtered after it: a broad own claim
    // listed first would otherwise answer for a path a different ticket also holds, and the write would pass.
    const others = this.claimsOf(space).filter(claim => claim.task !== ticket?.id)
    const hit = claimHit(absolute, '', others)
    if (hit === undefined) return undefined
    // The title travels with the refusal so a worker (and the Router reading its blocked report) recognises the work
    // that holds the path, not just an opaque ticket id.
    const title = this.titleOf(hit.claim.task)
    return denyText(absolute, hit, space.root) + (title === '' ? '' : ` The holder is “${title}”.`)
  }

  /** Stop the guard and forget every holder. A shutdown ends the work the claims described. */
  dispose(): void {
    for (const dispose of this.disposers.reverse()) dispose()
    this.spaces.clear()
    this.retiring.clear()
  }

  /** A one-line note for a worker's assignment: its region, or what it lost. `undefined` when it declared nothing. */
  note(ticket: Ticket): string | undefined { return this.withNotifications(() => this.ticketNote(ticket)) }

  private ticketNote(ticket: Ticket): string | undefined {
    const space = this.space(ticket)
    this.prune(space)
    const region = this.regionOf(space, ticket.id)
    const withheld = this.withheldFor(space, ticket.id)
    if (!region.length && !withheld.length) return undefined
    const shown = (paths: readonly string[]): string => paths.map(item => this.display(space, item)).join(', ')
    return [
      `Region: ${region.length ? shown(region) : '(nothing)'}.`,
      ...withheld.length ? [`Withheld: ${this.describe(space, withheld)}. Do not write there; report blocked if you need it.`] : [],
    ].join(' ')
  }

  /** Every Workspace and its allocation, for a test or a diagnostic route. */
  snapshot(): Array<{ workspace: string; holders: HolderView[]; demands: Array<{ ticket: string; paths: string[]; waitingFor: string[]; state: string }> }> {
    return this.withNotifications(() => this.workspaceSnapshot())
  }

  private workspaceSnapshot(): ReturnType<WorkspaceCoordinator['snapshot']> {
    for (const space of this.spaces.values()) this.prune(space)
    return [...this.spaces.values()].map(space => ({ workspace: space.root,
      holders: [...space.holders.entries()].map(([id, held]) => ({ ticket: id, title: held.title, session: held.claim.owner,
        paths: [...held.claim.paths], since: held.claim.at, strength: held.strength })),
      demands: [...space.demands.entries()].map(([id, demand]) => ({ ticket: id, paths: [...demand.paths],
        waitingFor: [...demand.waitingFor], state: demand.state })) }))
  }

  // --- internals ------------------------------------------------------------------------------

  /** Finish allocation before calling the host: a callback may synchronously ask for status or release. */
  private withNotifications<T>(operation: () => T): T {
    this.operationDepth += 1
    try { return operation() }
    finally {
      this.operationDepth -= 1
      if (this.operationDepth === 0) this.flushNotifications()
    }
  }

  /** Keep one notice per ticket's current transition; a failed delivery retries the same identity. */
  private notify(space: Space, ticketId: string, kind: string, text: string, withheld?: readonly Withheld[]): void {
    const fingerprint = withheld === undefined ? text : JSON.stringify(withheld.map(item => JSON.stringify([
      item.path, item.ticket, item.holderPath, item.reason ?? '', this.titleOf(item.ticket),
    ])).sort())
    const previous = space.notices.get(ticketId)
    if (previous?.kind === kind && previous.fingerprint === fingerprint) return
    space.notices.set(ticketId, { key: `${kind}:${ticketId}:${this.notificationId}:${++this.notificationSequence}`,
      kind, text, fingerprint, delivered: false })
  }

  private flushNotifications(): void {
    const notify = this.host.notify
    if (notify === undefined || this.notifying) return
    this.notifying = true
    try {
      // A finite copy prevents a reentrant callback from extending this delivery loop indefinitely.
      const pending = [...this.spaces.values()].flatMap(space => [...space.notices.entries()]
        .filter(([, notice]) => !notice.delivered).map(([ticketId, notice]) => ({ space, ticketId, notice })))
      for (const { space, ticketId, notice } of pending) {
        if (space.notices.get(ticketId) !== notice || notice.delivered) continue
        notice.delivered = true
        try { this.host.notify?.(notice.key, notice.text) }
        catch { notice.delivered = false /* The next operation retries; allocation and write denials still hold. */ }
      }
    } finally { this.notifying = false }
  }

  /** The ticket a Session works for: an owned `worker-<ticketId>` Session, or a borrowed conversation. */
  private ticketOf(sessionId: string): Ticket | undefined {
    const owned = ticketOfSession(sessionId)
    if (owned !== undefined) {
      const ticket = this.host.store.tickets.get(owned)
      if (ticket !== undefined) return ticket
    }
    return this.host.store.tickets.open().find(ticket => ticket.execution?.borrowedSession?.sessionId === sessionId)
  }

  /**
   * Whether `sessionId` is a conversation the Router started directly (`orchestrator_worker_create`).
   *
   * Such a worker is deliberately not named `worker-<ticketId>` and is not a Ticket's borrowed conversation, so the
   * two lookups in {@link ticketOf} answer nothing for it. Its `directWorker` record is the only local proof that the
   * Session belongs to this deployment at all — without it the guard would either miss the worker (a silent
   * collision) or police a person's conversation in the same directory (a trap), and both are worse than asking.
   */
  private directWorkerSession(sessionId: string): boolean {
    const { keys, get } = this.host.store
    if (keys === undefined || get === undefined) return false
    try {
      return keys(KV.sessions.directWorker).some(name => {
        const record = get(name) as { sessionId?: unknown } | undefined
        return record?.sessionId === sessionId
      })
    } catch { return false /* A host whose KV cannot answer leaves this worker unpoliced, as before. */ }
  }

  private space(ticket: Ticket): Space {
    return this.spaceAt(this.host.workspaceOf(ticket) || ticket.execution?.directory || process.cwd())
  }

  /** The allocation for the Workspace `directory` names: the configured one, or the directory itself. */
  private spaceAt(directory: string): Space {
    const root = this.canonical(directory)
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    let space = this.spaces.get(key)
    if (space === undefined) {
      space = { key, root, holders: new Map(), withheld: new Map(), demands: new Map(), notices: new Map() }
      this.spaces.set(key, space)
    }
    return space
  }

  /** Resolve a directory once, without a trailing separator: the form claims and comparisons use. */
  private canonical(directory: string): string {
    return resolvePath(directory).replace(/[\\/]+$/, '')
  }

  private claimsOf(space: Space): Claim[] { return [...space.holders.values()].map(held => held.claim) }

  private titleOf(ticketId: string): string { return this.host.store.tickets.get(ticketId)?.title ?? '' }

  private regionOf(space: Space, ticketId: string): string[] { return [...(space.holders.get(ticketId)?.claim.paths ?? [])] }

  private prioritiesIn(space: Space, ids: readonly string[]): Map<string, Priority> {
    const out = new Map<string, Priority>()
    for (const id of ids) {
      const ticket = this.host.store.tickets.get(id)
      if (space.holders.has(id) && ticket !== undefined && (liveTicket(ticket) || this.host.retaining?.(id))) out.set(id, priorityOf(ticket))
      else if (this.host.retaining?.(id)) {
        const held = space.holders.get(id)
        if (held !== undefined) out.set(id, { ticket: id, strength: held.strength, createdAt: held.createdAt })
      }
    }
    return out
  }

  /** Status describes current conflicts, including runtime demand, rather than a former holder's name. */
  private withheldFor(space: Space, ticketId: string): Withheld[] {
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket === undefined || !liveTicket(ticket)) return []
    const { paths, invalid } = this.wanted(ticket, space)
    const wanted = [...new Set([...paths, ...(space.demands.get(ticketId)?.paths ?? [])])]
    return [...invalid, ...division(wanted, ticketId, this.claimsOf(space)).withheld]
  }

  /** Resolve one declaration inside `space`, or `undefined` when `normalizeClaims` refuses it. */
  private normalizeOne(raw: string, space: Space): string | undefined {
    try {
      const [absolute] = normalizeClaims([raw], space.root, this.host.stateDir)
      return absolute
    } catch { return undefined }
  }

  /** The paths a ticket wants, plus its declarations this Workspace does not cover. */
  private wanted(ticket: Ticket, space: Space): { paths: string[]; invalid: Withheld[] } {
    const out: string[] = []
    const invalid: Withheld[] = []
    for (const raw of ticket.mandate.claims ?? []) {
      const absolute = this.normalizeOne(raw, space)
      if (absolute === undefined) invalid.push({ path: raw, ticket: '', owner: '', holderPath: '', reason: 'outside the Workspace' })
      else if (!out.includes(absolute)) out.push(absolute)
    }
    return { paths: out, invalid }
  }

  private hold(space: Space, ticket: Ticket, paths: readonly string[]): void {
    if (!paths.length) return
    const existing = space.holders.get(ticket.id)
    const merged = [...new Set([...(existing?.claim.paths ?? []), ...paths])]
    space.holders.set(ticket.id, { claim: { task: ticket.id, owner: sessionOf(ticket), paths: merged,
      at: existing?.claim.at ?? new Date(this.now()).toISOString() },
      strength: ticket.mandate.strength, createdAt: ticket.createdAt, title: ticket.title })
  }

  /** Reconcile live claims and waits: priorities can change even when no holder has ended. */
  private prune(space: Space): void {
    for (const id of this.retiring) {
      if (!this.host.retaining?.(id) && ![...this.spaces.values()].some(item => item.holders.has(id))) this.retiring.delete(id)
    }
    for (const id of [...space.holders.keys()]) {
      const ticket = this.host.store.tickets.get(id)
      if (ticket !== undefined && liveTicket(ticket) && !this.retiring.has(id)) continue
      if (this.host.retaining?.(id)) { space.demands.delete(id); continue }
      space.holders.delete(id); space.withheld.delete(id); space.demands.delete(id)
      this.retiring.delete(id)
    }
    for (const id of [...space.demands.keys()]) {
      const ticket = this.host.store.tickets.get(id)
      if (ticket === undefined || !liveTicket(ticket)) space.demands.delete(id)
    }
    for (const id of new Set([...space.withheld.keys(), ...space.notices.keys()])) {
      const ticket = this.host.store.tickets.get(id)
      if (ticket === undefined || !liveTicket(ticket)) { space.withheld.delete(id); space.notices.delete(id) }
    }
    this.promote(space)
  }

  /** Grant every queued demand that has become free, oldest first. */
  private promote(space: Space): void {
    const queued = [...space.demands.entries()].filter(([, demand]) => demand.state === 'queued')
      .sort(([a], [b]) => this.compareTickets(a, b))
    for (const [ticketId, demand] of queued) {
      const ticket = this.host.store.tickets.get(ticketId)
      if (ticket === undefined || !liveTicket(ticket)) { space.demands.delete(ticketId); continue }
      const { grant, withheld } = division(demand.paths, ticketId, this.claimsOf(space))
      if (grant.length) this.hold(space, ticket, grant)
      if (withheld.length) {
        demand.paths = [...new Set(withheld.map(item => item.path))]
        demand.waitingFor = waitedOn(withheld)
        const holders = this.prioritiesIn(space, demand.waitingFor)
        if (!demand.waitingFor.every(id => { const held = holders.get(id); return held !== undefined && mayWait(priorityOf(ticket), held) })) {
          demand.state = 'refused'
          demand.reason = 'Wait-die: the remaining region is held by an older ticket. Report blocked instead of waiting.'
          this.notify(space, ticketId, 'refused', `${ticketId} was refused ${this.describe(space, withheld)}`, withheld)
        }
        continue
      }
      space.demands.delete(ticketId)
      space.withheld.delete(ticketId)
      this.notify(space, ticketId, 'promoted', `The region held by ${ticketId} is free now; its queued request was granted`)
    }
    this.breakCycles(space)
  }

  private compareTickets(a: string, b: string): number {
    const one = this.host.store.tickets.get(a), two = this.host.store.tickets.get(b)
    if (one === undefined && two === undefined) return a === b ? 0 : a < b ? -1 : 1
    if (one === undefined) return 1
    if (two === undefined) return -1
    return comparePriority(priorityOf(one), priorityOf(two))
  }

  /**
   * The last line of defence: if the wait-for graph somehow contains a cycle, refuse its youngest
   * member's demand so the host keeps making progress, and say so. With wait-die this cannot fire.
   */
  private breakCycles(space: Space): void {
    const edges = new Map<string, string[]>()
    for (const [id, demand] of space.demands) if (demand.state === 'queued') edges.set(id, [...demand.waitingFor])
    if (!edges.size) return
    const cycle = cycleIn(edges)
    if (cycle === undefined) return
    const priorities = new Map<string, Priority>()
    for (const id of cycle) {
      const ticket = this.host.store.tickets.get(id)
      if (ticket !== undefined && liveTicket(ticket)) priorities.set(id, priorityOf(ticket))
    }
    const target = youngestOn(cycle, priorities) ?? cycle[0]
    if (target === undefined) return
    const demand = space.demands.get(target)
    if (demand === undefined) return
    demand.state = 'refused'; demand.reason = 'deadlock'; demand.waitingFor = []
    this.notify(space, target, 'cycle', `A region wait cycle was broken by refusing ${target}; it should report blocked`)
  }

  /** `path (held by ticket)` for each withheld entry, joined for a sentence. */
  private describe(space: Space | undefined, withheld: readonly Withheld[]): string {
    const shown = withheld.slice(0, NAMED_HOLDERS).map(item => {
      if (item.reason !== undefined && item.ticket === '') return `${item.path} (${item.reason})`
      // The holder is named by id and title: a Router deciding whether to wait, stop that Ticket, or re-scope this one
      // needs to recognise the work, and an id alone is a lookup it cannot do from a notice.
      const title = this.titleOf(item.ticket)
      const named = title === '' ? item.ticket : `${item.ticket} “${title}”`
      return `${space === undefined ? item.path : this.display(space, item.path)} (held by ${named})`
    })
    const more = withheld.length > NAMED_HOLDERS ? ` and ${withheld.length - NAMED_HOLDERS} more` : ''
    return shown.join(', ') + more
  }

  /** A Workspace-relative spelling for messages. */
  private display(space: Space, absolute: string): string {
    const relative = absolute.startsWith(space.root) ? absolute.slice(space.root.length).replace(/^[\\/]+/, '') : absolute
    return relative.replace(/\\/g, '/')
  }
}