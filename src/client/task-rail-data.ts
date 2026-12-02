/**
 * The task rail's data: the work the board holds, read from the taskboard itself, with its real dependency edges.
 *
 * The board's `snapshot` RPC answers ONE project — `snapshot(projectId?)` falls back to `projects[0]` — and its payload
 * carries no relations at all (see `TaskboardSnapshot` in the board's own service types). So a read here is:
 *
 * 1. one `snapshot` per project, merged, deduplicated;
 * 2. one `task.detail` per row that is still open, because that is the only call that returns `relations`.
 *
 * Step 2 is what makes this an iteration rather than a list: `blocks` edges are real ("this cannot start until that is
 * done"), so the order can follow them instead of guessing from status bands. It is cheap — measured at ~4 ms per call,
 * ~130 ms for 32 open rows on a 6-project board — and it runs every 30 s, so the cost is irrelevant next to being right.
 *
 * Nothing here invents work. A project whose read failed is named in `unreadable`; a project the board itself cut at its
 * task limit is named in `truncated`; a row whose relations could not be read is named in `relationsUnread`, because
 * treating it as having no dependencies would silently invent an ordering.
 * @module dsh-superagent/src/client/task-rail-data
 */

/** One task as the rail shows it. */
export interface RailTask {
  /** The board's own identifier (`KALIFOR-22`), or the raw id when a row carries none. */
  readonly identifier: string
  /** The board's stable id, which is what relations refer to. */
  readonly id?: string
  readonly title: string
  /** The board's status verbatim: `todo`, `in_progress`, `blocked`, `in_review`, `done`, `canceled`, `backlog`. */
  readonly status: string
  /** The owning project's short key, e.g. `KALIFOR`; absent when the row's project did not resolve. */
  readonly project?: string
  readonly priority?: string
  /** Ids this row BLOCKS: work that cannot start until this one is done. */
  readonly blocksIds: readonly string[]
  /** Ids that block this row: all of them must be done before it can start. */
  readonly blockedByIds: readonly string[]
  /** The conversation this task was published to, when the Router knows one. */
  readonly sessionId?: string
  /** The ticket this row represents, when it came from the Router's engine. */
  readonly ticketId?: string
  /** The Router's idempotent request key for a published worker task. */
  readonly workerId?: string
  /** Which board produced the row, when more than one could have. */
  readonly source?: 'router' | 'taskboard'
  /** Where the Router's own round sequence put this row; absent when that sequence did not name it. */
  readonly sequenceIndex?: number
}

/** What one read produced, including why it produced nothing and how complete it is. */
export interface RailResult {
  readonly tasks: readonly RailTask[]
  /** Set only when the board could not be read at all. */
  readonly error?: string
  /** How many projects the board listed, so the rail can say the list is a merge rather than a filter. */
  readonly projects?: number
  /** Projects whose read failed, by key; their tasks are absent from `tasks` rather than absent from the board. */
  readonly unreadable?: readonly string[]
  /** Projects whose snapshot the board cut at its task limit, so their rows here may be short. */
  readonly truncated?: readonly string[]
  /** Rows whose relations could not be read, so their edges are unknown rather than absent. */
  readonly relationsUnread?: readonly string[]
  /** Whether any row carried a real `blocks` edge, i.e. whether the order below is grounded in the board or in status. */
  readonly hasEdges: boolean
  /** Which source produced the rows: the Router's own board, or the optional mounted Taskboard. */
  readonly source?: 'router' | 'taskboard'
  /** Who decided the sequence, when the Router answered: its rounds, or plain status order. */
  readonly order?: 'rounds' | 'status'
  /**
   * The Router's own round sequence, verbatim, when the authority supplied one. Its length is what says how many
   * columns the board has; its entries are never printed, because a round id is an identifier and not a reading.
   */
  readonly sequence?: readonly string[]
  /**
   * Which authority the edges came from. `none` is "nobody said what precedes what" — not "nothing does" — so no
   * drawing may turn it into 「ready」.
   */
  readonly edgeSource?: 'rounds' | 'taskboard' | 'none'
  /**
   * What another source published, when it was read and deliberately **not** used: its row count and its real edge
   * count. The two sources are reported beside each other and never folded together, because their id spaces differ —
   * a merge would invent pairings that neither side ever stated.
   */
  readonly beside?: { readonly source: 'router' | 'taskboard'; readonly rows: number; readonly edges: number }
}

