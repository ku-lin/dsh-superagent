/**
 * The Router's own task board.
 *
 * The workbench used to read only another plugin's Taskboard store, so a profile without that plugin showed
 * "no Taskboard database" and the Router's own published work was invisible. This module makes the Router the
 * authoritative owner: every task it publishes or updates is persisted here, `GET tasks` always reads it, and a
 * mounted Taskboard is an optional enrichment rather than a prerequisite.
 *
 * The table is local to this plugin's Store and written only through `upsert*`, so a repeated publish is idempotent
 * (same id, updated fields) and every committed write announces the `tasks` topic.
 */
import type { Store } from './store.ts'
import { randomUUID } from 'node:crypto'
import type { Ticket } from '../core/index.ts'
import { taskPriority, taskStatus, type TaskPriority, type TaskStatus } from './task-status.ts'
import type { RailTaskView, RailView, RoundRef, TaskEntry, TaskProjectEntry, TasksView, TaskboardReader } from './tasks.ts'
import { groupByProject, latestOf, orderGroups, startsCollapsed, type IterationTask } from './task-iteration.ts'

export type RouterTaskSource = 'worker' | 'ticket' | 'manual'
export interface RouterTask {
  id: string
  identifier: string
  title: string
  status: TaskStatus
  priority: TaskPriority
  source: RouterTaskSource
  createdAt: string
  updatedAt: string
  sessionId?: string
  /** Why this row is blocked, when the module gate (or a failure path) recorded a reason; survives a restart. */
  blockedReason?: string
  ticketId?: string
  workerId?: string
  /** The project this row is filed under (`managed_router.project_id`); never a Workspace. */
  projectId?: string
  /**
   * The row is bound to a conversation this host cannot currently read (a resolve that failed, a host still starting).
   * Such a row keeps the status it was stored with and says so, rather than being guessed into "in progress".
   */
  stateUnknown?: true
}

interface Row {
  id: string; identifier: string; title: string; status: string; priority: string; source: string
  created_at: string; updated_at: string; session_id: string | null; ticket_id: string | null; worker_id: string | null
  project_id: string | null; blocked_reason: string | null
}

export interface WorkerTaskInput {
  workerId: string
  title: string
  sessionId?: string | undefined
  status?: TaskStatus | undefined
  /** Recorded when a gate or a failure refuses the work, so the reason outlives the process. */
  blockedReason?: string | undefined
  /** The project the publishing Router is bound to, so the row is filed under a project rather than a Workspace. */
  projectId?: string | undefined
}

const RANK: Record<TaskStatus, number> = {
  in_progress: 0, blocked: 1, in_review: 2, todo: 3, backlog: 4, done: 5, canceled: 6,
}
const iso = (ms = Date.now()): string => new Date(ms).toISOString()
/** A short, stable identifier for a task the Router created itself. */
const identifierOf = (id: string): string => `T-${id.slice(id.indexOf(':') + 1).replace(/-/g, '').slice(0, 8).toUpperCase()}`

/** The status a ticket currently reads as, from its own lifecycle. */
export function ticketTaskStatus(ticket: Ticket): TaskStatus {
  if (ticket.ended !== undefined) return ticket.ended.outcome === 'completed' || ticket.ended.outcome === 'merged' ? 'done' : 'canceled'
  if (ticket.attention !== undefined) return 'blocked'
  const last = ticket.assignments.at(-1)
  if (last?.state === 'running') return 'in_progress'
  if (last?.state === 'pending') return 'todo'
  return 'backlog'
}

/** What the host knows about a row's conversation right now. `unknown` means the question could not be answered. */
export type SessionLiveness = 'running' | 'idle' | 'missing' | 'unknown'

/** The durable Router-owned task rows. */
export class RouterTasks {
  /** Sessions whose last probe failed; kept apart from stored status, which is not overwritten by a guess. */
  private readonly unreadable = new Set<string>()

