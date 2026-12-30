/**
 * The watchdog is the only part that may conclude a worker is stuck, so every case here is about what it refuses as
 * much as what it does. A real `Store` on a temporary SQLite file keeps the durability claims honest: a second
 * `WorkerWatchdog` constructed over the same file is the same process coming back after a restart, and the clock is a
 * plain variable so a grace or response window is crossed without waiting.
 *
 * Nothing touches the network, port 3080, the operator's state directory, or a worker session: `observe`, `send`,
 * `notify`, `complete` and `fail` are the host's edges, and each case records exactly what crossed them.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { workerCompletionKey } from '../src/app/worker-completion.ts'
import { WATCH_DEFAULTS, WorkerWatchdog, type AbandonedWorkerTurn, type WatchHost, type WatchObservation, type WatchOptions, type WatchRun } from '../src/app/worker-watchdog.ts'
import { deferred } from './fixtures/async.ts'

const START = Date.parse('2026-11-27T00:00:00.000Z')
const OPTIONS: WatchOptions = { ...WATCH_DEFAULTS, intervalMs: 1_000, idleGraceMs: 10_000, quietMs: 60_000, probeTimeoutMs: 2_000,
  responseMs: 30_000, maxRecoveries: 1 }

const answer = (text: string): WatchObservation => ({ state: 'idle', answer: text, turn: 1, turnCompleted: true, lastActivity: START })
const idle: WatchObservation = { state: 'idle' }
const running = (lastActivity = START): WatchObservation => ({ state: 'running', lastActivity })
const missing: WatchObservation = { state: 'missing' }
/** A turn that closed without completing; the shape this observation adds to an otherwise ordinary read. */
const cut = (over: Partial<AbandonedWorkerTurn> = {}): AbandonedWorkerTurn =>
  ({ turn: 1, answer: '', reason: 'aborted', superseded: false, ...over })
const abandoned = (over: Partial<AbandonedWorkerTurn> = {}): WatchObservation =>
  ({ state: 'idle', abandoned: cut(over) })

