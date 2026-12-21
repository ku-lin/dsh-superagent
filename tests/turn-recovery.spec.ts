import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Events } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { FailureLog } from '../src/app/failures.ts'
import { TurnRecovery, requestRecoveryKey, transientTurnError, requestRetried, recoveryRunOf, type RecoveryTarget } from '../src/app/turn-recovery.ts'
import { latestAssignment } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

type Request = Parameters<Events['agent/request-error']>[0]
const malformed = { code: 'PI_AI_ERROR', message: 'Error reading response: malformed server-sent event JSON.' }
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'router-response-recovery-'))
  const store = new Store(join(directory, 'state.sqlite'))
  const session = Session.create(SessionId(`session-${randomUUID()}`))
  const agent = { id: session.id, session } as Agent
  const lifetime = new AbortController()
  const control = { blocked: false, closing: false, target: { key: 'handoff-1', role: 'worker', routerId: 'router-project' } as RecoveryTarget | undefined }
  const failed = vi.fn()
  const host = { store, lifetime: lifetime.signal, target: () => control.target, blocked: () => control.blocked,
    closing: () => control.closing, failed }
  const recovery = new TurnRecovery(host)
  cleanups.push(() => {
    lifetime.abort()
    try { store.close() } catch { /* Closed explicitly by the persistence test. */ }
    const target = resolve(directory)
    if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1)!.startsWith('router-response-recovery-')) throw new Error('unsafe test cleanup')
    rmSync(target, { recursive: true, force: true })
  })
  const request = (over: Partial<Request> = {}): Request => ({ agent, turn: 1, step: 1, provider: 'fixture',
    failure: malformed, signal: new AbortController().signal, retryPolicy: undefined, ...over })
  const next = vi.fn(async () => undefined)
  const retries = () => store.get(requestRecoveryKey(agent.id))?.history ?? []
  return { directory, store, session, agent, lifetime, host, control, failed, recovery, request, next, retries }
}

it.each([
  malformed, { code: 'TRANSPORT', message: 'response stream broke' }, new TypeError('fetch failed'),
  { code: 'PI_AI_ERROR', message: malformed.message, cause: { code: 'TRANSPORT', message: 'reset' } },
  { status: 503, message: 'Service Unavailable' }, { code: 'RATE_LIMIT', status: 429, message: 'Try later' },
])('recognizes a recoverable request failure: %j', failure => { expect(transientTurnError(failure)).toBe(true) })

it.each([
  { code: 'PI_AI_ERROR', message: 'provider returned pending' }, { code: 'PI_AI_ERROR', message: 'deferred' },
  { code: 'AUTH', message: malformed.message }, { status: 401, message: malformed.message },
  { code: 'CONTEXT_WINDOW_EXCEEDED', message: malformed.message }, { code: 'ACCOUNT_QUOTA', status: 429, message: 'quota' },
  { code: 'NO_ADAPTER', message: 'offline' }, { code: 'UNSUPPORTED_API', message: 'fetch failed' },
  Object.assign(new Error(malformed.message), { code: 'PI_AI_ERROR', failure: { status: 403, message: 'forbidden' } }),
  { code: 'PI_AI_ERROR', message: 'maximum context length exceeded' }, 'LlmError: offline',
  { code: 'PI_AI_ERROR', message: malformed.message, failure: { code: 'TRANSPORT', message: malformed.message }, cause: { status: 401 } },
])('rejects an unknown or permanent failure even under a PI wrapper: %j', failure => { expect(transientTurnError(failure)).toBe(false) })

it('retries the same request step at 15/30/60 seconds, retaining the budget across recovery reconstruction', async () => {
  const f = fixture()
  vi.useFakeTimers()
  let recovery = f.recovery
  for (const delay of [15_000, 30_000, 60_000]) {
    const pending = recovery.recover(f.request(), f.next)
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(f.retries().filter(event => event.data.phase === 'started')).toHaveLength([15_000, 30_000, 60_000].indexOf(delay))
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual({ kind: 'retry' })
    recovery = new TurnRecovery(f.host)
  }
  expect(await recovery.recover(f.request(), f.next)).toBeUndefined()
  expect(f.retries().filter(event => event.data.phase === 'scheduled').map(event => event.data.retry)).toEqual([1, 2, 3])
  expect(f.session.snapshotEvents().every(event => event.type !== 'user/message')).toBe(true)
  expect(f.failed).not.toHaveBeenCalled()
})

