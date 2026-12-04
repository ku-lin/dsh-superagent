/**
 * End-to-end write path: a real Runtime, a real Store, the real tools and the real domain-event wiring.
 *
 * This is deliberately not a unit test of `RouterTasks`. It drives the same entry points the product uses —
 * `orchestrator_worker_create`, `orchestrator_worker_message`, and the Engine's own ticket transitions — and then
 * reads the management routes the panel reads (`GET tasks`, `GET tasks/rail`). Evidence is written to
 * `.artifacts/router-tasks-e2e.json` so the run can be reviewed without re-running it.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { roundIteratorKey } from '../src/app/round-iterator.ts'

let host: Host
let previousHome: string | undefined
const evidence: Record<string, unknown>[] = []

beforeEach(async () => {
  evidence.length = 0
  host = await startRuntime()
  // Pin the Taskboard lookup to this run's directory: otherwise an operator's real `$DSH_HOME/taskboard.sqlite`
  // would leak in and the "no board" case would silently read it.
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.directory
})
afterEach(async () => {
  await host.stop()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

const record = (step: string, value: unknown) => { evidence.push({ step, value }) }
/** The Router's rows, as the panel's routes read them. */
const rows = () => host.runtime.routerTasks!.read()
const bySession = (sessionId: string) => rows().find(task => task.sessionId === sessionId)
const byTicket = (ticketId: string) => rows().find(task => task.ticketId === ticketId)