/** One watchdog over a real store on a temporary file, with the host's edges recorded and re-scriptable. */
function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'watchdog-'))
  let store = new Store(join(directory, 'orchestrator.sqlite'))
  const notices: { id: string; text: string }[] = []
  const sends: { id: string; text: string }[] = []
  const failures: string[] = []
  const observed: string[] = []
  const abandons: { run: WatchRun; evidence: AbandonedWorkerTurn; announced: boolean }[] = []
  let clock = START
  let observation: WatchObservation = idle
  let sendError: Error | undefined
  let observeGate: Promise<WatchObservation> | undefined
  let stopping = false, shutting = false
  const host: WatchHost = {
    store,
    observe: async run => {
      observed.push(run.id)
      return observeGate ? observeGate : observation
    },
    send: async (_run, id, text) => {
      if (sendError) throw sendError
      sends.push({ id, text })
    },
    notify: (_run, id, text) => { notices.push({ id, text }) },
    complete: (run, turn, text) => { notices.push({ id: workerCompletionKey({ routerId: run.routerId, workerId: run.sessionId, turn }), text }) },
    abandon: (run, evidence, announced) => { abandons.push({ run, evidence, announced }) },
    fail: (_run, reason) => { failures.push(reason) },
    stopped: () => stopping,
    closing: () => shutting,
    now: () => clock,
  }
  const watchdog = new WorkerWatchdog(host, () => OPTIONS)
  return {
    directory, store, watchdog, notices, sends, failures, observed, abandons, host,
    reopen: () => { store.close(); store = new Store(join(directory, 'orchestrator.sqlite')); return store },
    get clock() { return clock },
    set: (patch: Partial<WatchOptions>) => Object.assign(OPTIONS, patch),
    reset: () => Object.assign(OPTIONS, { intervalMs: 1_000, idleGraceMs: 10_000, quietMs: 60_000,
      probeTimeoutMs: 2_000, responseMs: 30_000, maxRecoveries: 1 }),
    advance: (ms: number) => { clock += ms },
    see: (next: WatchObservation) => { observation = next },
    gate: (promise: Promise<WatchObservation> | undefined) => { observeGate = promise },
    failSends: (error?: Error) => { sendError = error },
    stop: (value: boolean) => { stopping = value },
    close: (value: boolean) => { shutting = value },
    record: (id: string) => watchdog.list().find(item => item.run.id === id)!,
    cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

const run = (overrides: Partial<WatchRun> = {}): WatchRun => ({ id: 'run-1', sessionId: 'session-1', routerId: 'router-1',
  title: 'worker-a · Fix the parser', from: 4, startedAt: START, baselineTurn: -1, ...overrides })

let h: ReturnType<typeof harness>
beforeEach(() => { h = harness(); h.reset() })
afterEach(() => { h.cleanup(); vi.useRealTimers() })

describe('a worker that answers', () => {
  it('completes a non-ticket run and delivers the answer once, keeping the watch terminal afterwards', async () => {
    h.watchdog.track(run())
    h.see(answer('The parser is fixed and the suite passes.'))
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('completed')
    expect(h.notices).toEqual([{ id: workerCompletionKey({ routerId: 'router-1', workerId: 'session-1', turn: 1 }), text: 'The parser is fixed and the suite passes.' }])
    expect(h.sends).toEqual([])

    await h.watchdog.run()
    await h.watchdog.run()
    expect(h.notices).toHaveLength(1)
    expect(h.record('run-1').history.filter(item => item.state === 'completed')).toHaveLength(1)
  })

  it('never completes a ticket run from prose alone, and completes it when the report is authoritative', async () => {
    h.watchdog.track(run({ ticketId: 'ticket-1', assignmentId: 'assignment-1' }))
    h.see(answer('The parser is fixed.'))
    await h.watchdog.run()
    // A ticket's completion is the executor's report; a sentence on the conversation is not that report.
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.notices).toEqual([])

    h.see({ state: 'idle', reported: true })
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('completed')
    // Only a non-ticket answer is worth forwarding; a ticket's report already travelled through the ticket.
    expect(h.notices).toEqual([])
  })

  it.each([undefined, false])('requires completed-turn evidence even for convincing idle prose (%s)', async turnCompleted => {
    h.watchdog.track(run())
    h.see({ state: 'idle', answer: 'The parser is fixed and all tests pass.', turn: 1, turnCompleted })
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.notices).toEqual([])
    expect(h.sends).toEqual([])
  })

  it.each([undefined, NaN, Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'does not complete or deliver convincing completed prose without a safe turn (%s)', async turn => {
      h.watchdog.track(run())
      h.see({ ...answer('The parser is fixed and all tests pass.'), turn })
      await h.watchdog.run()
      expect(h.record('run-1').state).toBe('tracking')
      expect(h.notices).toEqual([])
      expect(h.sends).toEqual([])
      expect(h.failures).toEqual([])
    })

  it.each([
    { state: 'running' as const },
    { state: 'idle' as const, activeBackground: true },
    { state: 'unknown' as const },
    { state: 'missing' as const },
  ])('does not complete from stale answer/report fields while the observation is $state', async observation => {
    h.watchdog.track(run())
    h.see({ ...answer('Done.'), reported: true, ...observation })
    await h.watchdog.run()
    expect(h.record('run-1').state).not.toBe('completed')
    expect(h.notices.filter(item => item.id.startsWith('worker-answer:'))).toEqual([])
    expect(h.sends).toEqual([])
    expect(h.failures).toEqual([])
  })

  it('refuses an explicitly announced plan as an answer while accepting an ordinary reply about one', async () => {
    h.watchdog.track(run())
    h.see(answer("I'll start by reading the parser and then update the test."))
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.notices).toEqual([])

    h.see(answer('I will not change the schema, because the test expects the old one.'))
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('completed')
  })
})