  constructor(private readonly store: Pick<Store, 'db' | 'atomic'>, private readonly onChange: () => void = () => {},
    /** Where the truth about a bound conversation lives. Absent in tests and in a plain store; then rows keep their
     *  stored status and no row is marked unreadable. */
    private readonly liveness?: ((sessionId: string) => SessionLiveness) | undefined) {
    store.atomic(() => store.db.exec(`
      CREATE TABLE IF NOT EXISTS router_task (
        id TEXT PRIMARY KEY, identifier TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'none', source TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        session_id TEXT, ticket_id TEXT, worker_id TEXT, project_id TEXT);
      CREATE INDEX IF NOT EXISTS router_task_session ON router_task(session_id);
      CREATE INDEX IF NOT EXISTS router_task_updated ON router_task(updated_at);`))
    // A database from before the project column keeps every row: the column is added, the table is not rebuilt. The index
    // must be created AFTER that: on an old table `CREATE INDEX ... (project_id)` throws "no such column" before the ALTER
    // has run, which fails the whole plugin mount.
    const columns = store.db.prepare('PRAGMA table_info(router_task)').all() as unknown as { name: string }[]
    if (!columns.some(column => column.name === 'project_id')) {
      store.atomic(() => store.db.exec('ALTER TABLE router_task ADD COLUMN project_id TEXT'))
    }
    store.atomic(() => store.db.exec('CREATE INDEX IF NOT EXISTS router_task_project ON router_task(project_id)'))
    // Schema 12's column, ensured here as well as by the migration: a gate refusal must record why, and a store opened
    // without the migration (a test, a fresh directory) still has to be able to say it.
    if (!columns.some(column => column.name === 'blocked_reason')) {
      store.atomic(() => store.db.exec('ALTER TABLE router_task ADD COLUMN blocked_reason TEXT'))
    }
    store.atomic(() => store.db.exec('CREATE INDEX IF NOT EXISTS router_task_blocked ON router_task(blocked_reason) WHERE blocked_reason IS NOT NULL'))
  }

  /**
   * Bring every row bound to a conversation in line with what that conversation is doing now.
   *
   * A published worker row used to be written `in_progress` once and never revisited, so a task whose conversation had
   * long gone idle still read 进行中 — the board's count was a count of "was created", not of work in flight. The
   * stored status is now reconciled on every read: running → in_progress; idle → todo (only from in_progress, so a
   * delivered or cancelled row is never resurrected); a conversation this host no longer has → done. When the host
   * cannot answer at all, the row keeps its stored status and is marked unreadable rather than guessed.
   *
   * This is also the one-time backfill for rows written before the rule existed: the first read after the upgrade moves
   * every long-idle row to todo and every vanished one to done, with no migration script.
   */
  reconcile(): void {
    if (this.liveness === undefined) return
    const rows = this.store.db.prepare("SELECT id, session_id, status FROM router_task WHERE session_id IS NOT NULL AND source = 'worker'")
      .all() as unknown as { id: string; session_id: string; status: string }[]
    const changes: { id: string; status: TaskStatus }[] = []
    this.unreadable.clear()
    for (const row of rows) {
      const state = this.liveness(row.session_id)
      const current = taskStatus(row.status)
      if (state === 'unknown') {
        // Not a reading either way: never call it running, say the status is unknown instead.
        this.unreadable.add(row.session_id)
        if (current === 'in_progress') changes.push({ id: row.id, status: 'todo' })
        continue
      }
      if (state === 'running') {
        // Only work that was waiting becomes active. `blocked`, `done` and `canceled` are decisions someone made; a
        // live conversation does not undo them, and a blocked row whose worker happens to be moving is still blocked.
        if (current === 'todo' || current === 'backlog') changes.push({ id: row.id, status: 'in_progress' })
        continue
      }
      if (state === 'idle') {
        if (current === 'in_progress') changes.push({ id: row.id, status: 'todo' })
        continue
      }
      // Missing: the conversation is gone, so the work it stood for is over — unless it already ended (or failed).
      if (current !== 'done' && current !== 'canceled' && current !== 'blocked') changes.push({ id: row.id, status: 'done' })
    }
    // A worker row with no conversation can never be running: nothing was ever bound to it, so "in progress" was written
    // once and left there (the live case: a 17-day-old row still counted as 进行中). It is done, not unknown — there is no
    // conversation whose state could be unknown.
    const orphans = this.store.db.prepare("SELECT id FROM router_task WHERE session_id IS NULL AND source = 'worker' AND status = 'in_progress'")
      .all() as unknown as { id: string }[]
    for (const row of orphans) changes.push({ id: row.id, status: 'done' })
    if (changes.length === 0) return
    const now = iso()
    this.store.atomic(() => {
      const update = this.store.db.prepare('UPDATE router_task SET status=?, updated_at=? WHERE id=?')
      for (const change of changes) update.run(change.status, now, change.id)
    })
    this.onChange()
  }