it('retains the retry budget after SQLite closes and reopens without adding unknown native events', async () => {
  const f = fixture()
  vi.useFakeTimers()
  const first = f.recovery.recover(f.request(), f.next)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await first).toEqual({ kind: 'retry' })
  expect(f.session.snapshotEvents()).toHaveLength(0)
  f.store.close()
  const reopened = new Store(join(f.directory, 'state.sqlite'))
  cleanups.push(() => reopened.close())
  const recovery = new TurnRecovery({ ...f.host, store: reopened })
  const second = recovery.recover(f.request(), f.next)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await second).toEqual({ kind: 'retry' })
  expect(reopened.get(requestRecoveryKey(f.agent.id))?.history.filter(item => item.data.phase === 'scheduled').map(item => item.data.retry)).toEqual([1, 2])
  expect(f.session.snapshotEvents()).toHaveLength(0)
})

it('keeps failures of two turns on one worker distinct inside the normal dedupe window', () => {
  const f = fixture()
  const queued = vi.fn()
  const log = new FailureLog({ store: f.store, routerMessage: queued })
  log.record({ kind: 'turn-error', source: 'session', sessionId: 'worker', detail: malformed.message, routerId: 'A', dedupeKey: 'turn:1' })
  log.record({ kind: 'turn-error', source: 'session', sessionId: 'worker', detail: malformed.message, routerId: 'B', dedupeKey: 'turn:2' })
  expect(log.list()).toHaveLength(2)
  expect(queued.mock.calls.map(call => call[2])).toEqual(['A', 'B'])
})

it('coalesces concurrent callbacks for one failure into one cancellable wait', async () => {
  const f = fixture()
  vi.useFakeTimers()
  const a = f.recovery.recover(f.request(), f.next)
  const b = f.recovery.recover(f.request(), f.next)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await a).toEqual({ kind: 'retry' })
  expect(await b).toEqual({ kind: 'retry' })
  expect(f.retries().filter(event => event.data.phase === 'scheduled')).toHaveLength(1)
})

it('gives native recovery priority and does not add a new budget when native retries are exhausted', async () => {
  const f = fixture()
  const native = vi.fn(async () => ({ kind: 'retry' as const }))
  expect(await f.recovery.recover(f.request(), native)).toEqual({ kind: 'retry' })
  // The optional native retry plugin owns this vocabulary; exercise its real persisted shape without a runtime dependency.
  const appendNative = f.session.append as unknown as (type: string, data: unknown) => void
  appendNative.call(f.session, 'llm/retry', { turn: 1, step: 1, provider: 'fixture', retry: 5 })
  expect(await f.recovery.recover(f.request(), f.next)).toBeUndefined()
  expect(requestRetried(f.session.snapshotEvents(), 1, 1)).toBe(true)
  expect(f.retries()).toHaveLength(0)
  // A different step is an independent request, not a fresh budget for the failed step.
  vi.useFakeTimers()
  const pending = f.recovery.recover(f.request({ step: 2 }), f.next)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await pending).toEqual({ kind: 'retry' })
})