describe('an idle worker with nothing to say', () => {
  it('asks for status only after the grace, keeps the intent, and retries the same id when the send fails', async () => {
    h.watchdog.track(run())
    h.see(idle)
    // The grace runs from the first idle sighting, not from the run's start.
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs - 1)
    await h.watchdog.run()
    expect(h.sends).toEqual([])
    expect(h.notices).toEqual([])

    h.advance(1)
    h.failSends(new Error('the turn was refused'))
    await h.watchdog.run()
    const probing = h.record('run-1')
    expect(probing.state).toBe('probing')
    expect(probing.pending).toMatchObject({ id: 'worker-watch:run-1:probe:2', kind: 'probe', attempts: 1, error: 'Error: the turn was refused' })
    expect(h.sends).toEqual([])

    h.failSends(undefined)
    await h.watchdog.run()
    const sent = h.record('run-1')
    expect(sent.pending).toBeUndefined()
    expect(sent.responseAt).toBe(h.clock)
    expect(h.sends).toEqual([{ id: 'worker-watch:run-1:probe:2', text: expect.stringContaining('Status only') }])
    expect(h.sends[0]!.text).toMatch(/does not authorize resuming or starting work/)
    // The incident was announced when it happened, not on every retry.
    expect(h.notices.filter(item => item.id.startsWith('worker-watch:run-1:idle'))).toHaveLength(1)
  })

  it('marks a stalled worker, resumes the original assignment once, and then fails it when the budget is spent', async () => {
    h.watchdog.track(run({ ticketId: 'ticket-1', assignmentId: 'assignment-7' }))
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    expect(h.sends[0]!.id).toBe('worker-watch:run-1:probe:2')

    // Inside the response window nothing escalates: a worker may still be thinking.
    h.advance(OPTIONS.responseMs - 1)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('probing')
    expect(h.sends).toHaveLength(1)

    h.advance(1)
    await h.watchdog.run()
    const recovering = h.record('run-1')
    expect(recovering.state).toBe('recovering')
    expect(recovering.recoveries).toBe(1)
    expect(h.notices.map(item => item.id)).toContain('worker-watch:run-1:stalled:0')
    const resume = h.sends[1]!
    expect(resume.id).toBe('worker-watch:run-1:resume:1')
    expect(resume.text).toContain('assignment-7')
    expect(resume.text).toContain('Do not start a different assignment')

    // Still nothing after the resume's own response window: the budget is exhausted, so this is terminal.
    h.advance(OPTIONS.responseMs)
    await h.watchdog.run()
    const failed = h.record('run-1')
    expect(failed.state).toBe('failed')
    expect(failed.pending).toBeUndefined()
    expect(h.failures).toEqual(['Watchdog recovery budget exhausted'])
    expect(h.notices.map(item => item.id)).toContain('worker-watch:run-1:failed')

    // A terminal run is never observed, sent to, or failed again.
    const before = { notices: h.notices.length, sends: h.sends.length, failures: h.failures.length, observed: h.observed.length }
    h.advance(OPTIONS.responseMs * 10)
    await h.watchdog.run()
    expect(h.notices.length).toBe(before.notices)
    expect(h.sends.length).toBe(before.sends)
    expect(h.failures.length).toBe(before.failures)
    expect(h.observed.length).toBe(before.observed)
  })

  it('recovers every time the budget allows, counting each resume separately, and fails only past the last one', async () => {
    h.set({ maxRecoveries: 2 })
    h.watchdog.track(run({ ticketId: 'ticket-1' }))
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    expect(h.sends.map(item => item.id)).toEqual(['worker-watch:run-1:probe:2'])

    h.advance(OPTIONS.responseMs)
    await h.watchdog.run()
    expect(h.sends.at(-1)!.id).toBe('worker-watch:run-1:resume:1')
    h.advance(OPTIONS.responseMs)
    await h.watchdog.run()
    expect(h.sends.at(-1)!.id).toBe('worker-watch:run-1:resume:2')
    expect(h.record('run-1')).toMatchObject({ state: 'recovering', recoveries: 2 })
    expect(h.failures).toEqual([])

    h.advance(OPTIONS.responseMs)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('failed')
    expect(h.failures).toEqual(['Watchdog recovery budget exhausted'])
  })
})

