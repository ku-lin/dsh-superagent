import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { composePrompt, defaultPrompts } from '../src/app/prompts.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host, router: string
beforeEach(async () => { h = await startRuntime(); router = h.runtime.masterId })
afterEach(async () => { await h.stop() })
const tasks = () => ['A', 'B', 'C'].map(id => ({ request_id: id, title: id, directory: h.directory, text: `Read ${id}` }))
const create = (task: ReturnType<typeof tasks>[number]) => h.runTool(router, 'orchestrator_worker_create', task)

// Simulate only native session startup latency. Measure real Runtime tool calls and fixture status transitions;
// even sequential create receipts need not wait for any worker to finish.
async function measure(dispatch: () => Promise<unknown>, label: string) {
  const original = h.controller.create.getMockImplementation()!
  let creating = 0, peakCreating = 0, peakRunning = 0
  const starts: number[] = []
  h.controller.create.mockImplementation(async args => {
    peakCreating = Math.max(peakCreating, ++creating)
    try { await delay(35); return await original(args) } finally { creating-- }
  })
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 10) / 10
  h.ctx.on('agent/status', ({ agent, status }) => {
    if (agent.id === router || status !== 'running') return
    starts.push(elapsed())
    peakRunning = Math.max(peakRunning, [...h.agents.values()].filter(a => a.id !== router && a.status === 'running').length)
  })
  await dispatch()
  console.log(JSON.stringify({ label, starts, peakCreating, peakRunning, receiptMs: elapsed() }))
  expect(starts).toHaveLength(3)
  expect(peakRunning).toBe(3)
  return peakCreating
}

it('measures three successive single-create receipts without waiting for completion', async () => {
  expect(await measure(async () => { for (const task of tasks()) await create(task) }, 'single')).toBe(1)
})

type Input = ReturnType<typeof tasks>[number] & { depends_on?: string[]; writes?: string[] }
const batch = (items: Input[] = tasks()) => h.runTool(router, 'orchestrator_worker_batch', { tasks: items }) as
  Promise<{ results: { request_id: string; session: string; replayed: boolean; refused?: string }[] }>

it('recommends batching independent direct work, not dependency chains, injected context or human holds', () => {
  const text = composePrompt(defaultPrompts(), 'orchestrator')
  expect(text).toContain('in parallel by default')
  expect(text).toContain('orchestrator_worker_batch')
  expect(text).toContain('Serialize shared or uncertain writes and dependencies; await required human approval')
  expect(text).toContain('Never batch injected context')
  expect(composePrompt(defaultPrompts(), 'worker')).not.toContain('orchestrator_worker_batch')
})

it('starts three admissions concurrently and returns ordered receipts while all workers are still running', async () => {
  expect(await measure(async () => {
    const { results } = await batch()
    expect(results.map(row => row.request_id)).toEqual(['A', 'B', 'C'])
    expect(new Set(results.map(row => row.session)).size).toBe(3)
    for (const row of results) {
      expect(row).toMatchObject({ delivered: true, replayed: false, link: expect.any(String) })
      expect(h.agents.get(row.session)?.status).toBe('running')
      expect(h.tools.get(row.session)?.has('orchestrator_worker_batch')).not.toBe(true)
    }
  }, 'batch')).toBe(3)
})

it('reuses the same worker across concurrent batch retries and single-create, refusing conflicting reuse only', async () => {
  const [one, two] = await Promise.all([batch(), batch()])
  for (const [i, task] of tasks().entries()) {
    const a = one.results[i]!, b = two.results[i]!
    expect(a.session).toBe(b.session)
    expect([a.replayed, b.replayed].sort()).toEqual([false, true])
    expect(await create(task)).toMatchObject({ session: a.session, replayed: true })
    expect(h.agents.get(a.session)!.followup).toHaveBeenCalledTimes(1)
  }
  const changed = tasks(); changed[1]!.text = 'Different task'
  const { results } = await batch(changed)
  expect(results[1]?.refused).toContain('different task')
  expect(results[0]?.replayed).toBe(true)
  expect(h.runtime.routerTasks!.read().filter(row => row.source === 'worker')).toHaveLength(3)
})

