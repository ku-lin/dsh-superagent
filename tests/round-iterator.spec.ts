import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Store } from '../src/app/store.ts'
import {
  RoundIteratorRun, listRuns, roundIteratorKey, sessionCompleted, type RoundHost,
} from '../src/app/round-iterator.ts'
import { roundTools } from '../src/app/tools/rounds.ts'
import { createIterator, parseIteratorState, recordVerdict, startRound, type RoundSpec } from '../src/core/round-iterator.ts'

let directory: string
const opened: Store[] = []
const open = (file = 'state.sqlite') => { const store = new Store(join(directory, file)); opened.push(store); return store }

const SPECS: readonly RoundSpec[] = [
  { id: 'R1', title: 'build the thing', acceptance: [{ id: 'compiles', statement: 'TypeScript compiles' }, { id: 'tests', statement: 'focused tests pass' }] },
  { id: 'R2', title: 'ship the thing', acceptance: [{ id: 'reviewed', statement: 'a reviewer approved the diff' }] },
]
const GENERATION = 'g1'
const AT = '2026-11-30T02:00:00.000Z'
const verdict = (overrides: Partial<Parameters<typeof recordVerdict>[1]> = {}): Parameters<typeof recordVerdict>[1] => ({
  round: 'R1', generation: GENERATION, revision: 1, judge: 'verifier',
  results: [{ condition: 'compiles', status: 'pass', evidence: 'tsc exit 0' }, { condition: 'tests', status: 'pass', evidence: 'vitest 42 passed' }],
  at: AT, ...overrides,
})
const passing = (run: RoundIteratorRun, round: string, results: { condition: string; status: 'pass' | 'fail'; evidence: string }[]) => {
  const state = run.snapshot()!
  return run.judge({ round, generation: state.generation, revision: state.revision, judge: 'verifier', results, at: AT })
}

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'round-iterator-test-')) })
afterEach(() => {
  for (const store of opened.splice(0)) { try { store.close() } catch { /* closed explicitly for the reopen test */ } }
  const target = resolve(directory)
  if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1)!.startsWith('round-iterator-test-')) throw new Error('unsafe cleanup target')
  rmSync(target, { recursive: true, force: true })
})