it.each([
  { mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT'] },
  { mode: 'normal', maxRetries: 3, retryableCodes: ['SERVER'] },
  { mode: 'always', retryableCodes: ['TRANSPORT'] },
])('does not override provider retry policy: %j', async policy => {
  const f = fixture()
  const resolved = { initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1, ...policy } as Request['retryPolicy']
  expect(await f.recovery.recover(f.request({ retryPolicy: resolved }), f.next)).toBeUndefined()
  expect(f.retries()).toHaveLength(0)
})

it.each(['user', 'parent', 'disposed'])('cancels a fallback wait on %s stop without a new request or a failure notice', async kind => {
  const f = fixture()
  const stop = new AbortController()
  vi.useFakeTimers()
  const pending = f.recovery.recover(f.request({ signal: stop.signal }), f.next)
  await vi.advanceTimersByTimeAsync(100)
  stop.abort(new Error(kind))
  expect(await pending).toBeUndefined()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(f.retries().filter(event => event.data.phase === 'started')).toHaveLength(0)
  expect(f.failed).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['pause', 'lifetime', 'replacement'])('does not retry if %s changes during the backoff', async change => {
  const f = fixture()
  vi.useFakeTimers()
  const pending = f.recovery.recover(f.request(), f.next)
  await vi.advanceTimersByTimeAsync(1)
  if (change === 'pause') f.control.blocked = true
  if (change === 'lifetime') f.lifetime.abort()
  if (change === 'replacement') f.control.target = { key: 'new-handoff', role: 'worker' }
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await pending).toBeUndefined()
  expect(f.retries().filter(event => event.data.phase === 'started')).toHaveLength(0)
})

it('reports only terminal error events, deduplicates their seq, and holds cancellation without declaring failure', () => {
  const f = fixture()
  const ended = f.session.append('turn/end', { turn: 1, reason: { kind: 'error', error: malformed } } as never)
  f.recovery.observe(f.agent.id, ended)
  new TurnRecovery(f.host).observe(f.agent.id, ended)
  expect(f.failed).toHaveBeenCalledOnce()
  expect(f.failed.mock.calls[0]![1]).toMatchObject({ routerId: 'router-project' })
  expect(f.recovery.terminal(f.agent.id)).toBe(true)
  f.recovery.observe(f.agent.id, f.session.append('turn/start', { turn: 2 } as never))
  expect(f.recovery.terminal(f.agent.id)).toBe(false)
  f.recovery.observe(f.agent.id, f.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', cause: { kind: 'user' } } } as never))
  expect(f.recovery.terminal(f.agent.id)).toBe(true)
  expect(f.failed).toHaveBeenCalledOnce()
})

it('keeps a Router failure in the log and panel without waking the failing Router again', () => {
  const f = fixture()
  const queued = vi.fn(), published = vi.fn()
  const log = new FailureLog({ store: f.store, routerMessage: queued, publish: published })
  log.record({ kind: 'turn-error', source: 'session', sessionId: 'master', detail: malformed.message, notifyRouter: false })
  expect(log.list()).toHaveLength(1)
  expect(published).toHaveBeenCalledOnce()
  expect(queued).not.toHaveBeenCalled()
  log.record({ kind: 'turn-error', source: 'session', sessionId: 'worker', detail: malformed.message, routerId: 'project-router' })
  expect(queued.mock.calls[0]![2]).toBe('project-router')
})

it('does not assign the first consumed queued task to a later Router hand-off', () => {
  const run = (id: string, from: number, messageId: string) => ({ id, from, messageId, routerId: id,
    sessionId: 'worker', title: id, startedAt: from })
  const a = run('router-A', 10, 'message-A'), b = run('router-B', 11, 'message-B')
  const events = [{ type: 'turn/start', seq: 13, data: { turn: 2 } },
    { type: 'user/message', seq: 14, data: { id: 'message-A' } }]
  expect(recoveryRunOf([a, b], events)?.routerId).toBe('router-A')
  events.push({ type: 'turn/start', seq: 20, data: { turn: 3 } }, { type: 'user/message', seq: 21, data: { id: 'message-B' } })
  expect(recoveryRunOf([a, b], events)?.routerId).toBe('router-B')
  events.push({ type: 'turn/start', seq: 30, data: { turn: 4 } }, { type: 'user/message', seq: 31, data: { id: 'human-correction' } })
  expect(recoveryRunOf([a, b], events)?.routerId).toBe('router-B')
})

it('restores a missed terminal event and clears its old hold from a later completed turn after remount', () => {
  const f = fixture()
  f.control.closing = true
  const ended = f.session.append('turn/end', { turn: 1, reason: { kind: 'error', error: malformed } } as never)
  f.recovery.observe(f.agent.id, ended)
  expect(f.failed).not.toHaveBeenCalled()
  f.control.closing = false
  const remounted = new TurnRecovery(f.host)
  remounted.restore(f.agent.id, f.session.snapshotEvents())
  expect(remounted.terminal(f.agent.id)).toBe(true)
  expect(f.failed).toHaveBeenCalledOnce()
  f.control.target = { key: 'handoff-2', role: 'worker', routerId: 'another-router' }
  remounted.observe(f.agent.id, ended)
  expect(f.failed).toHaveBeenCalledOnce()
  f.session.append('turn/start', { turn: 2 } as never)
  f.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } } as never)
  remounted.restore(f.agent.id, f.session.snapshotEvents())
  expect(remounted.terminal(f.agent.id)).toBe(false)
})

async function runtimeFixture(): Promise<Host> {
  const host = await startRuntime()
  cleanups.push(() => host.stop())
  return host
}