describe('a missing worker', () => {
  it('announces the probe, then fails only after a second observation at least the response window later', async () => {
    h.watchdog.track(run({ ticketId: 'ticket-1' }))
    h.see(missing)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('probing')
    expect(h.notices).toEqual([{ id: 'worker-watch:run-1:missing:2', text: expect.stringContaining('checking again') }])
    expect(h.failures).toEqual([])

    h.advance(OPTIONS.responseMs - 1)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('probing')
    expect(h.failures).toEqual([])

    h.advance(1)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('failed')
    expect(h.failures).toEqual(['Worker session was confirmed missing twice'])
    expect(h.notices.map(item => item.id)).toContain('worker-watch:run-1:failed')
  })

  it('forgets a first sighting when the worker comes back, so a later gap needs its own confirmation', async () => {
    h.watchdog.track(run())
    h.see(missing)
    await h.watchdog.run()
    h.see(running())
    await h.watchdog.run()
    expect(h.record('run-1').missingSince).toBeUndefined()

    h.advance(OPTIONS.responseMs)
    h.see(missing)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('probing')
    expect(h.failures).toEqual([])
  })
})

describe('a worker that is still working', () => {
  it('is never failed, cancelled, or recovered however long it runs, and uncertainty is stated once', async () => {
    h.watchdog.track(run({ ticketId: 'ticket-1' }))
    h.see(running())
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('tracking')

    // The worker is alive but reports no new activity, so the silence itself is what the watchdog remarks on.
    for (let minute = 1; minute <= 30; minute++) {
      h.advance(60_000)
      h.see(running())
      await h.watchdog.run()
    }
    const record = h.record('run-1')
    expect(record.state).toBe('tracking')
    expect(h.failures).toEqual([])
    expect(h.sends).toEqual([])
    const quiet = h.notices.filter(item => item.id.startsWith('worker-watch:run-1:quiet'))
    expect(quiet).toHaveLength(1)
    expect(quiet[0]!.text).toMatch(/progress is uncertain/)

    // A long quiet spell that ends idle is judged by the idle grace from then, not by the silence before it.
    h.see(idle)
    await h.watchdog.run()
    expect(h.sends).toEqual([])
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    expect(h.sends).toHaveLength(1)
    expect(h.sends[0]!.text).toMatch(/Status only/)
  })

  it('treats background work as protected even when the turn itself reads idle', async () => {
    h.watchdog.track(run())
    h.see({ state: 'idle', activeBackground: true })
    h.advance(OPTIONS.idleGraceMs * 5)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.sends).toEqual([])
    expect(h.failures).toEqual([])
  })
})

describe('an observation that does not answer', () => {
  it('treats a timed-out or failed observation as unknown and never authorizes recovery from it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    h.watchdog.track(run())
    const never = deferred<WatchObservation>()
    h.gate(never.promise)
    const pass = h.watchdog.run()
    await vi.advanceTimersByTimeAsync(OPTIONS.probeTimeoutMs)
    await pass
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.sends).toEqual([])
    expect(h.failures).toEqual([])

    // A late answer to an abandoned probe is not acted on either.
    never.resolve(idle)
    await Promise.resolve()
    h.gate(undefined)
    h.host.observe = async () => { throw new Error('the session host went away') }
    h.advance(OPTIONS.idleGraceMs * 2)
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.failures).toEqual([])
  })

  it('clears an idle sighting when the next pass cannot see the worker, so no grace accumulates across blindness', async () => {
    h.watchdog.track(run())
    h.see(idle)
    await h.watchdog.run()
    expect(h.record('run-1').idleSince).toBe(START)

    h.advance(OPTIONS.idleGraceMs)
    h.see({ state: 'unknown' })
    await h.watchdog.run()
    expect(h.record('run-1').idleSince).toBeUndefined()
    expect(h.record('run-1').state).toBe('tracking')
    expect(h.sends).toEqual([])
  })

  it('does not spend the response window on time it could not see, so blindness is never mistaken for a stall', async () => {
    h.watchdog.track(run({ ticketId: 'ticket-1' }))
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    expect(h.sends).toHaveLength(1)

    // Blind for far longer than the response window: the unanswered message is not evidence of anything.
    h.advance(OPTIONS.responseMs * 5)
    h.see({ state: 'unknown' })
    await h.watchdog.run()
    expect(h.record('run-1')).toMatchObject({ state: 'probing', recoveries: 0 })
    expect(h.sends).toHaveLength(1)
    expect(h.notices.some(item => item.id.startsWith('worker-watch:run-1:stalled'))).toBe(false)

    // Only idle time the watchdog actually watched counts, so the window is still open afterwards.
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.responseMs - 1)
    await h.watchdog.run()
    expect(h.record('run-1').recoveries).toBe(0)
    h.advance(1)
    await h.watchdog.run()
    expect(h.record('run-1').recoveries).toBe(1)
  })
})