describe('round iterator — core rules', () => {
  it('a session ending is never a pass, and the next round cannot start', () => {
    const run = new RoundIteratorRun(open(), 'run-1')
    run.open('goal', SPECS, GENERATION)
    const started = run.start('worker-a')
    expect(started.round).toMatchObject({ id: 'R1', phase: 'active', attempts: 1, session: 'worker-a' })
    const ended = run.sessionEnded('R1', 'worker-a')
    expect(ended.outcome).toBe('intervening')
    expect(ended.state.rounds[0]).toMatchObject({ phase: 'intervening', unmet: ['compiles', 'tests'] })
    expect(ended.notice?.text).toContain('has NOT been accepted')
    expect(ended.notice?.text).toContain('compiles, tests')
    expect(() => run.start()).toThrow()
  })

  it('passing needs a pass and non-empty evidence for every declared condition', () => {
    const run = new RoundIteratorRun(open(), 'run-1'); run.open('goal', SPECS, GENERATION); run.start('worker-a')
    const partial = passing(run, 'R1', [{ condition: 'compiles', status: 'pass', evidence: 'tsc exit 0' }, { condition: 'tests', status: 'fail', evidence: '2 failed' }])
    expect(partial.accepted).toBe(false)
    expect(partial.unmet).toEqual(['tests'])
    expect(partial.state.rounds[0]!.phase).toBe('intervening')

    const resumed = run.resume()
    expect(resumed.round).toMatchObject({ id: 'R1', phase: 'active', attempts: 2 })
    const accepted = passing(run, 'R1', [{ condition: 'compiles', status: 'pass', evidence: 'tsc exit 0' }, { condition: 'tests', status: 'pass', evidence: 'vitest 42 passed' }])
    expect(accepted.accepted).toBe(true)
    expect(accepted.state.rounds[0]!.phase).toBe('passed')
    expect(run.start().round.id).toBe('R2')

    // A separately keyed run shows that a `pass` with blank evidence is still unmet, not accepted.
    const other = new RoundIteratorRun(open('other.sqlite'), 'run-2'); other.open('goal', SPECS, GENERATION); other.start('worker-a')
    const emptyEvidence = passing(other, 'R1', [{ condition: 'compiles', status: 'pass', evidence: '  ' }, { condition: 'tests', status: 'pass', evidence: 'ok' }])
    expect(emptyEvidence.accepted).toBe(false)
    expect(emptyEvidence.unmet).toEqual(['compiles'])
  })

  it('blocks when the attempt budget is spent instead of looping', () => {
    const run = new RoundIteratorRun(open(), 'run-1'); run.open('goal', SPECS, GENERATION); run.start('worker-a')
    expect(run.sessionEnded('R1', 'worker-a').outcome).toBe('intervening')
    run.resume()
    const second = run.sessionEnded('R1', 'worker-a')
    expect(second.outcome).toBe('blocked')
    expect(second.state.rounds[0]!.phase).toBe('blocked')
    expect(second.notice?.text).toContain('No attempt remains')
    expect(() => run.resume()).toThrow()
  })

  it('rejects a stale verdict and does not change state', () => {
    const store = open(); const run = new RoundIteratorRun(store, 'run-1'); run.open('goal', SPECS, GENERATION); run.start('worker-a')
    const before = run.snapshot()
    expect(() => run.judge({ ...verdict(), revision: 99 })).toThrow('stale verdict revision')
    expect(() => run.judge({ ...verdict(), generation: 'other' })).toThrow('stale verdict generation')
    expect(run.snapshot()).toEqual(before)
  })

  it('persists across SQLite close/reopen and isolates runs', () => {
    const store = open(); const run = new RoundIteratorRun(store, 'run-1'); run.open('goal', SPECS, GENERATION); run.start('worker-a')
    const saved = run.snapshot(); store.close()
    const recovered = new RoundIteratorRun(open(), 'run-1')
    expect(recovered.snapshot()).toEqual(saved)
    expect(new RoundIteratorRun(open(), 'run-2').snapshot()).toBeUndefined()
  })

  it('rejects malformed stored state rather than inventing progress', () => {
    const store = open(); const run = new RoundIteratorRun(store, 'run-1'); run.open('goal', SPECS, GENERATION)
    const valid = run.snapshot()!
    const bad: unknown[] = [{ ...valid, version: 2 }, { ...valid, revision: 0 },
      { ...valid, rounds: valid.rounds.map((round, index) => index === 1 ? { ...round, phase: 'active', attempts: 1 } : round) }]
    for (const value of bad) {
      store.set(roundIteratorKey('run-1'), value as never)
      expect(() => run.snapshot()).toThrow()
    }
  })

  it('open is idempotent per request and refuses different rounds under a used generation', () => {
    const run = new RoundIteratorRun(open(), 'run-1')
    const first = run.open('goal', SPECS, GENERATION)
    const again = run.open('goal', SPECS, GENERATION)
    expect(first.replayed).toBe(false)
    expect(again.replayed).toBe(true)
    expect(again.state.revision).toBe(first.state.revision)
    expect(() => run.open('goal', [SPECS[0]!], GENERATION)).toThrow('different rounds')
  })
})

describe('round iterator — automatic session completion and Router delivery', () => {
  it('sessionCompleted finds the bound active round and delivers the directive once', () => {
    const store = open(); const run = new RoundIteratorRun(store, 'run-1'); run.open('goal', SPECS, GENERATION); run.start('worker-a')
    const notices: { id: string; text: string }[] = []
    const host: RoundHost = { notifyRouter: (id, text) => notices.push({ id, text }), now: () => Date.parse(AT) }
    const emitted = sessionCompleted(store, host, 'worker-a')
    expect(emitted).toHaveLength(1)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.text).toContain('has NOT been accepted')
    expect(run.snapshot()!.rounds[0]!.phase).toBe('intervening')
    // Running it again for the same session finds nothing active, so nothing is re-sent.
    expect(sessionCompleted(store, host, 'worker-a')).toHaveLength(0)
    expect(notices).toHaveLength(1)
  })

  it('a passed round ignores a late session-end', () => {
    const store = open(); const run = new RoundIteratorRun(store, 'run-1'); run.open('goal', SPECS, GENERATION); run.start('worker-a')
    passing(run, 'R1', [{ condition: 'compiles', status: 'pass', evidence: 'ok' }, { condition: 'tests', status: 'pass', evidence: 'ok' }])
    const after = run.sessionEnded('R1', 'worker-a')
    expect(after.outcome).toBe('ignored')
    expect(run.snapshot()!.rounds[0]!.phase).toBe('passed')
  })
})