describe('production Runtime event wiring', () => {
  it('runs the fallback through the actual agent request-error waterfall', async () => {
    const h = await runtimeFixture()
    const session = Session.create(SessionId(h.runtime.masterId))
    const agent = { id: session.id, session } as Agent
    const stop = new AbortController()
    vi.useFakeTimers()
    const pending = agentEvents(h.ctx, agent).waterfall('agent/request-error', {
      turn: 1, step: 1, provider: 'fixture', failure: malformed, retryPolicy: undefined, signal: stop.signal,
    }, async () => undefined)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await pending).toEqual({ kind: 'retry' })
    expect(h.runtime.store.get(requestRecoveryKey(session.id))?.history).toHaveLength(2)
    expect(session.snapshotEvents()).toHaveLength(0)
  })

  it('relays a failed direct worker to its dispatching project Router and never wakes a failed master', async () => {
    const h = await runtimeFixture()
    const routerId = `session-${randomUUID()}`
    h.runtime.routers!.register('project-router', 'fixture-project', routerId)
    await h.runtime.sessions.ensure(routerId, 'Project Router', 'orchestrator', h.directory)
    const created = await h.runTool(routerId, 'orchestrator_worker_create', {
      request_id: 'recover-project', title: 'Stream worker', directory: h.directory, text: 'Read the fixture.' })
    expect(created.refused).toBeUndefined()
    const sessionId = String(created.session)
    const session = Session.create(SessionId(sessionId))
    const error = session.append('turn/end', { turn: 1, reason: { kind: 'error', error: malformed } } as never)
    h.ctx.emit('session/event', session, error)
    h.ctx.emit('session/event', session, error)
    await h.runtime.idle()
    const messages = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.text.includes('worker_failure') && call.text.includes(sessionId))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.sessionId).toBe(routerId)
    expect(h.runtime.routerTasks!.read().find(task => task.sessionId === sessionId)?.status).toBe('blocked')
    const before = h.deliveries.mock.calls.length
    const master = Session.create(SessionId(h.runtime.masterId))
    h.ctx.emit('session/event', master, master.append('turn/end', { turn: 1, reason: { kind: 'error', error: malformed } } as never))
    await h.runtime.idle()
    expect(h.deliveries.mock.calls).toHaveLength(before)
    expect(h.runtime.failures.list().filter(failure => failure.sessionId === h.runtime.masterId)).toHaveLength(1)
    const baseline = h.deliveries.mock.calls.length
    h.agents.get(sessionId)!.status = 'idle'
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000 })
    await h.runtime.watchdog!.run()
    expect(h.deliveries.mock.calls).toHaveLength(baseline)
    vi.useRealTimers()
  })

  it('blocks an idle-watchdog resume cancelled while native Agent resolution waits', async () => {
    const h = await runtimeFixture()
    const created = await h.runTool(h.runtime.masterId, 'orchestrator_worker_create', {
      request_id: 'authorize-cancel', title: 'Late cancellation', directory: h.directory, text: 'Read fixture.' })
    const sessionId = String(created.session)
    const run = h.runtime.watchdog!.list().find(item => item.run.sessionId === sessionId)!.run
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.controller.resolveAgent.mockImplementation(async id => { if (id === sessionId) await gate; return h.resolveDefault(id) })
    const watcher = h.runtime.watchdog as unknown as { host: { send(handoff: typeof run, id: string, text: string): Promise<void> } }
    const before = h.deliveries.mock.calls.length
    const sending = watcher.host.send(run, 'late-watchdog-resume', 'This stale resume must not arrive')
    const session = Session.create(SessionId(sessionId))
    h.ctx.emit('session/event', session, session.append('turn/end', { turn: 1,
      reason: { kind: 'aborted', cause: { kind: 'user' } } } as never))
    release()
    await expect(sending).rejects.toThrow('held')
    expect(h.deliveries.mock.calls).toHaveLength(before)
  })

  it('returns a failed existing conversation to the Router even without a Router task row', async () => {
    const h = await runtimeFixture()
    const sessionId = `session-${randomUUID()}`
    await h.controller.create({ sessionId })
    const delivered = await h.runTool(h.runtime.masterId, 'orchestrator_worker_message', {
      session: sessionId, text: 'Read this ordinary-conversation fixture', wait_seconds: 0 })
    expect(delivered.delivered).toBe(true)
    expect(h.runtime.routerTasks!.read().some(task => task.sessionId === sessionId)).toBe(false)
    const session = Session.create(SessionId(sessionId))
    h.ctx.emit('session/event', session, session.append('turn/end', { turn: 1, reason: { kind: 'error', error: malformed } } as never))
    await h.runtime.idle()
    const failure = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.text.includes('worker_failure') && call.text.includes(sessionId))
    expect(failure).toHaveLength(1)
    expect(failure[0]!.sessionId).toBe(h.runtime.masterId)
  })

  it('does not fail an unclaimed borrowed ticket for an unrelated manual turn error', async () => {
    const h = await runtimeFixture()
    const one = await h.acceptedTicket(feishu('1', 'Fix parsing'))
    const sessionId = `session-${randomUUID()}`
    await h.controller.create({ sessionId })
    const ticket = h.runtime.store.tickets.get(one.ticket.id)!
    h.runtime.store.tickets.save({ ...ticket, execution: { ...ticket.execution!,
      borrowedSession: { sessionId, boundAt: new Date().toISOString() } } })
    const agent = h.agents.get(sessionId)!
    const failure = new Error('Unrelated manual turn failed')
    h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: failure } as never)
    h.ctx.emit('session/event', { id: sessionId } as never, { type: 'turn/end', seq: 0, time: Date.now(), data: {
      turn: 1, reason: { kind: 'error', error: { message: failure.message } } } } as never)
    await h.runtime.idle()
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toBeUndefined()
    expect(h.runtime.failures.list().filter(item => item.ticketId === one.ticket.id)).toHaveLength(0)
  })

  it('does not report terminal failure while an existing legacy network retry is still pending', async () => {
    const h = await runtimeFixture()
    const one = await h.acceptedTicket(feishu('1', 'Fix parsing'))
    const agent = h.agents.get(one.sessionId)!
    vi.useFakeTimers()
    h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: new TypeError('fetch failed') } as never)
    h.ctx.emit('session/event', { id: one.sessionId } as never, { type: 'turn/end', seq: 0, time: Date.now(), data: { turn: 1,
      reason: { kind: 'error', error: { message: 'fetch failed' } } } } as never)
    await vi.advanceTimersByTimeAsync(1)
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.state).not.toBe('failed')
    expect(h.runtime.failures.list().filter(item => item.sessionId === one.sessionId)).toHaveLength(0)
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toBeUndefined()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.deliveries.mock.calls.map(([call]) => call).some(call => call.sessionId === one.sessionId && call.text.includes('passing reason'))).toBe(true)
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toBeUndefined()
    vi.useRealTimers()
  })

  it('retires a watchdog hand-off after the tool returns its answer inline', async () => {
    const h = await runtimeFixture()
    const sessionId = `session-${randomUUID()}`
    await h.controller.create({ sessionId })
    const agent = h.agents.get(sessionId)!
    const original = (agent as unknown as Agent).followup.bind(agent)
    const events: unknown[] = []
    // Keep the same Session identity that the fixture emits user/message on.
    Object.assign((agent as unknown as Agent).session, { snapshotEvents: () => events })
    Object.assign(agent, {
      followup: (message: Parameters<Agent['followup']>[0]) => {
        original(message)
        events.push({ type: 'turn/start', seq: 0, data: { turn: 1 } },
          { type: 'assistant/message', seq: 1, data: { turn: 1, message: { content: [{ type: 'text', text: 'Inline result' }] } } },
          { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
        agent.status = 'idle'
      } })
    const result = await h.runTool(h.runtime.masterId, 'orchestrator_worker_message', { session: sessionId, text: 'Inline fixture', wait_seconds: 1 })
    expect(result.reply).toBe('Inline result')
    expect(h.runtime.watchdog!.list().find(item => item.run.sessionId === sessionId)?.state).toBe('completed')
    const before = h.deliveries.mock.calls.length
    await h.runtime.watchdog!.run()
    expect(h.deliveries.mock.calls).toHaveLength(before)
  })

  it('does not restart a ticket turn after native model retries are exhausted', async () => {
    const h = await runtimeFixture()
    const one = await h.acceptedTicket(feishu('1', 'Fix parsing'))
    const agent = h.agents.get(one.sessionId)!
    const events = [{ type: 'llm/retry', seq: 0, data: { turn: 1, step: 1, retry: 5 } }]
    Object.assign(agent, { session: { ...(agent as unknown as Agent).session, snapshotEvents: () => events } })
    const failure = Object.assign(new Error(malformed.message), { code: 'TRANSPORT', failure: { code: 'TRANSPORT', message: malformed.message } })
    h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: failure } as never)
    h.ctx.emit('session/event', { id: one.sessionId } as never, { type: 'turn/end', seq: 1, time: Date.now(), data: {
      turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT', message: malformed.message } } } } as never)
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.state).toBe('failed'))
    expect(h.runtime.failures.list().filter(item => item.sessionId === one.sessionId)).toHaveLength(1)
    const before = h.deliveries.mock.calls.length
    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.deliveries.mock.calls).toHaveLength(before)
    vi.useRealTimers()
  })
})