describe('durability across a restart', () => {
  it('keeps one record per run, ignores a duplicate track, and leaves a completed run alone', async () => {
    h.watchdog.track(run())
    h.watchdog.track(run())
    expect(h.record('run-1').history).toHaveLength(1)
    h.see(answer('Done.'))
    await h.watchdog.run()
    const completed = h.record('run-1')
    expect(completed.state).toBe('completed')

    // The same file, a new instance: exactly what a restart looks like to this component.
    const notices = h.notices.length
    const restart = new WorkerWatchdog(h.host, () => OPTIONS)
    restart.track(run())
    await restart.run()
    expect(restart.list()).toHaveLength(1)
    expect(restart.list()[0]!.state).toBe('completed')
    expect(restart.list()[0]!.history).toEqual(completed.history)
    expect(h.notices).toHaveLength(notices)
    expect(h.sends).toEqual([])
  })

  it('preserves a spent recovery across store reopen, replayed hand-off and an active turn', async () => {
    h.watchdog.track(run())
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    h.advance(OPTIONS.responseMs)
    await h.watchdog.run()
    expect(h.record('run-1')).toMatchObject({ recoveries: 1, awaitingAnswer: true })
    await h.watchdog.dispose()
    const reopened = h.reopen()
    const restart = new WorkerWatchdog({ ...h.host, store: reopened }, () => OPTIONS)
    try {
      restart.track(run({ startedAt: h.clock, from: 100 }))
      expect(restart.list()).toHaveLength(1)
      expect(restart.list()[0]).toMatchObject({ recoveries: 1, awaitingAnswer: true, run: { from: 4, startedAt: START } })
      h.see(running())
      h.advance(OPTIONS.responseMs * 100)
      await restart.run()
      expect(restart.list()[0]).toMatchObject({ recoveries: 1, awaitingAnswer: true, idleAfterSendMs: 0 })
      h.see(idle)
      await restart.run()
      h.advance(OPTIONS.responseMs)
      await restart.run()
      expect(restart.list()[0]?.state).toBe('failed')
      expect(h.sends.filter(item => item.id.includes(':resume:'))).toHaveLength(1)
      expect(h.failures).toEqual(['Watchdog recovery budget exhausted'])
      restart.track(run())
      await restart.run()
      expect(h.sends.filter(item => item.id.includes(':resume:'))).toHaveLength(1)
    } finally { await restart.dispose() }
  })

  it('retains an ambiguous resume intent across a busy interval and retries the same id', async () => {
    h.watchdog.track(run())
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    h.failSends(new Error('delivery outcome unknown'))
    h.advance(OPTIONS.responseMs)
    await h.watchdog.run()
    expect(h.record('run-1')).toMatchObject({ recoveries: 1, pending: { id: 'worker-watch:run-1:resume:1', attempts: 1 } })
    h.see(running())
    h.advance(OPTIONS.responseMs * 10)
    await h.watchdog.run()
    expect(h.record('run-1')).toMatchObject({ recoveries: 1, pending: { id: 'worker-watch:run-1:resume:1', attempts: 1 } })
    h.failSends(undefined)
    h.see(idle)
    const restart = new WorkerWatchdog(h.host, () => OPTIONS)
    restart.track(run())
    await restart.run()
    expect(h.sends.at(-1)?.id).toBe('worker-watch:run-1:resume:1')
    expect(h.record('run-1')).toMatchObject({ recoveries: 1, awaitingAnswer: true })
  })

  it('re-sends a persisted intent after a restart without repeating its incident notice', async () => {
    h.watchdog.track(run())
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    h.failSends(new Error('the worker session was restarting'))
    await h.watchdog.run()
    const before = h.record('run-1')
    expect(before.pending).toMatchObject({ kind: 'probe', attempts: 1 })

    h.failSends(undefined)
    const restart = new WorkerWatchdog(h.host, () => OPTIONS)
    await restart.run()
    const after = restart.list()[0]!
    expect(after.pending).toBeUndefined()
    expect(after.responseAt).toBe(h.clock)
    expect(after.history).toEqual(before.history)
    expect(h.notices.filter(item => item.id.startsWith('worker-watch:run-1:idle'))).toHaveLength(1)
    expect(h.sends.map(item => item.id)).toEqual(['worker-watch:run-1:probe:2'])
  })
})

