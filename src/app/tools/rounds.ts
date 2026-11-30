/**
 * `orchestrator_round`: one multiplexed tool for the Router's multi-round runs.
 *
 * It only moves the durable iterator in `src/app/round-iterator.ts`; it never sends a worker a message, cancels a turn or
 * touches a session. `action=open` declares a goal and its ordered rounds (each with acceptance conditions); `start` returns
 * the next round's conditions and binds the worker session doing it; `judge` records a named verdict; `session_ended`
 * reports that a round's session finished without a passing verdict; `finish` resumes or blocks; `status` reads it.
 *
 * Completion is not acceptance: a failed verdict or an ended session leaves the round unadvanced and returns the directive
 * naming the unmet conditions, which the Router must resolve. The tool takes one `params` JSON object instead of a dozen
 * modelled properties on purpose: the orchestrator has a hard prompt+tools character budget, and a flat field set would cost
 * more than the budget allows for a mechanism this size. A malformed `params` or refused call is answered as `refused`,
 * never a thrown turn.
 * @module dsh-superagent/src/app/tools/rounds
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { key, type RoundSpec, type RoundVerdict, summary } from '../../core/index.ts'
import type { Store } from '../store.ts'
import { RoundIteratorRun } from '../round-iterator.ts'
import { tool, type Tool } from './tool.ts'

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** action-specific arguments, carried as JSON so the tool's own schema stays small under the orchestrator budget. */
type Params = { run?: unknown; round?: unknown; judge?: unknown; results?: unknown; session?: unknown; request_id?: unknown; goal?: unknown; rounds?: unknown; verdict_action?: unknown; reason?: unknown }
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value : undefined

/** Build the Router's round tool. `agent` scopes a run id to the Router conversation that opened it. */
export function roundTools(store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>, agent: Agent): Tool[] {
  return [tool({
    name: 'orchestrator_round',
    description: 'Drive a multi-round run: action open|start|judge|session_ended|finish|status with a params JSON. Advances only on a passing verdict, never because a session ended.',
    schema: z.object({ op: z.enum(['open', 'start', 'judge', 'session_ended', 'finish', 'status']), params: z.string().optional() }).strict(),
    execute: async ({ op, params }) => {
      let p: Params = {}
      if (params !== undefined && params.trim() !== '') {
        try { const parsed: unknown = JSON.parse(params); if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { refused: 'params must be a JSON object' }; p = parsed as Params }
        catch { return { refused: 'params must be valid JSON' } }
      }
      const run = text(p.run)
      try {
        switch (op) {
          case 'open': {
            const requestId = text(p.request_id), goal = text(p.goal)
            if (!requestId || !goal || !Array.isArray(p.rounds)) return { refused: 'open needs request_id, goal and rounds in params' }
            const id = key('round-run', agent.id, requestId)
            const opened = new RoundIteratorRun(store, id).open(goal, p.rounds as RoundSpec[], key('round-gen', agent.id, requestId))
            return { run: id, replayed: opened.replayed, status: summary(opened.state) }
          }
          case 'start': {
            if (!run) return { refused: 'start needs params.run' }
            const started = new RoundIteratorRun(store, run).start(text(p.session))
            return { round: started.round, status: summary(started.state) }
          }
          case 'judge': {
            if (!run || !text(p.round) || (p.judge !== 'verifier' && p.judge !== 'router')) return { refused: 'judge needs run, round and judge in params' }
            const runner = new RoundIteratorRun(store, run)
            const state = runner.snapshot()
            if (state === undefined) return { refused: `unknown run: ${run}` }
            const verdict: RoundVerdict = { round: text(p.round)!, generation: state.generation, revision: state.revision,
              judge: p.judge, results: Array.isArray(p.results) ? p.results as RoundVerdict['results'] : [], at: new Date().toISOString() }
            const judged = runner.judge(verdict)
            return { accepted: judged.accepted, unmet: judged.unmet,
              ...(judged.notice === undefined ? {} : { directive: judged.notice.text }), status: summary(judged.state) }
          }
          case 'session_ended': {
            if (!run || !text(p.round)) return { refused: 'session_ended needs run and round in params' }
            const ended = new RoundIteratorRun(store, run).sessionEnded(text(p.round)!, text(p.session))
            return { outcome: ended.outcome, ...(ended.notice === undefined ? {} : { directive: ended.notice.text }), status: summary(ended.state) }
          }
          case 'finish': {
            if (!run || (p.verdict_action !== 'resume' && p.verdict_action !== 'block')) return { refused: 'finish needs run and verdict_action in params' }
            const runner = new RoundIteratorRun(store, run)
            const out = p.verdict_action === 'resume' ? runner.resume() : runner.block(text(p.reason) ?? '')
            return { round: out.round, status: summary(out.state) }
          }
          default: {
            if (!run) return { refused: 'status needs params.run' }
            const status = new RoundIteratorRun(store, run).status()
            return status === undefined ? { refused: `unknown run: ${run}` } : { run, status }
          }
        }
      } catch (error) { return { run, refused: message(error) } }
    },
  })]
}