it('publishes a worker, marks it active on message, and follows a ticket through its lifecycle', async () => {
  const master = host.runtime.masterId

  // 1. A real orchestrator_worker_create: the published row carries the title and the Session it was sent to.
  const created = await host.runTool(master, 'orchestrator_worker_create', {
    request_id: 'e2e-worker-1', title: 'E2E worker task', directory: host.directory, text: 'Do the thing.' })
  expect(created.refused).toBeUndefined()
  const session = String(created.session)
  const worker = bySession(session)
  record('worker.create', worker)
  expect(worker).toMatchObject({ title: 'E2E worker task', source: 'worker', status: 'in_progress' })
  expect(worker?.identifier).toMatch(/^T-/)

  // 2. A real orchestrator_worker_message: the same row is touched, never duplicated.
  const before = worker!.updatedAt
  await new Promise(resolve => setTimeout(resolve, 10))
  await host.runTool(master, 'orchestrator_worker_message', { session, text: 'Status, please.' })
  const touched = bySession(session)
  record('worker.message', touched)
  expect(rows().filter(task => task.sessionId === session)).toHaveLength(1)
  expect(rows()).toHaveLength(1)
  expect(touched?.status).toBe('in_progress')
  expect(Date.parse(touched!.updatedAt)).toBeGreaterThanOrEqual(Date.parse(before))

  // 3. A real accepted ticket, then the Engine's own transitions.
  const { ticket } = await host.acceptedTicket(feishu('1', 'Fix the parser'))
  record('ticket.created', byTicket(ticket.id))
  expect(byTicket(ticket.id)).toMatchObject({ source: 'ticket' })

  // `Assignments.started` is the Engine's own start path: it emits `assignment.started`, and the row becomes active.
  const engine = host.runtime.engine as unknown as {
    assignments: { started(ticketId: string, assignmentId: string): void }
    tickets: { end(id: string, by: 'executor' | 'human', outcome: string): void; wake(id: string): void }
  }
  const assignmentId = host.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.id
  engine.assignments.started(ticket.id, assignmentId)
  record('assignment.started', byTicket(ticket.id))
  expect(byTicket(ticket.id)?.status).toBe('in_progress')

  // `Tickets.end` is the Engine's own close path: it ends the running assignment and the ticket together.
  // It closes as `executor`, because a ticket a person closed is deliberately not resumable (see `Tickets.wake`).
  engine.tickets.end(ticket.id, 'executor', 'completed')
  record('ticket.ended', byTicket(ticket.id))
  expect(byTicket(ticket.id)?.status).toBe('done')

  // A person's message waiting on an ended ticket resumes it: `ticket.resumed`, status leaves `done`.
  const live = host.runtime.store.tickets.get(ticket.id)!
  const input = { id: `input:${ticket.id}:e2e`, kind: 'trigger' as const, triggerId: 'e2e-trigger',
    at: new Date().toISOString(), human: true as const }
  live.inputs.push(input)
  live.undelivered.push(input.id)
  host.runtime.store.tickets.save(live)
  engine.tickets.wake(ticket.id)
  record('ticket.resumed', byTicket(ticket.id))
  expect(byTicket(ticket.id)?.status).not.toBe('done')

  // Closing it as stopped exercises the other terminal branch.
  host.runtime.engine.stopTicket(ticket.id)
  record('ticket.stopped', byTicket(ticket.id))
  expect(byTicket(ticket.id)?.status).toBe('canceled')

  // 4. The panel's routes: Router rows alone first, then an optional Taskboard merged in with source tags.
  const withoutBoard = (await host.api('GET', 'tasks')).body as {
    available: boolean; detail: string; projects: { key: string; tasks: { source?: string }[] }[] }
  record('tasks.no-board', withoutBoard)
  expect(withoutBoard.available).toBe(true)
  expect(withoutBoard.detail).toContain('Router tasks only')
  expect(withoutBoard.projects.some(project => project.key === 'ROUTER')).toBe(true)

  const db = new DatabaseSync(join(host.directory, 'taskboard.sqlite'))
  try {
    db.exec(`create table projects (id text primary key, key text not null unique, name text not null);
      create table tasks (id text primary key, project_id text not null, identifier text not null unique, title text not null,
        status text not null, priority text not null, archived_at integer, updated_at integer not null);
      insert into projects values ('p1','FIXTURE','fixture');
      insert into tasks values ('t1','p1','FIX-1','board row','todo','none',null,1000);`)
  } finally { db.close() }
  host.runtime.tasks.invalidate()
  const merged = (await host.api('GET', 'tasks')).body as {
    available: boolean; projects: { id: string; key: string; collapsed: boolean; tasks: { source?: string; identifier?: string }[] }[] }
  record('tasks.merged', merged)
  expect(merged.available).toBe(true)
  expect(merged.projects.map(project => project.key)).toEqual(expect.arrayContaining(['ROUTER', 'FIXTURE']))
  expect(merged.projects.find(project => project.key === 'FIXTURE')?.tasks[0]?.source).toBe('taskboard')
  expect(merged.projects.find(project => project.key === 'FIXTURE')?.collapsed).toBe(true)
  const manual = await host.api('POST', 'tasks', { title: 'Router row in the board project', projectId: 'p1' })
  expect(manual.status).toBe(200)
  const sameProject = (await host.api('GET', 'tasks')).body as typeof merged
  record('tasks.same-project', sameProject)
  const fixture = sameProject.projects.filter(project => project.id === 'project:p1')
  expect(fixture).toHaveLength(1)
  expect(fixture[0]?.collapsed).toBe(true)
  expect(fixture[0]?.tasks.map(task => task.source)).toEqual(['router', 'taskboard'])
  expect(fixture[0]?.tasks.map(task => task.identifier)).toContain('FIX-1')

  const rail = (await host.api('GET', 'tasks/rail')).body as {
    order: string; tasks: { id: string; source: string }[] }
  record('tasks.rail', rail)
  expect(rail.order).toBe('status')
  expect(rail.tasks.length).toBeGreaterThan(0)
  expect(rail.tasks.every(task => task.source === 'router')).toBe(true)

  mkdirSync(join(process.cwd(), '.artifacts'), { recursive: true })
  writeFileSync(join(process.cwd(), '.artifacts', 'router-tasks-e2e.json'),
    JSON.stringify({ at: new Date().toISOString(), evidence }, null, 2) + '\n')
})