describe('single flight and lifecycle', () => {
  it('shares one pass between concurrent callers and one observation per run', async () => {
    h.watchdog.track(run())
    h.watchdog.track(run({ id: 'run-2', title: 'worker-b · Second' }))
    h.see(running())
    const gate = deferred<WatchObservation>()
    h.gate(gate.promise)
    const first = h.watchdog.run()
    const second = h.watchdog.run()
    expect(h.watchdog.run()).toBe(first)
    expect(h.observed).toEqual(['run-1'])
    gate.resolve(running())
    await Promise.all([first, second])
    // The second run is reached only after the first, and no run is observed twice for one pass.
    expect(h.observed.sort()).toEqual(['run-1', 'run-2'])

    h.gate(undefined)
    await Promise.all([h.watchdog.run(), h.watchdog.run(), h.watchdog.run()])
    expect(h.observed).toHaveLength(4)
  })

  it('holds every pass while the operator stopped work or the plugin is closing, and dispose waits for a pass', async () => {
    h.watchdog.track(run())
    h.stop(true)
    await h.watchdog.run()
    expect(h.observed).toEqual([])
    h.stop(false)
    h.close(true)
    await h.watchdog.run()
    expect(h.observed).toEqual([])
    h.close(false)

    const gate = deferred<WatchObservation>()
    h.gate(gate.promise)
    const pass = h.watchdog.run()
    let done = false
    const disposing = h.watchdog.dispose().then(() => { done = true })
    await Promise.resolve()
    expect(done).toBe(false)
    gate.resolve(running())
    await Promise.all([pass, disposing])
    expect(done).toBe(true)
    // After disposal the timer is gone and further passes are refused.
    await h.watchdog.run()
    expect(h.observed).toHaveLength(1)
  })

  it('never rewrites a run that a later instance finished while an earlier send was still in flight', async () => {
    h.watchdog.track(run())
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    // An earlier instance holds its probe open; a new instance over the same store is the process that took over.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const original = h.host.send
    h.host.send = async (item, id, text) => { await held; await original(item, id, text) }
    const earlier = h.watchdog.run()
    await vi.waitFor(() => { if (!h.record('run-1').pending) throw new Error('not sent yet') })

    const later = new WorkerWatchdog(h.host, () => OPTIONS)
    later.track(run())
    h.see(answer('Finished while the earlier probe was in flight.'))
    await later.run()
    expect(h.record('run-1').state).toBe('completed')

    release()
    await earlier
    const record = h.record('run-1')
    expect(record.state).toBe('completed')
    expect(record.pending).toBeUndefined()
    expect(record.awaitingAnswer).toBeUndefined()
    expect(record.responseAt).toBeUndefined()
    expect(h.failures).toEqual([])
  })

  it('runs a pass from its own timer at the configured interval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    h.watchdog.track(run())
    h.see(running())
    h.watchdog.start()
    h.watchdog.start()
    await vi.advanceTimersByTimeAsync(OPTIONS.intervalMs - 1)
    expect(h.observed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(h.observed).toEqual(['run-1'])
    await vi.advanceTimersByTimeAsync(OPTIONS.intervalMs)
    expect(h.observed).toEqual(['run-1', 'run-1'])
    await h.watchdog.dispose()
    await vi.advanceTimersByTimeAsync(OPTIONS.intervalMs * 3)
    expect(h.observed).toHaveLength(2)
  })
})

/**
 * The regression this file was extended for: the Router received the same session's `worker_stalled` repeatedly with
 * `handed_at` from four different days, while that worker was answering within seconds. Each of those was a durable
 * record from an earlier deployment, re-read as freshly idle on the next start. These cases pin the two decisions that
 * stop it — an inherited record is never announced, and a notice is only handed over after a fresh read agrees.
 */
