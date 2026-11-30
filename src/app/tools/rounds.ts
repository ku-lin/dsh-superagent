/**
 * `orchestrator_round`: one multiplexed tool for the Router's multi-round runs.
 *
 * It only moves the durable iterator in `src/app/round-iterator.ts`; it never sends a worker a message, cancels a turn or
 * touches a session. `action=open` declares a goal and its ordered rounds (each with acceptance conditions); `start` returns
 * the next round's conditions and binds the worker session doing it; `judge` records a named verdict; `session_ended`
 * reports that a round's session finished without a passing verdict; `finish` resumes or blocks; `status` reads it.
 *
 * Completion is not acceptance: a failed verdict or an ended session leaves the round unadvanced and returns the directive
 * naming the unmet conditions, which the Router must resolve. This is one tool rather than six because the orchestrator's
 * prompt+tools surface has a hard character budget; the descriptions stay terse on purpose. A refused call is answered as
 * `refused`, never a thrown turn.
 * @module dsh-superagent/src/app/tools/rounds
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { key, type RoundSpec, type RoundVerdict, summary } from '../../core/index.ts'
import type { Store } from '../store.ts'
import { RoundIteratorRun } from '../round-iterator.ts'
import { tool, type Tool } from './tool.ts'

const Spec = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  acceptance: z.array(z.object({ id: z.string().trim().min(1).max(64), statement: z.string().trim().min(1).max(500) }).strict()).min(1).max(20),
}).strict()
const Result = z.object({ condition: z.string().trim().min(1), status: z.enum(['pass', 'fail']), evidence: z.string().trim() }).strict()
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Build the Router's round tool. `agent` scopes a run id to the Router conversation that opened it. */
export function roundTools(store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>, agent: Agent): Tool[] {
  const runnerFor = (run: string): RoundIteratorRun => new RoundIteratorRun(store, run.trim())
  return [tool({
    name: 'orchestrator_round',
    description: 'Drive a multi-round run: open | start | judge | session_ended | finish | status. A round advances only on a passing judged verdict, never because its session ended.',
    schema: z.object({
      action: z.enum(['open', 'start', 'judge', 'session_ended', 'finish', 'status']),
      request_id: z.string().trim().min(1).max(128).optional(),
      goal: z.string().trim().min(1).max(500).optional(),
      rounds: z.array(Spec).min(1).max(50).optional(),
      run: z.string().trim().min(1).optional(),
      round: z.string().trim().min(1).optional(),
      judge: z.enum(['verifier', 'router']).optional(),
      results: z.array(Result).max(20).optional(),
      session: z.string().trim().min(1).optional(),
      verdict_action: z.enum(['resume', 'block']).optional(),
      reason: z.string().trim().max(500).optional(),
    }).strict(),
    execute: async args => {
      try {
        switch (args.action) {
          case 'open': {
            if (!args.request_id || !args.goal || !args.rounds) return { refused: 'open needs request_id, goal and rounds' }
            const run = key('round-run', agent.id, args.request_id)
            const opened = new RoundIteratorRun(store, run).open(args.goal, args.rounds as RoundSpec[], key('round-gen', agent.id, args.request_id))
            return { run, replayed: opened.replayed, status: summary(opened.state) }
          }
          case 'start': {
            if (!args.run) return { refused: 'start needs run' }
            const started = runnerFor(args.run).start(args.session)
            return { round: started.round, status: summary(started.state) }
          }
          case 'judge': {
            if (!args.run || !args.round || !args.judge) return { refused: 'judge needs run, round and judge' }
            const runner = runnerFor(args.run)
            const state = runner.snapshot()
            if (state === undefined) return { refused: `unknown run: ${args.run}` }
            const verdict: RoundVerdict = { round: args.round, generation: state.generation, revision: state.revision,
              judge: args.judge, results: args.results ?? [], at: new Date().toISOString() }
            const judged = runner.judge(verdict)
            return { accepted: judged.accepted, unmet: judged.unmet,
              ...(judged.notice === undefined ? {} : { directive: judged.notice.text }), status: summary(judged.state) }
          }
          case 'session_ended': {
            if (!args.run || !args.round) return { refused: 'session_ended needs run and round' }
            const ended = runnerFor(args.run).sessionEnded(args.round, args.session)
            return { outcome: ended.outcome, ...(ended.notice === undefined ? {} : { directive: ended.notice.text }), status: summary(ended.state) }
          }
          case 'finish': {
            if (!args.run || !args.verdict_action) return { refused: 'finish needs run and verdict_action' }
            const runner = runnerFor(args.run)
            const out = args.verdict_action === 'resume' ? runner.resume() : runner.block(args.reason ?? '')
            return { round: out.round, status: summary(out.state) }
          }
          default: {
            if (!args.run) return { refused: 'status needs run' }
            const status = runnerFor(args.run).status()
            return status === undefined ? { refused: `unknown run: ${args.run}` } : { run: args.run, status }
          }
        }
      } catch (error) { return { run: args.run, refused: message(error) } }
    },
  })]
}