/** The board's statuses, and the order the rail falls back to when the board carries no edges. */
const RANK: Record<string, number> = {
  in_progress: 0, blocked: 1, in_review: 2, todo: 3, backlog: 4, done: 5, canceled: 6,
}

/** The taskboard's client-request envelope, as its own web client sends it. */
interface Envelope<T> {
  readonly type: 'server-response'
  readonly result: { readonly ok: boolean; readonly value?: T; readonly error?: { readonly message?: string } }
}

interface Project { readonly id: string; readonly key?: string; readonly name?: string }

interface Row {
  readonly id?: string
  readonly identifier?: string
  readonly title?: string
  readonly status?: string
  readonly priority?: string
  readonly projectId?: string
}

interface Relation { readonly sourceTaskId?: string; readonly targetTaskId?: string; readonly kind?: string }

interface Snapshot {
  readonly projects?: readonly Project[]
  readonly tasks?: readonly Row[]
  /** The board's own report that it stopped at its task limit, so this answer is a prefix, not the whole board. */
  readonly tasksTruncated?: boolean
}

/** One `task.detail` answer; only `relations` is read, and its shape differs by board version, so both are accepted. */
interface Detail {
  readonly relations?: readonly Relation[]
  readonly task?: { readonly relations?: readonly Relation[] }
}

/** The project's short key when it has one, otherwise its name, otherwise its id. */
const label = (project: Project): string => project.key ?? project.name ?? project.id

/**
 * Call one taskboard RPC.
 *
 * The board answers a business failure inside a 200 with `result.ok === false`, so the envelope is what decides success;
 * a non-200 or an unreadable body is a transport failure.
 * @param method - the RPC method, e.g. `snapshot`.
 * @param payload - its parameters, `{}` for the whole-board read.
 * @returns the envelope's value.
 * @throws when the transport fails or the board refuses the call.
 */
async function rpc<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  const response = await fetch(`/taskboard/${method}`, { method: 'POST', credentials: 'same-origin',
    signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: `${method}-${Date.now()}`, method, payload }) })
  if (!response.ok) throw new Error(`taskboard ${method} ${response.status}`)
  const envelope = await response.json() as Envelope<T>
  if (!envelope.result.ok || envelope.result.value === undefined) {
    throw new Error(envelope.result.error?.message ?? `taskboard ${method} refused`)
  }
  return envelope.result.value as T
}

/**
 * Read the Router's own iteration contract: `GET tasks/rail`.
 *
 * The Router owns the task rows it publishes, so this is the primary source and it answers with no Taskboard at all.
 * `order` says which authority decided the sequence — the Router's rounds, or plain status — and the rows carry the
 * session/ticket/worker ids that let the rail name the conversation a step belongs to.
 * @returns the rows in the Router's order.
 * @throws when the route is absent (an older host) or answers something that is not a rail contract.
 */
export async function loadRouterRailTasks(): Promise<RailResult> {
  const response = await fetch('/orchestrator/api/tasks/rail', { credentials: 'omit',
    signal: AbortSignal.timeout(15_000), headers: { 'x-orchestrator-request': '1' } })
  if (!response.ok) throw new Error(`tasks/rail ${response.status}`)
  const body = await response.json() as { order?: unknown; tasks?: unknown; sequence?: unknown; edgeSource?: unknown }
  if (!Array.isArray(body.tasks)) throw new Error('tasks/rail did not answer a task list')
  const tasks: RailTask[] = (body.tasks as Record<string, unknown>[]).map(row => ({
    identifier: String(row.identifier ?? row.id ?? ''),
    ...typeof row.id === 'string' ? { id: row.id } : {},
    title: String(row.title ?? ''),
    status: String(row.status ?? ''),
    ...typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {},
    ...typeof row.ticketId === 'string' ? { ticketId: row.ticketId } : {},
    ...typeof row.workerId === 'string' ? { workerId: row.workerId } : {},
    blocksIds: Array.isArray(row.blocksIds) ? row.blocksIds.map(String) : [],
    blockedByIds: Array.isArray(row.blockedByIds) ? row.blockedByIds.map(String) : [],
    ...typeof row.sequenceIndex === 'number' ? { sequenceIndex: row.sequenceIndex } : {},
  }))
  const sequence = Array.isArray(body.sequence) ? body.sequence.map(String) : undefined
  // The host's own answer decides the provenance; an older host that sends neither is `none`, which is the honest
  // reading of a route that never mentioned edges.
  const edgeSource = body.edgeSource === 'rounds' || body.edgeSource === 'taskboard' || body.edgeSource === 'none'
    ? body.edgeSource : 'none'
  return { tasks, hasEdges: tasks.some(task => task.blocksIds.length > 0 || task.blockedByIds.length > 0),
    source: 'router', order: body.order === 'rounds' ? 'rounds' : 'status',
    ...sequence === undefined ? {} : { sequence }, edgeSource }
}