describe('a deployment that inherits history', () => {
  /** One observation per session, so a worker can be running while another is idle in the same pass. */
  const perSession = (map: Record<string, WatchObservation>) => { h.host.observe = async item => map[item.sessionId] ?? idle }

  it('announces nothing for hand-offs an earlier deployment watched, and still alerts on its own', async () => {
    // What a restart inherits: three records from days ago. Two workers are idle, one is running.
    h.watchdog.track(run({ id: 'old-1', sessionId: 'session-a', startedAt: START - 4 * 86_400_000 }))
    h.watchdog.track(run({ id: 'old-2', sessionId: 'session-b', startedAt: START - 3 * 86_400_000 }))
    h.watchdog.track(run({ id: 'old-3', sessionId: 'session-c', startedAt: START - 2 * 86_400_000 }))
    h.advance(60 * 60_000)

    // The restart: a new instance over the same store, which is exactly what a plugin reload looks like here.
    const restart = new WorkerWatchdog(h.host, () => OPTIONS)
    perSession({ 'session-a': idle, 'session-b': running(), 'session-c': idle, 'session-d': idle })
    // The one hand-off this deployment took itself, after it started.
    restart.track(run({ id: 'new-1', sessionId: 'session-d', startedAt: h.clock }))

    await restart.run()
    h.advance(OPTIONS.idleGraceMs)
    await restart.run()

    // Not one notice for the inherited three, idle or not; exactly one for the hand-off this deployment witnessed.
    expect(h.notices.map(item => item.id)).toEqual(['worker-watch:new-1:idle:2'])
    expect(h.sends.map(item => item.id)).toEqual(['worker-watch:new-1:probe:2'])
    expect(restart.list().filter(item => item.historical === true).map(item => item.run.id).sort()).toEqual(['old-1', 'old-2', 'old-3'])
    // Retiring them is a decision on the record, not an entry pretending a state changed: no probe, no notice, and no
    // history line that a later reader could mistake for something the watchdog observed.
    expect(restart.list().filter(item => item.run.id !== 'new-1').map(item => item.state)).toEqual(['tracking', 'tracking', 'tracking'])
    expect(restart.list().find(item => item.run.id === 'old-1')!.history).toHaveLength(1)
  })

  it('finishes an intent an earlier deployment left in flight without announcing anything new', async () => {
    h.watchdog.track(run({ id: 'old-1', sessionId: 'session-a' }))
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    // The probe was decided and announced by this deployment, then could not be delivered: work in flight, not history.
    h.failSends(new Error('the host was restarting'))
    await h.watchdog.run()
    expect(h.record('old-1').pending).toMatchObject({ kind: 'probe', attempts: 1 })
    const announced = h.notices.length

    h.failSends(undefined)
    h.advance(60 * 60_000)
    const restart = new WorkerWatchdog(h.host, () => OPTIONS)
    await restart.run()

    // The intent is finished, and the incident it belongs to is not announced a second time.
    expect(h.sends.map(item => item.id)).toEqual(['worker-watch:old-1:probe:2'])
    expect(h.notices).toHaveLength(announced)
    expect(restart.list()[0]).toMatchObject({ historical: true, awaitingAnswer: true })
  })

  it('drops a decided notice when a fresh read finds the worker running again', async () => {
    h.watchdog.track(run())
    // The pass that decides is looking at a stale answer: by the time the notice would leave, the worker is working.
    const reads: WatchObservation[] = [idle, idle, running()]
    h.host.observe = async () => reads.shift() ?? running()
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()

    expect(h.notices).toEqual([])
    expect(h.sends).toEqual([])
    expect(h.record('run-1').alert).toBeUndefined()
    expect(h.record('run-1').history.map(item => item.reason))
      .toContain('Notice dropped: the worker was running again when the notice was about to be sent')
  })

  it('speaks once per idle interval and re-arms only after the worker moves on', async () => {
    h.watchdog.track(run())
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    const announced = h.record('run-1')
    expect(announced.announcedIdleAt).toBe(announced.idleSince)
    expect(h.notices.filter(item => item.id.includes(':idle:'))).toHaveLength(1)

    // More passes over the same silence add nothing.
    h.advance(1)
    await h.watchdog.run()
    h.advance(OPTIONS.responseMs - 1)
    await h.watchdog.run()
    expect(h.notices.filter(item => item.id.includes(':idle:'))).toHaveLength(1)

    // Work ends the interval, so a later one is free to speak.
    h.see(running())
    await h.watchdog.run()
    expect(h.record('run-1').announcedIdleAt).toBeUndefined()
  })
})