  /** Every row, newest change first. Statuses are reconciled against the conversations before the rows are returned. */
  read(): RouterTask[] {
    this.reconcile()
    return (this.store.db.prepare('SELECT * FROM router_task ORDER BY updated_at DESC').all() as unknown as Row[]).map(row => this.of(row))
  }

  get(id: string): RouterTask | undefined {
    const row = this.store.db.prepare('SELECT * FROM router_task WHERE id=?').get(id) as Row | undefined
    return row === undefined ? undefined : this.of(row)
  }

  /** Read only this project's durable board, without waking workers or rewriting their status. */
  handoff(projectId: string): string {
    const rows = this.store.db.prepare(`SELECT identifier,title,status,session_id,blocked_reason,COUNT(*) OVER() AS total
      FROM router_task WHERE project_id=? AND status NOT IN ('done','canceled')
      ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'in_review' THEN 1 WHEN 'todo' THEN 2 WHEN 'blocked' THEN 4 ELSE 3 END,
        CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, updated_at DESC,id LIMIT 16`).all(projectId)
    const text = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 96)
    const lines = rows.map(row => `${row.identifier} [${row.status}] ${text(row.title)} ${row.session_id ?? ''}${row.blocked_reason ? ` — ${text(row.blocked_reason)}` : ''}`)
    while (lines.join('\n').length > 2400) lines.pop()
    return `Pending tasks (${lines.length}/${Number(rows[0]?.total ?? 0)}; consult the project board for the rest, recheck progress before acting):\n${lines.join('\n')}`
  }

  /** Insert or update one row; the identifier and createdAt of an existing row are kept. Idempotent by `id`. */
  upsert(input: { id: string; title: string; status: TaskStatus; source: RouterTaskSource
    sessionId?: string | undefined; ticketId?: string | undefined; workerId?: string | undefined
    priority?: TaskPriority | undefined; projectId?: string | undefined; blockedReason?: string | undefined }): RouterTask {
    const now = iso()
    const existing = this.get(input.id)
    const identifier = existing?.identifier ?? identifierOf(input.id)
    const createdAt = existing?.createdAt ?? now
    this.store.atomic(() => this.store.db.prepare(`
      INSERT INTO router_task (id, identifier, title, status, priority, source, created_at, updated_at, session_id, ticket_id, worker_id, project_id, blocked_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, status=excluded.status, priority=excluded.priority,
        updated_at=excluded.updated_at, session_id=COALESCE(excluded.session_id, router_task.session_id),
        ticket_id=COALESCE(excluded.ticket_id, router_task.ticket_id), worker_id=COALESCE(excluded.worker_id, router_task.worker_id),
        project_id=COALESCE(excluded.project_id, router_task.project_id), blocked_reason=excluded.blocked_reason`)
      .run(input.id, identifier, input.title, input.status, input.priority ?? 'none', input.source, createdAt, now,
        input.sessionId ?? null, input.ticketId ?? null, input.workerId ?? null, input.projectId ?? null,
        input.blockedReason ?? null))
    this.onChange()
    return this.get(input.id)!
  }

  /**
   * A task the person typed on the workbench.
   *
   * Its id is `manual:<uuid>`, so it can never collide with a published worker or a ticket. It starts with no
   * conversation: a typed task is recorded work, and a conversation is attached only when one is published for it.
   */
  create(input: { title: string; status?: TaskStatus | undefined; projectId?: string | undefined }): RouterTask {
    const id = `manual:${randomUUID()}`
    return this.upsert({ id, title: input.title.trim(), status: input.status ?? 'todo', source: 'manual',
      ...input.projectId === undefined ? {} : { projectId: input.projectId } })
  }

  /** A worker the Router published, keyed by the request key that makes retries idempotent. */
  upsertWorker(input: WorkerTaskInput): RouterTask {
    const original = this.get(`worker:${input.workerId}`)
    if (original && original.workerId !== input.workerId) throw new Error('This worker has been replaced')
    return this.upsert({ id: `worker:${input.workerId}`, title: input.title, status: input.status ?? 'in_progress',
      source: 'worker', sessionId: input.sessionId, workerId: input.workerId, projectId: input.projectId,
      blockedReason: input.blockedReason })
  }

  workerPage(projectId: string, after = '', session?: string, status?: string): RouterTask[] {
    const rows = this.store.db.prepare(`SELECT * FROM router_task WHERE project_id=? AND source='worker'
      AND session_id IS NOT NULL AND worker_id IS NOT NULL AND (? IS NULL OR session_id=?) AND id>?
      AND (? IS NULL OR status=?) ORDER BY id LIMIT 21`)
      .all(projectId, session ?? null, session ?? null, after, status ?? null, status ?? null) as unknown as Row[]
    return rows.map(row => this.of(row))
  }
  workerFor(session: string): RouterTask | undefined {
    const row = this.store.db.prepare("SELECT * FROM router_task WHERE source='worker' AND session_id=?").get(session)
    return row ? this.of(row as unknown as Row) : undefined
  }
  renameWorker(task: RouterTask, title: string): void {
    const result = this.store.db.prepare("UPDATE router_task SET title=?,updated_at=? WHERE id=? AND session_id=? AND source='worker'")
      .run(title, iso(), task.id, task.sessionId!)
    if (!result.changes) throw new Error('Worker changed during rename')
    this.onChange()
  }
  ownsSession(projectId: string | undefined, session: string): boolean {
    return !!this.store.db.prepare("SELECT 1 FROM router_task WHERE source='worker' AND project_id IS ? AND session_id=?")
      .get(projectId ?? null, session)
  }

  replace(task: RouterTask, worker: string, session: string): void {
    const result = this.store.atomic(() => this.store.db.prepare(`UPDATE router_task SET worker_id=?,session_id=?,status='in_progress',
      updated_at=?,blocked_reason=NULL WHERE id=? AND session_id=? AND worker_id=? AND project_id=? AND status='blocked' AND source='worker'`)
      .run(worker, session, iso(), task.id, task.sessionId!, task.workerId!, task.projectId!))
    if (!result.changes) throw new Error('Task changed during worker handoff')
    this.onChange()
  }

  /** A ticket, keyed by its id; its title, status and worker binding follow the ticket's own lifecycle. */
  upsertTicket(ticket: Ticket): RouterTask {
    const sessionId = ticket.assignments.at(-1)?.sessionId
    return this.upsert({ id: `ticket:${ticket.id}`, title: ticket.title, status: ticketTaskStatus(ticket),
      source: 'ticket', ticketId: ticket.id, sessionId })
  }

  /** Keep the task record, not a dead link to a deleted worker. Tickets own their own lifecycle. */
  detachWorker(sessionId: string): void {
    const result = this.store.atomic(() => this.store.db.prepare(`UPDATE router_task SET session_id=NULL,
      status=CASE WHEN status='done' THEN status ELSE 'canceled' END, blocked_reason=NULL, updated_at=?
      WHERE source='worker' AND session_id=?`).run(iso(), sessionId))
    this.unreadable.delete(sessionId)
    if (result.changes) this.onChange()
  }

  /** A message went to a conversation the Router published; mark that task active. Returns false when no row matched. */
  touchSession(sessionId: string, status: TaskStatus = 'in_progress'): boolean {
    const rows = this.store.db.prepare('SELECT id FROM router_task WHERE session_id=?').all(sessionId) as unknown as { id: string }[]
    if (rows.length === 0) return false
    const now = iso()
    this.store.atomic(() => {
      const update = this.store.db.prepare("UPDATE router_task SET status=?, blocked_reason=CASE WHEN ?='blocked' THEN blocked_reason ELSE NULL END, updated_at=? WHERE session_id=?")
      for (const row of rows) update.run(status, status, now, sessionId)
    })
    this.onChange()
    return true
  }

  private of(row: Row): RouterTask {
    const source: RouterTaskSource = row.source === 'ticket' ? 'ticket' : row.source === 'manual' ? 'manual' : 'worker'
    return { id: row.id, identifier: row.identifier, title: row.title, status: taskStatus(row.status),
      priority: taskPriority(row.priority), source,
      createdAt: row.created_at, updatedAt: row.updated_at,
      ...row.session_id === null ? {} : { sessionId: row.session_id },
      // A row whose conversation could not be read says so instead of borrowing a status it does not have.
      ...row.session_id !== null && this.unreadable.has(row.session_id) ? { stateUnknown: true as const } : {},
      ...row.ticket_id === null ? {} : { ticketId: row.ticket_id },
      ...row.worker_id === null ? {} : { workerId: row.worker_id },
      ...row.blocked_reason === null ? {} : { blockedReason: row.blocked_reason },
      ...row.project_id === null ? {} : { projectId: row.project_id } }
  }
}

