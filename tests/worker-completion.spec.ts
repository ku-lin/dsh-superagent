/** Completion copies through production Runtime, Sessions, Effects and probe; model/session IO is fixture-controlled. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { workerAbandonmentKey, workerAbandonmentText, workerCompletionKey, workerCompletionText, WORKER_REPORT_CHARS } from '../src/app/worker-completion.ts'
import { abandonedWorkerTurn, completedWorkerTurn, probeAgent, workerIsBusy } from '../src/app/watch-host.ts'
import { RoundIteratorRun } from '../src/app/round-iterator.ts'
import { KV } from '../src/kv.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const fact = (over = {}) => ({ routerId: 'router-a', workerId: 'worker-a', title: 'Fix the parser', turn: 7, report: 'Fixed and verified.', ...over })
const log = (turn: number, report: string, offset = 0): SessionEvent[] => [
  { type: 'turn/start', data: { turn } },
  { type: 'assistant/message', data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: report }] } } },
  { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
].map((event, index) => ({ ...event, seq: offset + index, time: Date.now() })) as SessionEvent[]
const copies = () => h!.deliveries.mock.calls.map(([message]) => message).filter(message => message.text.startsWith('Worker 完成回复\n'))
async function worker() {
  let releaseIdle!: () => void
  const idle = new Promise<void>(resolve => { releaseIdle = resolve })
  const create = h!.controller.create.getMockImplementation()! as (args: object) => Promise<{ sessionId: string }>
  h!.controller.create.mockImplementationOnce(async (args: object) => {
    const created = await create(args)
    const agent = h!.agents.get(created.sessionId)! as unknown as Agent & { whenIdle: () => Promise<void> }
    agent.whenIdle = () => idle
    return created
  })
  const result = await h!.runTool(h!.runtime.masterId, 'orchestrator_worker_create', {
    request_id: `completion-${h!.agents.size}`, directory: h!.directory, title: 'Fix the parser', text: 'Return a final report',
  }) as { session: string }
  expect(result).toMatchObject({ delivered: true })
  const agent = h!.agents.get(result.session)! as unknown as Agent & { whenIdle: () => Promise<void>; status: string }
  const events: SessionEvent[] = []
  Object.assign(agent.session, { snapshotEvents: () => events })
  return { agent, events, releaseIdle, finish: (turn: number, report: string, release = true) => {
    const inbox = agent.inbox as unknown as { nextTurn: unknown[]; nextStep: unknown[] }
    inbox.nextTurn.length = 0; inbox.nextStep.length = 0
    events.push(...log(turn, report, events.length))
    agent.status = 'idle'
    if (release) releaseIdle()
  },
  // The same turn closed by something other than completion: the report may be absent as well as present.
  cut: (turn: number, report: string | undefined, reason = 'aborted', release = true) => {
    const inbox = agent.inbox as unknown as { nextTurn: unknown[]; nextStep: unknown[] }
    inbox.nextTurn.length = 0; inbox.nextStep.length = 0
    events.push({ type: 'turn/start', seq: events.length, time: Date.now(), data: { turn } } as SessionEvent)
    if (report !== undefined) events.push(log(turn, report, events.length - 1)[1]!)
    events.push({ type: 'turn/end', seq: events.length, time: Date.now(), data: { turn, reason: { kind: reason } } } as SessionEvent)
    agent.status = 'idle'
    if (release) releaseIdle()
  } }
}
async function settle() { await Promise.resolve(); await h!.runtime.idle() }
const routerTexts = () => h!.deliveries.mock.calls.map(([message]) => message.text)
function enabled(value: boolean) {
  const settings = h!.runtime.store.settings()
  h!.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, notifyRouterOnWorkerDone: value } })
}

describe('shared completion identity and report', () => {
  it('attributes a turn already open at dispatch only to a matching committed input', () => {
    const events = log(7, 'Updated and verified.', 1)
    events[0] = log(7, '')[0]!
    events.splice(1, 0, { type: 'user/message', seq: 1, time: Date.now(), data: { id: 'update' } } as SessionEvent)
    expect(completedWorkerTurn(events, 1, 'update')).toEqual({ turn: 7, answer: 'Updated and verified.' })
    expect(completedWorkerTurn(events, 1, 'deferred')).toBeUndefined()
    expect(completedWorkerTurn(events, 2, 'update')).toBeUndefined()
    expect(completedWorkerTurn([...events, ...log(8, 'Other.', 4)], 1, 'update')).toBeUndefined()
  })
  it('keys actual worker and turn and truncates Unicode report text with an explicit marker', () => {
    expect(workerCompletionKey(fact())).toBe('worker-answer:router-a:worker-a:turn:7')
    expect(workerCompletionKey(fact({ turn: 8 }))).not.toBe(workerCompletionKey(fact()))
    expect(workerCompletionKey(fact({ workerId: 'worker-b' }))).not.toBe(workerCompletionKey(fact()))
    expect(() => workerCompletionKey(fact({ turn: NaN }))).toThrow()
    const full = '😀'.repeat(WORKER_REPORT_CHARS + 1)
    const text = workerCompletionText(fact({ report: full }))
    expect(text).toContain('worker: worker-a\n标题: Fix the parser\nturn: 7')
    expect(text).toContain(`原文 ${WORKER_REPORT_CHARS + 1} 字符，保留 ${WORKER_REPORT_CHARS} 字符`)
    expect(Array.from(text).filter(point => point === '😀')).toHaveLength(WORKER_REPORT_CHARS)
    expect(workerCompletionText(fact())).not.toContain('报告已截断')
  })

  it('uses optional Cordis service lookup when jobs was not injected', async () => {
    const agent = { id: 'worker-a', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { snapshotEvents: () => log(7, 'Verified.') } }
    const ctx = { get: vi.fn(() => undefined), get jobs(): never { throw new Error('jobs was not injected') },
      sessionController: { resolveAgent: async () => ({ agent }) } }
    expect(workerIsBusy(ctx as never, agent as never)).toBe(false)
    expect(await probeAgent({ context: ctx as never }, { id: 'run-a', sessionId: 'worker-a', routerId: 'router-a', title: 'Test', from: 0, startedAt: 0 }, 100))
      .toMatchObject({ state: 'idle', turnCompleted: true, turn: 7, answer: 'Verified.' })
    expect(ctx.get).toHaveBeenCalledWith('jobs')
  })

  it('requires a matching committed completed turn, never idle prose, interrupted text or another turn', () => {
    expect(completedWorkerTurn(log(7, 'Fixed.'), 0)).toEqual({ turn: 7, answer: 'Fixed.' })
    expect(completedWorkerTurn(log(7, 'Fixed.').slice(0, -1), 0)).toBeUndefined()
    const interrupted = log(7, 'Partial.'); Object.assign(interrupted[1]!.data, { interrupted: true })
    expect(completedWorkerTurn(interrupted, 0)).toBeUndefined()
    const mismatch = log(7, 'Wrong turn.'); Object.assign(mismatch[2]!.data, { turn: 8 })
    expect(completedWorkerTurn(mismatch, 0)).toBeUndefined()
    const failed = log(7, 'Partial.'); Object.assign(failed[2]!.data, { reason: { kind: 'error' } })
    expect(completedWorkerTurn(failed, 0)).toBeUndefined()
    expect(completedWorkerTurn(log(7, 'Old.'), 3)).toBeUndefined()
  })

  it('proves a turn that closed without completing, with its prose and whether it was overtaken', () => {
    const cut = (kind: string, over: { text?: string; tool?: boolean; interrupted?: boolean; later?: boolean } = {}) => {
      const events = log(7, over.text ?? 'Found the cause, still unverified.', 0)
      Object.assign(events[2]!.data, { reason: { kind } })
      if (over.tool) {
        const reply = events[1]!
        if (reply.type !== 'assistant/message') throw new Error('Expected assistant fixture')
        Object.assign(reply.data.message, { content: [...reply.data.message.content, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] })
      }
      if (over.interrupted) Object.assign(events[1]!.data, { interrupted: true })
      if (over.later) events.push(...log(8, 'A newer hand-off is speaking now.', 3).slice(0, 1))
      return events
    }
    // Any non-completed closer is evidence, and the prose the turn managed to write travels with it.
    expect(abandonedWorkerTurn(cut('aborted'), 0))
      .toEqual({ turn: 7, answer: 'Found the cause, still unverified.', reason: 'aborted', superseded: false })
    expect(abandonedWorkerTurn(cut('error'), 0)).toMatchObject({ reason: 'error' })
    // Dying mid-tool leaves nothing to forward, yet the ending itself is still news.
    expect(abandonedWorkerTurn(cut('aborted', { tool: true }), 0)).toMatchObject({ answer: '' })
    expect(abandonedWorkerTurn(cut('blocked', { interrupted: true }), 0)).toMatchObject({ answer: '', reason: 'blocked' })
    // A completed turn belongs to the completion copy, and an unclosed one is live work.
    expect(abandonedWorkerTurn(log(7, 'Done.'), 0)).toBeUndefined()
    expect(abandonedWorkerTurn(cut('aborted').slice(0, 2), 0)).toBeUndefined()
    // A turn older than the hand-off boundary, or outside the snapshot, is not this hand-off's.
    expect(abandonedWorkerTurn(cut('aborted'), 3)).toBeUndefined()
    // A later turn means the conversation moved past this hand-off, so only its prose is worth sending.
    expect(abandonedWorkerTurn(cut('aborted', { later: true }), 0)).toMatchObject({ superseded: true })
  })

  it('attributes an abandoned turn already open at dispatch only to a matching committed input', () => {
    const events = log(7, 'Half an answer.', 0)
    events.splice(1, 0, { type: 'user/message', seq: 1, time: Date.now(), data: { id: 'update' } } as SessionEvent)
    Object.assign(events[3]!.data, { reason: { kind: 'max-tokens' } })
    const shift = events.map((event, index) => ({ ...event, seq: index }) as SessionEvent)
    expect(abandonedWorkerTurn(shift, 1, 'update')).toEqual({ turn: 7, answer: 'Half an answer.', reason: 'max-tokens', superseded: false })
    expect(abandonedWorkerTurn(shift, 1, 'deferred')).toBeUndefined()
    expect(abandonedWorkerTurn(shift, 2, 'update')).toBeUndefined()
  })

  it('keys an absence-of-report notice by the same turn and never reads it as a completion', () => {
    expect(workerAbandonmentKey(fact())).toBe('worker-abandoned:router-a:worker-a:turn:7')
    expect(workerAbandonmentKey(fact({ turn: 8 }))).not.toBe(workerAbandonmentKey(fact()))
    expect(() => workerAbandonmentKey(fact({ turn: -1 }))).toThrow()
    const text = workerAbandonmentText({ ...fact(), reason: 'aborted' })
    expect(text).toContain('worker: worker-a\n标题: Fix the parser\nturn: 7')
    expect(text).toContain('结束原因：aborted')
    expect(text).toContain('这不是完成回复')
    expect(text).not.toMatch(/^Worker 完成回复/)
    // The two shapes of one turn's outcome share the completion identity, so neither can be sent twice.
    expect(workerCompletionKey(fact())).not.toBe(workerAbandonmentKey(fact()))
  })
})

it('delivers one copy when the fast path finishes before the watchdog, with another turn getting a new identity', async () => {
  h = await startRuntime()
  const w = await worker()
  w.finish(7, 'The parser is fixed and the tests pass.')
  await settle()
  await h.runtime.watchdog.run(); await settle()
  expect(copies()).toHaveLength(1)
  expect(copies()[0]!.text).toContain(`worker: ${w.agent.id}\n标题: Fix the parser\nturn: 7`)
  expect(copies()[0]!.text).toContain('The parser is fixed and the tests pass.')
  expect(h.runtime.watchdog.list().find(item => item.run.sessionId === w.agent.id)?.state).toBe('completed')
  expect(h.runtime.sessions.workerCompleted({ ...fact(), routerId: h.runtime.masterId, workerId: w.agent.id })).toBe('duplicate')
  expect(h.runtime.sessions.workerCompleted({ ...fact(), routerId: h.runtime.masterId, workerId: w.agent.id, turn: 8 })).toBe('queued')
  await settle()
  expect(copies()).toHaveLength(2)
})

it('treats turns that ended before it started as delivered, so a restart announces no history', async () => {
  h = await startRuntime()
  await h.controller.create({ sessionId: 'session-old' })
  const agent = h.agents.get('session-old')! as unknown as Agent & { status: string; session: { snapshotEvents: () => SessionEvent[] } }
  const events: SessionEvent[] = []
  Object.assign(agent.session, { snapshotEvents: () => events })
  // Five turns finished under an earlier deployment, whose completion ledger did not exist yet.
  for (const turn of [1, 2, 3, 4, 5]) events.push(...log(turn, `Result of turn ${turn}`, events.length))
  agent.status = 'idle'
  h.runtime.watchdog.track({ id: 'legacy-run', sessionId: 'session-old', routerId: h.runtime.masterId,
    title: 'Fix the parser', from: 0, startedAt: 0 })
  await h.runtime.watchdog.run(); await settle()
  expect(copies()).toHaveLength(0)
  // The first turn such a record sees is the baseline it adopts, never a copy.
  expect(h.runtime.watchdog.list().find(item => item.run.id === 'legacy-run'))
    .toMatchObject({ state: 'completed', run: { baselineTurn: 5 } })
  // A hand-off registered now knows that history; only the turn it produces is announced.
  const toolHost = (h.runtime as unknown as { toolHost: { watch: (sessionId: string, routerId: string, title: string,
    from: number, over: Record<string, unknown>) => void } }).toolHost
  toolHost.watch('session-old', h.runtime.masterId, 'Fix the parser', events.length, {})
  events.push(...log(6, 'Turn six is the real result.', events.length))
  await h.runtime.watchdog.run(); await settle()
  expect(copies()).toHaveLength(1)
  expect(copies()[0]!.text).toContain('worker: session-old\n标题: Fix the parser\nturn: 6')
})

it('deduplicates a watchdog-first copy against a late fast path and formats a long report identically', async () => {
  h = await startRuntime()
  const w = await worker()
  const report = 'x'.repeat(8_100)
  // Commit completion before resolving the fast path's whenIdle wait.
  w.finish(12, report, false)
  await h.runtime.watchdog.run(); await settle()
  w.releaseIdle()
  await settle()
  expect(copies()).toHaveLength(1)
  expect(copies()[0]!.text).toContain(`worker: ${w.agent.id}\n标题: Fix the parser\nturn: 12`)
  expect(copies()[0]!.text).toContain('报告已截断：原文 8100 字符，保留 8000 字符')
  expect(h.runtime.sessions.workerCompleted({ routerId: h.runtime.masterId, workerId: w.agent.id, title: 'Fix the parser', turn: 12, report })).toBe('duplicate')
  await settle(); expect(copies()).toHaveLength(1)
})

it('forwards the prose a cut-short turn left, labelled as partial and only once', async () => {
  h = await startRuntime()
  const w = await worker()
  w.cut(7, 'Found the cause: a stale cache key. The fix is not applied yet.')
  await settle(); await h.runtime.watchdog.run(); await settle()
  const partial = routerTexts().filter(text => text.startsWith('Worker 部分回复'))
  expect(partial).toHaveLength(1)
  expect(partial[0]).toContain('本轮未正常完成，结束原因：aborted')
  expect(partial[0]).toContain('本轮已写出的报告（可能不完整）：')
  expect(partial[0]).toContain('worker: ' + w.agent.id)
  expect(partial[0]).toContain('turn: 7')
  // It is never dressed up as an answer that arrived.
  expect(copies()).toHaveLength(0)
  expect(h.runtime.watchdog.list().find(item => item.run.sessionId === w.agent.id)?.state).toBe('completed')
  // One turn, one message: a later claim about the same turn cannot reopen it.
  expect(h.runtime.sessions.workerCompleted({ ...fact(), routerId: h.runtime.masterId, workerId: w.agent.id, turn: 7,
    report: 'A later claim about the same turn.' })).toBe('duplicate')
  await h.runtime.watchdog.run(); await settle()
  expect(routerTexts().filter(text => text.startsWith('Worker 部分回复'))).toHaveLength(1)
})

it('says so when a cut-short turn left no report, instead of leaving the Router waiting', async () => {
  h = await startRuntime()
  const w = await worker()
  w.cut(4, undefined)
  await settle(); await h.runtime.watchdog.run(); await settle()
  const notices = routerTexts().filter(text => text.startsWith('Worker 本轮未正常完成'))
  expect(notices).toHaveLength(1)
  expect(notices[0]).toContain('结束原因：aborted')
  expect(notices[0]).toContain('这不是完成回复')
  expect(notices[0]).toContain(`worker: ${w.agent.id}`)
  expect(copies()).toHaveLength(0)
  expect(h.runtime.watchdog.list().find(item => item.run.sessionId === w.agent.id)?.state).toBe('completed')
  // Retiring the hand-off is what a restart must inherit: the ending is not announced a second time.
  await h.runtime.watchdog.run(); await settle()
  expect(routerTexts().filter(text => text.startsWith('Worker 本轮未正常完成'))).toHaveLength(1)
})

it('retires a superseded hand-off that left nothing without a late notice', async () => {
  h = await startRuntime()
  const w = await worker()
  w.cut(4, undefined, 'blocked', false)
  // The conversation is already inside a newer turn, so this hand-off is past its own.
  w.events.push({ type: 'turn/start', seq: w.events.length, time: Date.now(), data: { turn: 5 } } as SessionEvent)
  await settle(); await h.runtime.watchdog.run(); await settle()
  expect(routerTexts().filter(text => text.startsWith('Worker 本轮未正常完成'))).toHaveLength(0)
  expect(copies()).toHaveLength(0)
  expect(h.runtime.watchdog.list().find(item => item.run.sessionId === w.agent.id)?.state).toBe('completed')
  w.releaseIdle()
})

it('suppresses only completion copies, still completing the watch and handling rounds and failures', async () => {
  h = await startRuntime(); enabled(false)
  const warn = vi.spyOn(h.ctx.logger, 'warn')
  const w = await worker()
  const rounds = new RoundIteratorRun(h.runtime.store, 'completion-round')
  rounds.open('verify result', [{ id: 'R1', title: 'verify', acceptance: [{ id: 'proof', statement: 'verified evidence' }] }], 'g1')
  rounds.start(w.agent.id)
  w.finish(4, 'The parser is fixed.')
  await settle(); await h.runtime.watchdog.run(); await settle()
  expect(copies()).toHaveLength(0)
  expect(h.runtime.watchdog.list().find(item => item.run.sessionId === w.agent.id)?.state).toBe('completed')
  expect(rounds.snapshot()?.rounds[0]?.phase).toBe('intervening')
  expect(h.deliveries.mock.calls.some(([message]) => message.text.includes('has NOT been accepted'))).toBe(true)
  h.runtime.failures.record({ kind: 'agent-error', source: 'session', sessionId: w.agent.id, detail: 'Independent failure notice' })
  await settle()
  expect(h.deliveries.mock.calls.some(([message]) => message.text.includes('Independent failure notice'))).toBe(true)
  expect(warn.mock.calls.some(call => String(call[0]).includes('worker-completion delivery failed'))).toBe(false)
  enabled(true)
  expect(h.runtime.sessions.workerCompleted({ routerId: h.runtime.masterId, workerId: w.agent.id, title: 'Fix the parser', turn: 4, report: 'The parser is fixed.' })).toBe('duplicate')
  await settle(); expect(copies()).toHaveLength(0)
})

it('drops a held completion copy when disabled before delivery, without dropping an ordinary Router message', async () => {
  h = await startRuntime(); await settle()
  h.runtime.control.stopRouter('test queue hold', 'panel')
  const completion = { ...fact(), routerId: h.runtime.masterId }
  expect(h.runtime.sessions.workerCompleted(completion)).toBe('queued')
  h.runtime.sessions.routerMessage('ordinary-message', 'Ordinary Router message')
  enabled(false)
  h.runtime.control.startRouter('panel')
  await settle()
  expect(copies()).toHaveLength(0)
  expect(h.deliveries.mock.calls.some(([message]) => message.text === 'Ordinary Router message')).toBe(true)
  expect(h.runtime.store.get(KV.sessions.workerCompletion(completion.routerId, completion.workerId, completion.turn))).toBe('suppressed')
  enabled(true)
  expect(h.runtime.sessions.workerCompleted(completion)).toBe('duplicate')
})

it('does not resurrect a suppressed receipt when an unacknowledged effect is replayed with the switch enabled', async () => {
  h = await startRuntime(); await settle()
  h.runtime.control.stopRouter('simulate crash before effect acknowledgement', 'panel')
  const completion = { ...fact(), routerId: h.runtime.masterId }
  expect(h.runtime.sessions.workerCompleted(completion)).toBe('queued')
  h.runtime.store.set(KV.sessions.workerCompletion(completion.routerId, completion.workerId, completion.turn), 'suppressed')
  // The effect survives a process stopping after the suppression decision but before Effects deletes its row.
  expect(h.runtime.store.db.prepare('SELECT key FROM effect WHERE kind=? AND key=?').get('completion', workerCompletionKey(completion))).toBeDefined()
  h.runtime.control.startRouter('panel'); await settle()
  expect(copies()).toHaveLength(0)
  expect(h.runtime.effects.pending('completion', workerCompletionKey(completion))).toBe(false)
})

it('keeps post-inbox flush failure observable and retryable even when the switch closes during flush', async () => {
  h = await startRuntime(); await settle()
  // Warm the Router delivery-history read, so the next flush is the post-inbox durability acknowledgement.
  await h.runtime.sessions.prompt(h.runtime.masterId, 'warm-completion-history', 'Warm delivery history', 'queue')
  const persistence = h.ctx.get('sessionPersistence')!
  const flush = vi.spyOn(persistence, 'flush').mockImplementationOnce(async () => {
    enabled(false)
    throw new Error('completion post-inbox flush failed')
  })
  const warn = vi.spyOn(h.ctx.logger, 'warn')
  const completion = { ...fact(), routerId: h.runtime.masterId }
  h.runtime.sessions.workerCompleted(completion); await settle()
  expect(copies()).toHaveLength(1)
  expect(h.runtime.store.get(KV.sessions.workerCompletion(completion.routerId, completion.workerId, completion.turn))).toBe('accepted')
  expect(h.runtime.store.db.prepare('SELECT attempts,error FROM effect WHERE kind=? AND key=?').get('completion', workerCompletionKey(completion)))
    .toMatchObject({ attempts: 1, error: expect.stringContaining('completion post-inbox flush failed') })
  expect(warn.mock.calls.some(call => String(call[0]).includes('worker-completion delivery failed'))).toBe(true)
  flush.mockRestore()
  h.runtime.store.db.prepare('UPDATE effect SET due=0 WHERE kind=? AND key=?').run('completion', workerCompletionKey(completion))
  await settle()
  expect(copies()).toHaveLength(1)
  expect(h.runtime.effects.pending('completion', workerCompletionKey(completion))).toBe(false)
})

it('logs a missing Router on the first attempt and retains the effect failure for retry', async () => {
  h = await startRuntime(); await settle()
  const warn = vi.spyOn(h.ctx.logger, 'warn')
  const completion = fact({ routerId: 'session-router-does-not-exist' })
  expect(h.runtime.sessions.workerCompleted(completion)).toBe('queued')
  await settle()
  const row = h.runtime.store.db.prepare('SELECT attempts, error FROM effect WHERE kind=? AND key=?').get('completion', workerCompletionKey(completion))
  expect(row).toMatchObject({ attempts: 1, error: expect.any(String) })
  const failure = warn.mock.calls.find(call => String(call[0]).includes('worker-completion delivery failed'))
  expect(failure).toEqual([expect.any(String), workerCompletionKey(completion), completion.routerId, completion.workerId, completion.turn, 'session/not-found', expect.any(String)])
  expect(copies()).toHaveLength(0)
})

it('keeps an undeliverable completion copy from blocking Router messages or a later copy', async () => {
  h = await startRuntime(); await settle()
  const gone = fact({ routerId: 'session-router-gone' })
  h.runtime.sessions.workerCompleted(gone)
  await settle()
  h.runtime.sessions.routerMessage('ordinary-after-failed-completion', 'Ordinary message after a failed copy')
  h.runtime.sessions.workerCompleted({ ...fact(), routerId: h.runtime.masterId, workerId: 'worker-later' })
  await settle()
  expect(h.deliveries.mock.calls.some(([message]) => message.text === 'Ordinary message after a failed copy')).toBe(true)
  expect(copies().some(message => message.text.includes('worker: worker-later'))).toBe(true)
  expect(h.runtime.effects.pending('completion', workerCompletionKey(gone))).toBe(true)
})