it('names a task\'s round from the iterator\'s Session binding, over the real route', async () => {
  // The whole wiring, not the unit: a stored run, the Runtime's own `roundOrder`, the route the pane polls, and the
  // sequence it answers with. The run is written under the iterator's real key, in the shape the iterator persists.
  const master = host.runtime.masterId
  const bound = await host.runTool(master, 'orchestrator_worker_create', {
    request_id: 'e2e-bound-1', title: 'Round task', directory: host.directory, text: 'Do it.' })
  expect(bound.refused).toBeUndefined()
  await host.runTool(master, 'orchestrator_worker_create', {
    request_id: 'e2e-loose-1', title: 'Loose task', directory: host.directory, text: 'And this one.' })
  const at = new Date().toISOString()
  const round = (id: string, phase: 'pending' | 'active' | 'passed', session?: string) => ({
    id, title: id, acceptance: [], phase, attempts: 0, maxAttempts: 3, unmet: [], updatedAt: at,
    ...session === undefined ? {} : { session } })
  host.runtime.store.set(roundIteratorKey('run-e2e'), {
    version: 1 as const, runId: 'run-e2e', goal: 'e2e', generation: 'gen-1', revision: 7, retiredGenerations: [],
    rounds: [round('r1', 'passed'), round('r2', 'active', String(bound.session)), round('r3', 'pending')],
    interventions: [] })
  const rail = (await host.api('GET', 'tasks/rail')).body as {
    order: string; sequence?: string[]; edgeSource: string
    tasks: { title: string; sequenceIndex?: number; blocksIds: string[] }[] }
  record('tasks.rail.rounds', rail)
  expect(rail.order).toBe('rounds')
  expect(rail.sequence).toEqual(['r1', 'r2', 'r3'])
  expect(rail.edgeSource).toBe('rounds')
  const row = (title: string) => rail.tasks.find(task => task.title === title)
  // The bound conversation is round 2's, so its task stands in column 2; the one the run never bound stays unnamed.
  expect(row('Round task')?.sequenceIndex).toBe(1)
  expect(row('Loose task')?.sequenceIndex).toBeUndefined()
  // And still no invented card-to-card edges: three columns, gates between them, zero task dependencies.
  expect(rail.tasks.every(task => task.blocksIds.length === 0)).toBe(true)
})

it('exercises task create, message and detail routes without inventing a manual conversation binding', async () => {
  const exchanges: Record<string, unknown>[] = []
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await host.api(method, path, body)
    exchanges.push({ request: { method, path, ...body === undefined ? {} : { body } }, response })
    return response
  }
  try {
    const manual = await call('POST', 'tasks', { title: '  Typed task probe  ', projectId: 'manual-project' })
    expect(manual.status).toBe(200)
    const manualId = encodeURIComponent(String(manual.body.id))
    const unbound = await call('GET', `tasks/${manualId}`)
    expect(unbound.body).not.toHaveProperty('sessionId')
    expect(unbound.body).not.toHaveProperty('link')
    expect((await call('POST', `tasks/${manualId}/message`, { text: 'Do not fabricate a session' })).status).toBe(409)

    const created = await host.runTool(host.runtime.masterId, 'orchestrator_worker_create', {
      request_id: 'task-api-bound-worker', title: 'Bound worker probe', directory: host.directory, text: 'Read the task.' })
    expect(created.refused).toBeUndefined()
    const sessionId = String(created.session)
    const list = await call('GET', 'tasks')
    const groups = list.body.projects as { id: string; collapsed?: boolean; tasks: { id: string; sessionId?: string; source: string }[] }[]
    const row = groups.flatMap(group => group.tasks).find(task => task.sessionId === sessionId && task.source === 'router')!
    expect(row).toBeDefined()
    expect(groups.find(group => group.id === 'project:manual-project')?.collapsed).toBe(true)
    const text = 'A unique task API message probe'
    const sent = await call('POST', `tasks/${encodeURIComponent(row.id)}/message`, { text: `  ${text}  ` })
    expect(sent).toMatchObject({ status: 200, body: { id: row.id, sessionId, delivery: 'queued' } })
    expect(host.deliveries.mock.calls.map(([item]) => item).filter(item => item.sessionId === sessionId && item.text === text))
      .toEqual([expect.objectContaining({ sessionId, text, mode: 'queue' })])
    const detail = await call('GET', `tasks/${encodeURIComponent(row.id)}`)
    expect(detail).toMatchObject({ status: 200, body: { id: row.id, origin: 'worker', sessionId, link: `dsh://session/${sessionId}` } })
  } finally {
    mkdirSync(join(process.cwd(), '.artifacts'), { recursive: true })
    writeFileSync(join(process.cwd(), '.artifacts', 'router-tasks-api-runtime.json'), JSON.stringify({
      at: new Date().toISOString(), scope: 'Real Runtime, SQLite Store, tools and HTTP handler; native Agent/controller/persistence are fixture doubles; no listening Web host',
      limitation: 'Manual tasks have no session binding API. The successful message/link path belongs to a genuinely published worker, not the manual task.',
      exchanges,
    }, null, 2) + '\n')
  }
})