/** `GET tasks`: the Router's own rows always, plus a mounted Taskboard's rows as an optional enrichment. */
export class TaskBoard {
  constructor(private readonly routerTasks: () => RouterTasks | undefined, private readonly board: TaskboardReader) {}

  /** Drop the optional board's cached snapshots, so the next read sees a committed change. */
  invalidate(): void { this.board.invalidate() }

  read(project?: string): TasksView {
    const at = iso()
    const filter = (project ?? '').trim()
    const own = this.routerTasks()?.read() ?? []
    const board = this.board.read(filter || undefined)
    // The board's own rows name their projects, so a group can show `ARK` instead of an opaque id.
    const labels = new Map(board.projects.map(item => [item.id, item]))
    const rows: IterationTask[] = own.map(task => {
      const label = task.projectId === undefined ? undefined : labels.get(task.projectId)
      return { id: task.id, identifier: task.identifier, title: task.title, status: task.status,
        origin: task.source, updatedAt: task.updatedAt, createdAt: task.createdAt,
        ...task.sessionId === undefined ? {} : { sessionId: task.sessionId },
        ...task.ticketId === undefined ? {} : { ticketId: task.ticketId },
        ...task.workerId === undefined ? {} : { workerId: task.workerId },
        ...task.projectId === undefined ? {} : { projectId: task.projectId },
        ...label === undefined ? {} : { projectKey: label.key, projectName: label.name } }
    })
    // Grouped by project, never by Workspace; the Router's own group is pinned and a project group starts folded.
    const ownGroups: TaskProjectEntry[] = groupByProject(rows).map(group => ({
      id: group.id, key: group.key, name: group.name, collapsed: startsCollapsed({ id: group.id }),
      latestAt: group.latestAt,
      tasks: group.tasks.map(row => {
        const task = own.find(item => item.id === row.id)!
        return this.entry(task)
      }),
    }))
    const boardGroups: TaskProjectEntry[] = !board.available ? [] : board.projects
      .map(item => ({ id: `project:${item.id}`, key: item.key, name: item.name, collapsed: startsCollapsed({ id: `project:${item.id}` }),
        latestAt: latestOf(item.tasks.map(task => ({ updatedAt: task.updatedAt }))),
        tasks: item.tasks.map(task => ({ ...task, source: 'taskboard' as const })) }))
    // One filter over both sources: a key names its project, and `router` names the Router's own group.
    const keep = (entry: TaskProjectEntry): boolean => filter === ''
      || entry.key.toLowerCase() === filter.toLowerCase()
      || (entry.id === 'router' && filter.toLowerCase() === 'router')
      || entry.name.toLowerCase() === filter.toLowerCase()
    // Both authorities can name the same project. Merge once by its stable id before filtering and ordering;
    // looking up an id in the unmerged concatenation would repeat the Router half and hide the board's rows.
    const groups = new Map<string, TaskProjectEntry>()
    for (const entry of [...ownGroups, ...boardGroups]) {
      const previous = groups.get(entry.id)
      if (!previous) { groups.set(entry.id, entry); continue }
      const tasks = [...previous.tasks, ...entry.tasks]
      groups.set(entry.id, { ...previous, tasks, latestAt: latestOf(tasks),
        collapsed: startsCollapsed({ id: entry.id }) })
    }
    const ordered = orderGroups([...groups.values()].filter(keep).map(entry => ({
      id: entry.id, key: entry.key, name: entry.name, latestAt: entry.latestAt ?? '', tasks: [],
    }))).map(group => groups.get(group.id)!)
    return { available: true, detail: board.available ? '' : `Router tasks only${board.detail ? `; ${board.detail}` : ''}`,
      at, projects: ordered }
  }

