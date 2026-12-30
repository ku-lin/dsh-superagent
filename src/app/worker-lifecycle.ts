/** Router-only worker retirement. Candidate discovery never resolves an Agent or reads a log. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { key } from '../core/index.ts'
import { KV } from '../kv.ts'
import { executionSessionId } from '../executor/dsh.ts'
import { audit, type Control } from './control.ts'
import { roleCardById } from './role-cards.ts'
import { listRuns, roundOwner, RoundIteratorRun } from './round-iterator.ts'
import type { RouterRegistry } from './router-registry.ts'
import { parseExport, type RouterSessionHost } from './router-session-host.ts'
import type { RouterTasks } from './router-tasks.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import { backgroundOf, workerIsBusy } from './watch-host.ts'

export type LifecycleInput = { op: 'list' | 'complete' | 'archive' | 'replace' | 'pin' | 'unpin' | 'rename' | 'shelve' | 'restore'; task?: string | undefined; session?: string | undefined; status?: string | undefined;
  after?: string | undefined; handoff?: string | undefined }
interface Host {
  ctx: Context; store: Store; sessions: Sessions; routers: RouterRegistry; board: RouterTasks; io: RouterSessionHost; control: Control
  watch(worker: Agent, title: string, from: number, request: string, replayed: boolean): void
  changed(id: string, shelved: boolean): void
}

export async function manageWorker(host: Host, router: Agent, input: LifecycleInput, signal: AbortSignal) {
  const { ctx, store, sessions, routers, board, io, control } = host
  const identity = routers.list().find(row => row.sessionId === router.id)
  if (!identity || control.stopped) throw new Error('Requires a running project Router')
  const { projectId } = identity
  signal.throwIfAborted()
  const registry = ctx.workspaceRegistry
  const archived = (id: string) => registry.archivedSessionIds?.includes(id as SessionId) ?? false
  const pinned = (id: string) => registry.pinnedSessionIds?.includes(id as SessionId) ?? false
  if (input.op === 'list') {
    const page = board.workerPage(projectId, input.after, input.session, input.status)
    return { candidates: page.slice(0, 20).map(row => ({ task: row.id, session: row.sessionId, title: row.title.slice(0, 120),
      status: row.status, ...(archived(row.sessionId!) && { archived: true }), ...(pinned(row.sessionId!) && { pinned: true }),
      ...(row.id !== `worker:${row.workerId}` && { replaced: true }) })), after: page.length > 20 ? page[19]!.id : null }
  }
  const task = board.get(input.task ?? ''), id = input.session as SessionId
  if (!task || task.source !== 'worker' || !task.workerId || task.projectId !== projectId || !id || task.sessionId !== id
    || routers.protectsSession(id) || (input.op !== 'restore' && !control.canDirect(id))) throw new Error('Exact current project worker and task required')
  const replace = input.op === 'replace', complete = input.op === 'complete'
  if (complete && !['todo', 'in_progress', 'in_review'].includes(task.status)) throw new Error('Only open tasks may be accepted')
  if (replace && (task.status !== 'blocked' || task.id !== `worker:${task.workerId}`)) throw new Error('Replacement requires a blocked, not previously replaced task')
  const record = KV.sessions.directWorker(task.workerId), state = store.get(record)
  if (!state?.delivered || state.sessionId !== id || state.replacedBy) throw new Error('Worker ownership changed')
  const workspace = ctx.workspaceRegistry.get(state.workspaceId as never)
  if (!workspace?.path || !workspace.sessionIds.includes(id)) throw new Error('Original workspace unavailable')
  if (store.tickets.open().some(t => executionSessionId(t) === id)) throw new Error('Active ticket owns this conversation')
  if (input.op !== 'archive' && !replace && !complete) {
    if (input.op === 'rename') {
      const title = input.handoff?.trim()
      if (!title || title.length > 200) throw new Error('Supply a title of 1–200 characters')
      const result = await ctx.sessionController.rename({ sessionId: id, title })
      if (result && 'error' in result) throw new Error('Host refused rename')
      board.renameWorker(task, title)
    } else if (input.op === 'pin') await registry.pinSession(id)
    else if (input.op === 'unpin') await registry.unpinSession(id)
    else if (input.op === 'restore') {
      if (!archived(id)) throw new Error('Not archived')
      await registry.unarchiveSession(id)
    } else {
      const agent = ctx.agents.get(id)
      if (pinned(id) || agent && workerIsBusy(ctx, agent)) throw new Error('Busy or pinned; cannot shelve')
      await registry.archiveSession(id)
    }
    host.changed(id, input.op === 'shelve')
    audit(store, { action: `worker.${input.op}`, target: id, by: 'tool', ok: true })
    return { op: input.op, session: id, ok: true }
  }
  if (!input.handoff?.trim()) throw new Error('Supply a short handoff or retirement reason')
  if (state.roleCardId && roleCardById(state.roleCardId).version !== state.roleCardVersion) throw new Error('Worker role changed')
  const allowed = () => {
    signal.throwIfAborted()
    const current = board.get(task.id)
    if (control.stopped || pinned(id) || routers.projectFor(router.id) !== projectId || current?.sessionId !== id || current.status !== task.status
      || current.workerId !== task.workerId || current.projectId !== projectId || !control.canDirect(id)
      || store.tickets.open().some(ticket => executionSessionId(ticket) === id)) throw new Error('Worker no longer eligible')
    const { runs, corrupt } = listRuns(store)
    if (corrupt.length) throw new Error('Cannot verify round bindings')
    const bindings = runs.flatMap(run => run.rounds.filter(r => r.session === id && r.phase !== 'passed').map(round => ({ run, round })))
    for (const { run, round } of bindings) {
      if (!replace || store.get(roundOwner(run.runId)) !== projectId || !['active', 'intervening'].includes(round.phase)
        || round.attempts >= round.maxAttempts) throw new Error('Unfinished, foreign or exhausted round; do not retire this worker')
    }
    return bindings
  }
  allowed()
  const live = ctx.agents.get(id)
  if (live && workerIsBusy(ctx, live)) throw new Error('Worker is busy')
  const verifyEnd = (events: readonly { type: string; data?: unknown }[]) => {
    const end = events.findLast(e => ['turn/end', 'turn/start', 'user/message', 'step/start'].includes(e.type))
    const reason = (end?.data as { reason?: { kind?: string } } | undefined)?.reason?.kind
    if (end?.type !== 'turn/end' || !(task.status === 'blocked' && reason === 'error' || (complete || task.status === 'done') && reason === 'completed'))
      throw new Error('No matching terminal evidence; idle, canceled or pending is not dead')
  }
  if (!live) verifyEnd((await ctx.sessionController.inspect(id)).events)
  allowed()
  const release = await io.hold(id)
  let successor: string | undefined, sourceId = '', length = 0
  try {
    const held = ctx.agents.get(id)
    if (!held || backgroundOf(ctx, held)) throw new Error('Unknown or busy worker')
    const children = (ctx.get('subagents') as { listChildren(id: string): Promise<{ id: string }[]> } | undefined)
    if ((await children?.listChildren(id))?.some(child => ctx.agents.get(child.id as SessionId))) throw new Error('Worker has live children')
    if (complete) {
      io.assertDrained(id)
      allowed()
      if (backgroundOf(ctx, held)) throw new Error('Worker has background jobs')
      verifyEnd(held.session.snapshotEvents())
      board.touchSession(id, 'done')
      audit(store, { action: 'worker.complete', target: id, by: 'tool', ok: true, note: input.handoff.slice(0, 200) })
      return { task: task.id, session: id, status: 'done' }
    }
    const source = await io.export(id)
    if (!source.complete) throw new Error('Incomplete worker log; keep original')
    const events = parseExport(source.raw)
    verifyEnd(events)
    sourceId = source.sourceId; length = events.length
    const check = () => {
      io.assertDrained(id)
      if (backgroundOf(ctx, held) || held.session.snapshotEvents().length !== length) throw new Error('Worker changed during archive')
      return allowed()
    }
    check()
    routers.archiveWorker(identity, { projectId, sessionId: id, raw: source.raw, sourceId })
    audit(store, { action: `worker.${input.op}.checkpoint`, target: id, by: 'tool', ok: true, note: input.handoff.slice(0, 200) })
    if (replace) {
      const request = key('replace-worker', task.id, id)
      const launched = await sessions.createDirectWorker(router, { request_id: request, directory: workspace.path,
        title: task.title, role_card_id: state.roleCardId,
        text: `Continue ${task.identifier}: ${task.title}\nPrior session ${id} archived in project knowledge. Verify existing work before retrying.\n${input.handoff}` },
      { request, check })
      successor = launched.agent.id
      store.atomic(() => {
        for (const { run, round } of check()) new RoundIteratorRun(store, run.runId).replace(round.id, id, launched.agent.id)
        board.replace(task, request, launched.agent.id)
        store.set(record, { ...state, replacedBy: launched.agent.id })
      })
      host.watch(launched.agent, task.title, launched.from, request, launched.replayed)
    } else check()
  } catch (error) {
    if (successor) return { sourceId, successor, deleted: false, warning: `Check handoff before retry: ${String(error)}` }
    throw error
  } finally { await release() }
  const unchanged = () => {
    const agent = ctx.agents.get(id), current = board.get(task.id)
    return !!agent && !workerIsBusy(ctx, agent) && agent.session.snapshotEvents().length === length && !signal.aborted && !pinned(id)
      && !control.stopped && routers.projectFor(router.id) === projectId && current?.sessionId === (successor ?? id)
      && (successor !== undefined || current.status === task.status) && !store.tickets.open().some(ticket => executionSessionId(ticket) === id)
  }
  try {
    const removed = await control.retireWorker(id, unchanged)
    return { task: task.id, session: id, sourceId, successor, removed }
  } catch (error) { return { task: task.id, session: id, sourceId, successor, deleted: false, warning: String(error) } }
}
