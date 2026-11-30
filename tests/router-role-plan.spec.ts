import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_ROLE_CARDS } from '../src/app/role-cards.ts'
import { Store } from '../src/app/store.ts'
import { ROLE_CARDS, RouterRolePlan, routerRolePlanKey, type RouterHandoff, type RouterPlanState, type PlanRevision } from '../src/app/router-role-plan.ts'

let directory: string
const opened: Store[] = []
const open = (file = 'state.sqlite') => { const store = new Store(join(directory, file)); opened.push(store); return store }
const token = (plan: RouterRolePlan): PlanRevision => { const state = plan.snapshot()!; return { generation: state.generation, revision: state.revision } }
const complete = (plan: RouterRolePlan, round: 'T0' | 'T1' | 'T2' | 'T3' | 'T4') => {
  const state = plan.rounds().find(item => item.round === round)!
  return plan.updateRound(round, 'completed', token(plan), { inputTokens: 1, toolCalls: 1, outputTokens: 1 },
    state.acceptance.map(criterion => ({ criterion, evidence: `test observation: ${criterion}` })))
}
const handoff = (overrides: Partial<RouterHandoff> = {}): RouterHandoff => ({
  version: 1, taskId: 'task-1', generation: 'g1', from: 'router', to: 'scout-planner', round: 'T0', status: 'ready',
  inputs: ['user request'], outputs: ['task-contract'], acceptance: ['bounded dispatch'], createdAt: '2026-11-30T00:00:00.000Z', ...overrides,
})

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'router-plan-test-')) })
afterEach(() => {
  for (const store of opened.splice(0)) { try { store.close() } catch { /* explicitly closed for restart test */ } }
  const target = resolve(directory)
  if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1)!.startsWith('router-plan-test-')) throw new Error('unsafe cleanup target')
  rmSync(target, { recursive: true, force: true })
})