describe('a turn that ended without completing', () => {
  it('hands the outcome to the Router once, retires the run, and never sends a probe or resumes it', async () => {
    h.watchdog.track(run())
    h.see(abandoned({ answer: 'Found the cause, still unverified.' }))
    await h.watchdog.run()
    expect(h.abandons).toEqual([{ run: run(), evidence: cut({ answer: 'Found the cause, still unverified.' }), announced: true }])
    expect(h.record('run-1').state).toBe('completed')
    expect(h.record('run-1').history.at(-1)?.reason).toContain('ended (aborted) without completing')
    expect(h.sends).toEqual([])

    // The record is terminal, so further passes — and any stale probe answer arriving late — cannot reopen it.
    h.see(idle)
    await h.watchdog.run()
    expect(h.abandons).toHaveLength(1)
    expect(h.record('run-1').history.filter(item => item.state === 'completed')).toHaveLength(1)
  })

  it('clears an intervention that was already in flight, since the turn can no longer answer one', async () => {
    h.watchdog.track(run())
    h.see(idle)
    await h.watchdog.run()
    h.advance(OPTIONS.idleGraceMs)
    await h.watchdog.run()
    expect(h.record('run-1').awaitingAnswer).toBe(true)

    h.see(abandoned())
    await h.watchdog.run()
    const record = h.record('run-1')
    expect(record.state).toBe('completed')
    expect(record.pending).toBeUndefined()
    expect(record.awaitingAnswer).toBeUndefined()
    expect(record.alert).toBeUndefined()
  })

  it('prefers a completed turn that answered after the abandoned one', async () => {
    h.watchdog.track(run())
    h.see({ state: 'idle', answer: 'Fixed and verified.', turn: 3, turnCompleted: true, abandoned: cut({ turn: 2, superseded: true }) })
    await h.watchdog.run()
    expect(h.abandons).toEqual([])
    expect(h.notices).toEqual([{
      id: workerCompletionKey({ routerId: 'router-1', workerId: 'session-1', turn: 3 }),
      text: 'Fixed and verified.',
    }])
  })

  it.each([
    ['ticket runs, whose executor already reports through the ticket', () => run({ ticketId: 'ticket-1', assignmentId: 'a-1' })],
    ['hand-offs that expect no answer', () => run({ expectsAnswer: false })],
    ['turns older than the baseline this hand-off adopted', () => run({ baselineTurn: 5 })],
  ])('retires quietly without telling the Router: %s', async (_label, make) => {
    h.watchdog.track(make())
    h.see(abandoned({ turn: 1 }))
    await h.watchdog.run()
    expect(h.abandons).toEqual([])
    expect(h.record('run-1').state).toBe('completed')
    expect(h.record('run-1').history.at(-1)?.reason).toContain('before this hand-off could report it')
  })

  it('adopts its first seen turn as the baseline instead of announcing it', async () => {
    h.watchdog.track(run({ baselineTurn: undefined }))
    h.see(abandoned({ turn: 6 }))
    await h.watchdog.run()
    expect(h.abandons).toEqual([])
    expect(h.record('run-1').run.baselineTurn).toBe(6)
    expect(h.record('run-1').state).toBe('completed')
  })

  it('retires a run it inherited without announcing an ending it did not witness', async () => {
    h.watchdog.track(run({ startedAt: START - 1 }))
    await h.watchdog.run()
    expect(h.abandons).toEqual([])

    h.see(abandoned())
    await h.watchdog.run()
    expect(h.abandons).toEqual([{ run: expect.objectContaining({ id: 'run-1' }), evidence: cut(), announced: false }])
    expect(h.record('run-1').state).toBe('completed')
  })

  it('still retires the run when this host has no abandonment listener', async () => {
    h.watchdog.track(run())
    h.host.abandon = undefined
    h.see(abandoned())
    await h.watchdog.run()
    expect(h.record('run-1').state).toBe('completed')
  })
})