it('rejects duplicate keys before admission and queues excess tasks without delivery', async () => {
  const first = tasks()[0]!
  expect(await batch([first, first])).toMatchObject({ refused: expect.stringContaining('Duplicate') })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 2 } })
  expect(h.deliveries).not.toHaveBeenCalled()
  const { results } = await batch()
  expect(results).toMatchObject([{ stage: 'started' }, { stage: 'started' }, { stage: 'queued', reason: 'capacity', delivered: false }])
  expect(h.deliveries).toHaveBeenCalledTimes(2)
})

it('keeps unassigned workspaces blocked without mounting or preventing the other admissions', async () => {
  const items = tasks()
  items[1]!.directory = join(h.directory, 'unassigned')
  mkdirSync(items[1]!.directory)
  const mount = vi.fn()
  h.ctx.reflect.provide('moduleLayer', {
    states: async () => ({}), ensureWorkspaceLoaded: mount,
    stateOfWorkspace: async (workspaceId: string) => workspaceId.endsWith('unassigned')
      ? { workspaceId, loaded: false, moduleIds: [], reason: 'unassigned' }
      : { workspaceId, loaded: true, moduleIds: ['test-only'] },
  })
  const { results } = await batch(items)
  expect(results[1]).toEqual({ request_id: 'B', refused: '模块 unknown 未就绪（unassigned）' })
  expect(mount).not.toHaveBeenCalled()
  expect(results.filter(row => row.session)).toHaveLength(2)
  expect(h.runtime.routerTasks!.read().find(row => row.title === 'B')).toMatchObject({ status: 'blocked' })
  expect(h.deliveries).toHaveBeenCalledTimes(2)
})

it('relays completed turns separately, once each, even after replay and out of order', async () => {
  const { results } = await batch()
  await batch()
  for (const { session, request_id } of results.reverse()) {
    const agent = h.agents.get(session)!
    agent.inbox.nextTurn.length = 0
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: `Report ${request_id}.` }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ].map((event, seq) => ({ ...event, seq, time: Date.now() }))
    Object.assign((agent as unknown as { session: object }).session, { snapshotEvents: () => events })
    agent.status = 'idle'
    await Promise.resolve(); await h.runtime.idle()
  }
  const reports = h.deliveries.mock.calls.map(([m]) => m).filter(m => m.sessionId === router && m.text.startsWith('Worker 完成回复'))
  expect(reports).toHaveLength(3)
  for (const row of results) expect(reports.filter(m => m.text.includes(row.session) && m.text.includes(`Report ${row.request_id}.`))).toHaveLength(1)
})

function trace(label: string) {
  const start = performance.now(), clock = () => Math.round((performance.now() - start) * 10) / 10
  const starts: { task: string; ms: number }[] = [], ends: number[] = []
  const workers = new Map<string, string>()
  let peak = 0
  h.ctx.on('agent/status', ({ agent, status }) => {
    if (agent.id === router || status !== 'running') return
    const task = h.deliveries.mock.calls.find(([d]) => d.sessionId === agent.id)![0].text.slice(-1)
    workers.set(task, agent.id); starts.push({ task, ms: clock() })
    peak = Math.max(peak, [...h.agents.values()].filter(a => a.id !== router && a.status === 'running').length)
  })
  const order = () => starts.map(s => s.task).join('')
  const until = (expected: string) => vi.waitFor(() => expect(order()).toBe(expected), { interval: 5, timeout: 2000 })
  async function finish(id: string, reason = 'completed') {
    await delay(25)
    const worker = h.agents.get(workers.get(id)!)!
    worker.inbox.nextTurn.length = 0
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: `Finished ${id}.` }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: reason } } },
    ].map((event, seq) => ({ ...event, seq, time: Date.now() }))
    Object.assign((worker as unknown as { session: object }).session, { snapshotEvents: () => events })
    ends.push(clock()); worker.status = 'idle'
    await Promise.resolve(); await h.runtime.idle()
  }
  return { finish, until, order, check(expected: number) {
    console.log(JSON.stringify({ label, starts, ends, peak }))
    expect(peak).toBe(expected)
    expect(order()).toBe('ABC')
    if (expected === 1) for (let i = 1; i < starts.length; i++) expect(starts[i]!.ms).toBeGreaterThanOrEqual(ends[i - 1]!)
  } }
}