describe('durable Router role round plan', () => {
  it('uses the single shared catalog and does not persist its own cards', () => {
    const store = open(); const plan = new RouterRolePlan(store, 'router')
    expect(ROLE_CARDS).toBe(DEFAULT_ROLE_CARDS)
    expect(plan.cards()).toBe(DEFAULT_ROLE_CARDS)
    expect(plan.cardForTask('inspect and plan change').id).toBe('scout-planner')
    expect(plan.cardForTask('verify tests').id).toBe('verifier')
    expect(plan.cardForTask('fix scoped change').id).toBe('implementer')
    expect(plan.snapshot()).toBeUndefined()
    expect(() => plan.updateRound('T0', 'active', { generation: 'g1', revision: 1 })).toThrow('not initialized')
    expect(store.keys('router-role-plan:')).toEqual([])
  })

  it('persists across real SQLite close/reopen and isolates router ids', () => {
    const store = open(); const plan = new RouterRolePlan(store, 'router:a')
    plan.initialize('g1'); plan.updateRound('T0', 'active', token(plan))
    plan.saveHandoff(handoff(), token(plan))
    const saved = plan.snapshot(); store.close()
    const recovered = new RouterRolePlan(open(), 'router:a')
    expect(recovered.snapshot()).toEqual(saved)
    expect(recovered.handoff('task-1')).toEqual(handoff())
    expect(new RouterRolePlan(open('other.sqlite'), 'router:a').snapshot()).toBeUndefined()
    expect(new RouterRolePlan(open(), 'router%3Aa').snapshot()).toBeUndefined()
    const copy = recovered.snapshot()!; copy.rounds[0]!.usage.toolCalls = 99
    expect(recovered.snapshot()).toEqual(saved)
  })

  it('rejects stale revisions from independently constructed clients without changing state', () => {
    const store = open(); const first = new RouterRolePlan(store, 'r'); const second = new RouterRolePlan(open(), 'r')
    first.initialize('g1'); const old = token(second)
    first.updateRound('T0', 'active', old)
    const saved = first.snapshot()
    expect(() => second.saveHandoff(handoff(), old)).toThrow('stale plan revision')
    expect(first.snapshot()).toEqual(saved)
    expect(() => first.saveHandoff(handoff(), undefined as unknown as PlanRevision)).toThrow()
    expect(first.snapshot()).toEqual(saved)
  })

  it('requires fresh generations, monotonic revisions and rejects retired work explicitly', () => {
    const plan = new RouterRolePlan(open(), 'r'); plan.initialize('g1')
    const old = token(plan); plan.initialize('g2', old.revision)
    expect(plan.snapshot()).toMatchObject({ generation: 'g2', revision: 2, retiredGenerations: ['g1'] })
    expect(() => plan.updateRound('T0', 'active', { ...old, revision: 2 })).toThrow('stale plan generation')
    expect(() => plan.initialize('g1', 2)).toThrow('generation already used')
    expect(() => plan.initialize('g2', 2)).toThrow('generation already used')
    expect(() => plan.initialize('g3', 1)).toThrow('stale plan revision')
    plan.updateRound('T0', 'active', token(plan))
    expect(() => plan.saveHandoff(handoff(), token(plan))).toThrow('stale handoff generation')
  })

  it('enforces T0-T4 prerequisites, transitions, and per-criterion completion evidence', () => {
    const plan = new RouterRolePlan(open(), 'r'); plan.initialize('g1')
    expect(() => plan.updateRound('T1', 'active', token(plan))).toThrow('prerequisite')
    expect(() => plan.updateRound('T0', 'completed', token(plan))).toThrow('invalid round transition')
    for (const id of ['T0', 'T1', 'T2', 'T3', 'T4'] as const) {
      plan.updateRound(id, 'active', token(plan))
      const before = plan.snapshot()
      expect(() => plan.updateRound(id, 'completed', token(plan))).toThrow('acceptance evidence')
      expect(plan.snapshot()).toEqual(before)
      complete(plan, id)
      expect(() => plan.updateRound(id, 'active', token(plan))).toThrow('invalid round transition')
    }
    expect(plan.rounds().every(item => item.status === 'completed')).toBe(true)
  })

  it('enforces all usage dimensions and bounded retries without resetting spent usage', () => {
    const plan = new RouterRolePlan(open(), 'r'); plan.initialize('g1'); plan.updateRound('T0', 'active', token(plan))
    const budget = plan.rounds()[0]!.budget
    for (const dimension of ['inputTokens', 'toolCalls', 'outputTokens'] as const) {
      expect(() => plan.updateRound('T0', 'blocked', token(plan), { inputTokens: 0, toolCalls: 0, outputTokens: 0, [dimension]: budget[dimension] + 1 })).toThrow('budget exceeded')
    }
    expect(() => plan.updateRound('T0', 'blocked', token(plan), { inputTokens: -1, toolCalls: 0, outputTokens: 0 })).toThrow()
    plan.updateRound('T0', 'blocked', token(plan), { inputTokens: 2, toolCalls: 1, outputTokens: 3 })
    plan.updateRound('T0', 'active', token(plan))
    expect(plan.rounds()[0]).toMatchObject({ attempts: 2, usage: { inputTokens: 2, toolCalls: 1, outputTokens: 3 } })
    plan.updateRound('T0', 'blocked', token(plan))
    expect(() => plan.updateRound('T0', 'active', token(plan))).toThrow('attempt budget exceeded')
  })

  it('validates handoff shape, role edge, required artifacts, phase and immutability', () => {
    const plan = new RouterRolePlan(open(), 'r'); plan.initialize('g1')
    expect(() => plan.saveHandoff(handoff(), token(plan))).toThrow('not started')
    plan.updateRound('T0', 'active', token(plan))
    for (const invalid of [handoff({ to: 'implementer' }), handoff({ outputs: [] }), handoff({ inputs: [] }), handoff({ createdAt: 'yesterday' }), handoff({ from: 'implementer', to: 'verifier' })]) {
      const before = plan.snapshot()
      expect(() => plan.saveHandoff(invalid, token(plan))).toThrow()
      expect(plan.snapshot()).toEqual(before)
    }
    plan.saveHandoff(handoff(), token(plan))
    expect(() => plan.saveHandoff(handoff(), token(plan))).toThrow('already saved')
    plan.saveHandoff(handoff({ taskId: 'blocked-task', status: 'blocked', outputs: [] }), token(plan))
    complete(plan, 'T0')
    expect(() => plan.saveHandoff(handoff({ taskId: 'late-task' }), token(plan))).toThrow('active round')
  })

  it('rejects malformed stored state instead of silently replacing it', () => {
    const store = open(); const plan = new RouterRolePlan(store, 'r'); plan.initialize('g1')
    const valid = plan.snapshot()!
    const invalid: unknown[] = [ { ...valid, version: 2 }, { ...valid, extra: true }, { ...valid, rounds: valid.rounds.slice(1) },
      { ...valid, rounds: valid.rounds.map((r, i) => i ? r : { ...r, roles: ['integrator'] }) },
      { ...valid, revision: NaN }, { ...valid, retiredGenerations: ['g1'] } ]
    for (const value of invalid) {
      store.set(routerRolePlanKey('r'), value as RouterPlanState)
      expect(() => plan.snapshot()).toThrow()
      expect(() => plan.initialize('g2', 1)).toThrow()
    }
  })

  it('does not allow saveRounds to bypass transitions, usage or the fixed plan contract', () => {
    const plan = new RouterRolePlan(open(), 'r'); plan.initialize('g1')
    let copy = plan.rounds(); copy[0]!.budget.toolCalls++
    expect(() => plan.saveRounds(copy, token(plan))).toThrow('contract mismatch')
    copy = plan.rounds(); copy[0]!.status = 'blocked'; copy[0]!.attempts = 1; copy[0]!.updatedAt = new Date().toISOString()
    expect(() => plan.saveRounds(copy, token(plan))).toThrow('invalid round transition')
    plan.updateRound('T0', 'active', token(plan))
    plan.updateRound('T0', 'blocked', token(plan), { inputTokens: 1, toolCalls: 1, outputTokens: 1 })
    copy = plan.rounds(); copy[0]!.status = 'active'; copy[0]!.attempts++; copy[0]!.usage.toolCalls = 0
    expect(() => plan.saveRounds(copy, token(plan))).toThrow('usage cannot decrease')
    expect(() => plan.saveRounds(plan.rounds(), token(plan))).toThrow('exactly one')
  })
})