/**
 * Read the board's tasks across every project, with their real `blocks` edges.
 *
 * The fallback for a host whose Router route is absent: a profile that mounted the Taskboard before this plugin learned
 * to own its board still shows the work. A project that fails to answer is skipped rather than failing the whole list,
 * so one broken board does not hide the others' work; but it is named in `unreadable`, so the list never claims to be
 * complete when it is only partial.
 * @returns the merged rows in status order (the caller orders by edges), with what the read could not cover.
 */
export async function loadBoardRailTasks(): Promise<RailResult> {
  let board: Snapshot
  try { board = await rpc<Snapshot>('snapshot', {}) }
  catch (failure) { return { tasks: [], error: failure instanceof Error ? failure.message : String(failure), hasEdges: false } }
  const projects = board.projects ?? []
  const keys = new Map(projects.map(project => [project.id, label(project)]))
  const unreadable: string[] = []
  const truncated: string[] = []
  const rows: Row[] = []
  // The first snapshot already answered one project (the board's default), so only the rest need asking.
  const first = projects[0]
  const others = projects.filter(project => project.id !== first?.id)
  if (first !== undefined) {
    if (board.tasks === undefined) unreadable.push(label(first))
    else {
      rows.push(...board.tasks)
      if (board.tasksTruncated === true) truncated.push(label(first))
    }
  }
  const answers = await Promise.all(others.map(async project => {
    try { return { project, snapshot: await rpc<Snapshot>('snapshot', { projectId: project.id }) } }
    catch { return { project } }
  }))
  for (const answer of answers) {
    if (answer.snapshot === undefined) { unreadable.push(label(answer.project)); continue }
    rows.push(...answer.snapshot.tasks ?? [])
    if (answer.snapshot.tasksTruncated === true) truncated.push(label(answer.project))
  }

  const seen = new Set<string>()
  const base: RailTask[] = []
  for (const row of rows) {
    const status = row.status ?? ''
    if (RANK[status] === undefined) continue
    const identifier = row.identifier ?? row.id
    if (identifier === undefined || seen.has(identifier)) continue
    seen.add(identifier)
    const project = row.projectId === undefined ? undefined : keys.get(row.projectId)
    base.push({ identifier, ...row.id === undefined ? {} : { id: row.id }, title: row.title ?? '', status,
      ...project === undefined ? {} : { project }, ...row.priority === undefined ? {} : { priority: row.priority },
      blocksIds: [], blockedByIds: [] })
  }

  // Only open rows carry edges that matter: a finished row's dependencies are historical, and asking about every row
  // would multiply the calls by nothing useful.
  const open = base.filter(task => task.status !== 'done' && task.status !== 'canceled' && task.id !== undefined)
  const relationsUnread: string[] = []
  const edges = new Map<string, { blocks: string[]; blockedBy: string[] }>()
  await Promise.all(open.map(async task => {
    try {
      const detail = await rpc<Detail>('task.detail', { taskId: task.id })
      const relations = detail.relations ?? detail.task?.relations ?? []
      const entry = { blocks: [] as string[], blockedBy: [] as string[] }
      for (const relation of relations) {
        if (relation.kind !== 'blocks') continue
        // `sourceTaskId` blocks `targetTaskId`: the source must finish first, so the target waits on it.
        if (relation.sourceTaskId === task.id && relation.targetTaskId !== undefined) entry.blocks.push(relation.targetTaskId)
        else if (relation.targetTaskId === task.id && relation.sourceTaskId !== undefined) entry.blockedBy.push(relation.sourceTaskId)
      }
      edges.set(task.id!, entry)
    } catch { relationsUnread.push(task.identifier) }
  }))
  // An edge is stored once, on whichever row declares it: the board does not mirror `A blocks B` onto `B`. Reading only
  // that row's own answer would leave B looking like it waits on nothing, which would put it ahead of the step that gates
  // it. So every collected edge is mirrored onto the other end before the caller orders anything.
  for (const [id, edge] of edges) {
    for (const target of edge.blocks) {
      const other = edges.get(target)
      if (other !== undefined && !other.blockedBy.includes(id)) other.blockedBy.push(id)
    }
    for (const source of edge.blockedBy) {
      const other = edges.get(source)
      if (other !== undefined && !other.blocks.includes(id)) other.blocks.push(id)
    }
  }
  const tasks = base.map(task => {
    const edge = task.id === undefined ? undefined : edges.get(task.id)
    return edge === undefined ? task : { ...task, blocksIds: edge.blocks, blockedByIds: edge.blockedBy }
  })
  const hasEdges = tasks.some(task => task.blocksIds.length > 0 || task.blockedByIds.length > 0)
  tasks.sort((left, right) => (RANK[left.status] ?? 9) - (RANK[right.status] ?? 9)
    || left.identifier.localeCompare(right.identifier))
  return { tasks, projects: projects.length, hasEdges, source: 'taskboard' as const,
    edgeSource: hasEdges ? 'taskboard' as const : 'none' as const,
    ...unreadable.length === 0 ? {} : { unreadable },
    ...truncated.length === 0 ? {} : { truncated },
    ...relationsUnread.length === 0 ? {} : { relationsUnread } }
}

