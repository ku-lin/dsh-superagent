import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { key } from '../core/index.ts'
import { family, KV } from '../kv.ts'
import { executionSessionId } from '../executor/dsh.ts'
import type { Store } from './store.ts'
import type { RouterRegistry } from './router-registry.ts'
import type { RouterTasks } from './router-tasks.ts'
import type { Sessions } from './sessions.ts'
import type { MainToolsHost } from './tools/main.ts'
import { workerIsBusy } from './watch-host.ts'
import { listRuns } from './round-iterator.ts'
import { audit } from './control.ts'

type Event = { type: string; seq: number; data?: unknown }
const resumed = family<number, [id: string]>('restart-resumed:')
// A crash can leave an open turn on disk. DSH synthesizes its interrupted end on resolution.
export function interruptedStart(events: readonly Event[], cold = false): number | undefined {
  const start = events.findLast(e => e.type === 'turn/start')
  if (!start || !Number.isSafeInteger(start.seq) || start.seq < 0) return
  const end = events.findLast(e => e.type === 'turn/end')
  if (!end || end.seq < start.seq) return cold ? start.seq : undefined
  const turn = (start.data as { turn?: number } | undefined)?.turn
  if (turn === undefined || turn !== (end.data as { turn?: number } | undefined)?.turn || end.seq <= start.seq) return
  const reason = (end.data as { reason?: { kind?: string; reason?: { kind?: string } } } | undefined)?.reason
  if (reason?.kind !== 'interrupted' && !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) return
  for (let i = events.length - 1; i >= 0 && events[i]!.seq > end.seq; --i) {
    if (['user/message', 'step/start', 'assistant/message', 'tool/call', 'tool/result'].includes(events[i]!.type)) return
  }
  return start.seq
}

interface Host {
  ctx: Context; store: Store; board: RouterTasks; sessions: Sessions; routers: RouterRegistry; master: string
  watch: MainToolsHost['watch']; held(): boolean; retire(id: string): void
}
/** One startup pass. Only unfinished direct tasks are inspected; tickets use the native executor's resume path. */
export async function scanRestart(host: Host) {
  const { ctx, store, board, sessions, routers, master } = host
  const summary = { scanned: 0, resumed: 0, skipped: 0, failed: 0 }
  const skips = { held: 0, busy: 0, otherEnd: 0, duplicate: 0, module: 0 }
  if (host.held()) return summary
  const candidates = store.db.prepare(`SELECT session_id FROM router_task WHERE source='worker' AND session_id IS NOT NULL
    AND status IN ('todo','in_progress') AND worker_id IS NOT NULL ORDER BY updated_at DESC`).all()
  const roles = new Set([master, ...routers.list().map(r => r.sessionId)])
  const ids = new Set([...candidates.map(row => String(row.session_id)), ...roles])
  for (const raw of ids) {
    if (host.held()) break
    const id = raw as SessionId, router = roles.has(id)
    summary.scanned++
    try {
      const task = router ? undefined : board.workerFor(id)
      const owner = task?.projectId ? routers.list().find(r => r.projectId === task.projectId)?.sessionId : master
      const eligible = () => {
        if (host.held() || ctx.workspaceRegistry.archivedSessionIds?.includes(id) || routers.isRetired(id)) return false
        if (router) return id === master || !!routers.projectFor(id)
        if (!task?.workerId || !owner || routers.projectFor(owner) !== task.projectId) return false
        const row = board.get(task.id), state = store.get(KV.sessions.directWorker(task.workerId))
        if (!state?.delivered || state.replacedBy || state.sessionId !== id || row?.sessionId !== id || row.workerId !== task.workerId
          || !['in_progress','todo'].includes(row.status) || row.projectId !== task.projectId || store.tickets.open().some(t => executionSessionId(t) === id)) return false
        const { runs, corrupt } = listRuns(store)
        return !corrupt.length && !runs.some(run => run.rounds.some(r => r.session === id && ['blocked','intervening'].includes(r.phase)))
      }
      if (!eligible()) { skips.held++; continue }
      const live = ctx.agents.get(id)
      if (live && workerIsBusy(ctx, live)) { skips.busy++; continue }
      const events = live?.session.snapshotEvents() ?? (await ctx.sessionController.inspect(id)).events
      const start = interruptedStart(events, !live)
      if (start === undefined) { skips.otherEnd++; continue }
      if (store.get(resumed(id)) === start) { skips.duplicate++; continue }
      if (!eligible()) { skips.held++; continue }
      const workspace = task?.workerId && store.get(KV.sessions.directWorker(task.workerId))?.workspaceId
      if (task && (!workspace || !await sessions.canResumeWorkspace(workspace))) { skips.module++; continue }
      const children = ctx.get('subagents') as { listChildren(id: string): Promise<{ id: string }[]> } | undefined
      if ((await children?.listChildren(id))?.some(child => ctx.agents.get(child.id as SessionId))) { skips.busy++; continue }
      if (!eligible()) { skips.held++; continue }
      const request = key('restart-resume', id, String(start))
      let delivered = false
      await sessions.prompt(id, request,
        'Client restart interrupted your turn. Recheck saved progress and running jobs, then continue only the unfinished authorized goal. Do not repeat completed or uncertain external actions; ask if unsure.',
        'queue', () => {
          const agent = ctx.agents.get(id)
          if (!eligible() || !agent || workerIsBusy(ctx, agent) || store.get(resumed(id)) === start) throw new Error('Recovery held')
          const current = agent.session.snapshotEvents()
          if (interruptedStart(current) !== start) throw new Error('Turn changed since startup scan')
          if (task && owner) {
            host.retire(id)
            host.watch(id, owner, task.title, current.length, { expectsAnswer: true, messageId: sessions.promptedId(request) })
          }
        }, () => { delivered = true })
      if (!delivered) { skips.held++; continue }
      store.set(resumed(id), start)
      if (task) board.touchSession(id)
      summary.resumed++
      audit(store, { action: 'restart.resume', target: id, by: 'tool', ok: true, note: `turn/start seq ${start}` })
    } catch (error) {
      summary.failed++
      audit(store, { action: 'restart.skip', target: id, by: 'tool', ok: false, note: String(error).slice(0, 160) })
    }
  }
  summary.skipped = summary.scanned - summary.resumed - summary.failed
  if (candidates.length || summary.resumed || summary.failed)
    audit(store, { action: 'restart.scan', by: 'tool', ok: !summary.failed, note: JSON.stringify({ ...summary, ...skips }) })
  return summary
}