describe('round iterator — Router tool', () => {
  const agent = { id: 'router-session' } as unknown as Agent
  const controller = () => new AbortController().signal
  const round = async (tools: ReturnType<typeof roundTools>, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const found = tools.find(item => item.name === 'orchestrator_round')!
    const { action, ...rest } = args
    const params = Object.keys(rest).length === 0 ? undefined : JSON.stringify(rest)
    return await found.execute({ op: action, params } as never, controller()) as Record<string, unknown>
  }

  it('drives open → start → judge(fail) → finish(resume) → judge(pass) → next round → session-ended', async () => {
    const tools = roundTools(open(), agent)
    const opened = await round(tools, { action: 'open', request_id: 'req-1', goal: 'ship', rounds: SPECS })
    expect(opened.run).toBeTruthy()
    const run = opened.run as string
    expect(opened.replayed).toBe(false)

    const started = await round(tools, { action: 'start', run, session: 'worker-b' })
    expect((started.round as { id: string }).id).toBe('R1')
    expect((started.round as { acceptance: unknown[] }).acceptance).toHaveLength(2)

    const failed = await round(tools, { action: 'judge', run, round: 'R1', judge: 'verifier',
      results: [{ condition: 'compiles', status: 'fail', evidence: 'tsc error' }, { condition: 'tests', status: 'pass', evidence: 'ok' }] })
    expect(failed.accepted).toBe(false)
    expect(failed.unmet).toEqual(['compiles'])
    expect(String(failed.directive)).toContain('NOT been accepted')

    const resumed = await round(tools, { action: 'finish', run, verdict_action: 'resume' })
    expect((resumed.round as { phase: string }).phase).toBe('active')

    const accepted = await round(tools, { action: 'judge', run, round: 'R1', judge: 'verifier',
      results: [{ condition: 'compiles', status: 'pass', evidence: 'tsc exit 0' }, { condition: 'tests', status: 'pass', evidence: 'ok' }] })
    expect(accepted.accepted).toBe(true)
    expect((accepted.status as { rounds: { phase: string }[] }).rounds[0]!.phase).toBe('passed')

    const second = await round(tools, { action: 'start', run })
    expect((second.round as { id: string }).id).toBe('R2')

    const ended = await round(tools, { action: 'session_ended', run, round: 'R2' })
    expect(ended.outcome).toBe('intervening')

    const status = await round(tools, { action: 'status', run })
    expect((status.status as { rounds: { phase: string }[] }).rounds[1]!.phase).toBe('intervening')
  })

  it('answers a refusal for an unknown run instead of throwing', async () => {
    const tools = roundTools(open(), agent)
    const result = await round(tools, { action: 'status', run: 'nope' })
    expect(result.refused).toContain('unknown run')
  })
})

describe('round iterator — pure core validation', () => {
  it('createIterator freezes conditions and parse rejects a verdict for an undeclared condition', () => {
    const state = createIterator('r', 'g', 'gen', SPECS, AT)
    expect(state.rounds[0]!.phase).toBe('pending')
    const active = startRound(state, AT).state
    expect(() => recordVerdict(active, { round: 'R1', generation: 'gen', revision: active.revision, judge: 'verifier',
      results: [{ condition: 'ghost', status: 'pass', evidence: 'x' }], at: AT }, AT)).toThrow('undeclared condition')
    expect(() => parseIteratorState({ ...state, rounds: [] })).toThrow('non-empty')
  })
})