it.each(['dependency', 'same-file'] as const)('serializes %s and automatically wakes each successor', async label => {
  const t = trace(label)
  const items = tasks().map((task, i) => label === 'dependency'
    ? { ...task, depends_on: i ? [i === 1 ? 'A' : 'B'] : [] }
    : { ...task, writes: [i === 1 ? 'src/../src/common.ts' : 'src/common.ts'] })
  const { results } = await batch(items)
  const reason = label === 'dependency' ? 'dependency' : 'write-conflict'
  expect(results).toMatchObject([{ stage: 'started' }, { stage: 'queued', reason }, { stage: 'queued', reason }])
  expect(t.order()).toBe('A')
  await t.finish('A'); await t.until('AB')
  await t.finish('B'); await t.until('ABC')
  await t.finish('C'); t.check(1)
})

it('shares FIFO capacity across batches and single creates, deduplicating queued retries', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  const t = trace('cross-batch')
  const [a, b, c] = tasks()
  expect((await batch([a!, b!])).results).toMatchObject([{ stage: 'started' }, { stage: 'queued' }])
  expect((await batch([c!])).results).toMatchObject([{ stage: 'queued' }])
  expect(await create(b!)).toMatchObject({ replayed: true, stage: 'queued' })
  expect(await create({ ...b!, text: 'new' })).toMatchObject({ refused: expect.stringContaining('different task') })
  await t.finish('A'); await t.until('AB')
  expect(await create(b!)).toMatchObject({ replayed: true, stage: 'started' })
  await t.finish('B'); await t.until('ABC'); await t.finish('C'); t.check(1)
})

it('locks directories across batches but admits an unrelated writer without waiting', async () => {
  const [a, b, c] = tasks()
  const t = trace('directory')
  await batch([{ ...a!, writes: ['src'] }])
  const { results } = await batch([{ ...b!, writes: ['src/file.ts'] }, { ...c!, writes: ['src2/file.ts'] }])
  expect(results).toMatchObject([{ stage: 'queued', reason: 'write-conflict' }, { stage: 'started' }])
  expect(t.order()).toBe('AC')
  await t.finish('A'); await t.until('ACB')
})

it('rejects cycles, unknown prerequisites and escaping scopes, and blocks dependents of an aborted turn', async () => {
  const [a, b] = tasks(); const t = trace('failed')
  expect(await batch([{ ...a!, depends_on: ['B'] }, { ...b!, depends_on: ['A'] }])).toHaveProperty('refused')
  expect(await batch([{ ...b!, depends_on: ['unknown'] }])).toHaveProperty('refused')
  expect(await batch([{ ...a!, writes: ['../outside'] }])).toHaveProperty('refused')
  expect(t.order()).toBe('')
  await batch([a!, { ...b!, depends_on: ['A'] }]); await t.finish('A', 'aborted')
  expect((await batch([{ ...b!, depends_on: ['A'] }])).results[0]).toHaveProperty('refused')
  expect(t.order()).toBe('A')
})

it('rolls back the actual Router prompt and tools without changing the original asynchronous single-create path', async () => {
  expect(h.policies.get(router)!()).toContain('orchestrator_worker_batch')
  await h.stop(); h = await startRuntime(undefined, undefined, false); router = h.runtime.masterId
  expect(h.tools.get(router)!.has('orchestrator_worker_batch')).toBe(false)
  expect(h.policies.get(router)!()).not.toMatch(/orchestrator_worker_batch|in parallel by default/)
  expect(await measure(async () => {
    for (const task of tasks()) {
      const receipt = await create(task)
      expect(receipt).toMatchObject({ delivered: true, replayed: false })
      expect(receipt).not.toHaveProperty('stage')
    }
  }, 'rollback')).toBe(1)
})