  /**
   * The right pane's iteration contract. `order` names where the sequence came from: `rounds` when the caller supplied
   * the current run's round ids (matching tasks lead, the rest fall back), otherwise `status`.
   *
   * `relations` is what the caller actually read about who blocks whom (Taskboard's `task.detail.relations`, keyed by
   * identifier). A row it does not name ships empty edges — "this row's relations were not supplied", not a claim that
   * nothing precedes it; deciding whether that read was trustworthy belongs to the reader.
   */
  rail(order: readonly RoundRef[] = [],
    relations?: ReadonlyMap<string, { readonly blocks: readonly string[]; readonly blockedBy: readonly string[] }>): RailView {
    const at = iso()
    // The authority's own sequence, deduplicated by id in the order it was given: it is published verbatim, because it
    // is the only thing that says what precedes what. Rows that it does not name stay unnamed rather than being given a
    // position they do not have.
    const byId = new Map<string, number>()
    for (const round of order) if (!byId.has(round.id)) byId.set(round.id, byId.size)
    // A round's bound Session is how a published task finds its round: the task carries a conversation, and the
    // iterator is what records that this conversation is a round's. A second round binding the same Session would be a
    // mistake upstream, so the first binding wins rather than the last.
    const bySession = new Map<string, number>()
    for (const round of order) {
      if (round.session !== undefined && !bySession.has(round.session)) bySession.set(round.session, byId.get(round.id) ?? 0)
    }
    const sequence = order.length > 0 ? [...byId.keys()] : undefined
    const atOf = (key: string | undefined): number | undefined => (key === undefined ? undefined : byId.get(key))
    const position = (task: RouterTask): number | undefined => atOf(task.id) ?? atOf(task.workerId) ?? atOf(task.ticketId)
      ?? (task.sessionId === undefined ? undefined : bySession.get(task.sessionId))
    const rows = (this.routerTasks()?.read() ?? []).map(task => ({ task, at: position(task) }))
    rows.sort((left, right) => (left.at ?? Number.MAX_SAFE_INTEGER) - (right.at ?? Number.MAX_SAFE_INTEGER)
      || RANK[left.task.status] - RANK[right.task.status] || left.task.identifier.localeCompare(right.task.identifier))
    const tasks: RailTaskView[] = rows.map(({ task, at: index_ }) => ({ id: task.id, identifier: task.identifier, title: task.title,
      status: task.status, source: 'router', ...task.sessionId === undefined ? {} : { sessionId: task.sessionId },
      ...task.ticketId === undefined ? {} : { ticketId: task.ticketId },
      ...task.workerId === undefined ? {} : { workerId: task.workerId },
      ...task.stateUnknown === true ? { stateUnknown: true as const } : {},
      ...task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason },
      // Only what the caller read. A round sequence gates whole rounds, so it still adds no card-to-card edge.
      blocksIds: relations?.get(task.identifier)?.blocks ?? [],
      blockedByIds: relations?.get(task.identifier)?.blockedBy ?? [],
      ...index_ === undefined ? {} : { sequenceIndex: index_ } }))
    return { at, order: sequence === undefined ? 'status' : 'rounds',
      ...sequence === undefined ? {} : { sequence },
      edgeSource: sequence === undefined ? 'none' : 'rounds', tasks }
  }

  private entry(task: RouterTask): TaskEntry {
    return { identifier: task.identifier, title: task.title, status: task.status, priority: task.priority,
      updatedAt: task.updatedAt, createdAt: task.createdAt, id: task.id, source: 'router',
      ...task.sessionId === undefined ? {} : { sessionId: task.sessionId },
      ...task.ticketId === undefined ? {} : { ticketId: task.ticketId },
      ...task.workerId === undefined ? {} : { workerId: task.workerId },
      ...task.stateUnknown === true ? { stateUnknown: true as const } : {},
      ...task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason } }
  }
}