/**
 * Read the work the Router is driving.
 *
 * The Router owns its board, so its own contract answers first and needs no Taskboard. The board read is a bounded
 * fallback for a host whose Router route is missing (an older build) or momentarily unavailable; when it too fails, the
 * failure is reported instead of an empty track, because an empty track reads as "nothing is open".
 * @returns the rows, and which source and sequence authority produced them.
 */
/**
 * Whether a mounted board's answer belongs **beside** the Router's, and as what.
 *
 * Only the degenerate case gets one: the Router answered, said nothing about what precedes what, and named no round —
 * so the pane has no axis at all. When a board holds real edges, that is a fact the operator would otherwise never
 * learn from this pane, and stating it is not the same as using it. A read with a sequence says everything the pane
 * can honestly draw, so a second source is not mentioned at all.
 * @param router - the answer that was used.
 * @param board - a board read made only to compare.
 * @returns what to report beside the answer, or undefined when there is nothing to say.
 */
export function besideOf(router: RailResult, board: RailResult): RailResult['beside'] | undefined {
  if ((router.edgeSource ?? 'none') !== 'none' || router.sequence !== undefined) return undefined
  if (board.error !== undefined || board.tasks.length === 0) return undefined
  const edges = board.tasks.reduce((total, task) => total + task.blocksIds.length, 0)
  return edges === 0 ? undefined : { source: 'taskboard', rows: board.tasks.length, edges }
}

export async function loadRailTasks(): Promise<RailResult> {
  try {
    const router = await loadRouterRailTasks()
    // One extra board read, and only where the Router's own answer has no axis to show: cheaper than merging two id
    // spaces, and it never changes a row or an edge the Router published.
    if ((router.edgeSource ?? 'none') === 'none' && router.sequence === undefined) {
      const board = await loadBoardRailTasks().catch((): undefined => undefined)
      const beside = board === undefined ? undefined : besideOf(router, board)
      if (beside !== undefined) return { ...router, beside }
    }
    return router
  }
  catch (routerFailure) {
    try {
      const fallback = await loadBoardRailTasks()
      // A board that answered at all is the better answer; one that answered nothing keeps the Router's own error.
      return fallback.error === undefined || fallback.tasks.length > 0 ? fallback
        : { ...fallback, error: `${routerFailure instanceof Error ? routerFailure.message : String(routerFailure)}; ${fallback.error}` }
    } catch (boardFailure) {
      return { tasks: [], hasEdges: false,
        error: `${routerFailure instanceof Error ? routerFailure.message : String(routerFailure)}; ${boardFailure instanceof Error ? boardFailure.message : String(boardFailure)}` }
    }
  }
}