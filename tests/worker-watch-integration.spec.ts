/**
 * The watchdog end to end: the real `probeAgent` against a host that behaves the way DSH's session controller does,
 * the real `WorkerWatchdog`, and a real `Store`. The three cases the mechanism exists for are the three the Router met
 * in one night, and each is asserted from the durable record and from the notice that was actually queued:
 *
 * 1. **It finished and reported.** Nothing is said, and the run closes as completed.
 * 2. **The turn ended, with nothing.** No report, an idle conversation, an answer that never came. The status request
 *    goes out, and when that is ignored the Router hears about it and the original assignment is re-driven once.
 * 3. **The conversation is gone.** `session/not-found` twice, over the confirm window, ends the run as failed — but a
 *    single sighting, and any timeout, only starts the confirmation rather than concluding it.
 *
 * The fourth case is the one that must never regress: a worker that is still running, however long, and one whose shell
 * jobs outlive its turn, are never touched. A mechanism that interrupts long work is worse than the silence it fixes.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { completedWorkerTurn, probeAgent, reportedAssignment, watchOptions, watchedRun, type Probed } from '../src/app/watch-host.ts'
import type { Ticket } from '../src/core/model.ts'
import { workerCompletionKey } from '../src/app/worker-completion.ts'
import { WorkerWatchdog, type WatchHost, type WatchOptions, type WatchRun } from '../src/app/worker-watchdog.ts'
import { SettingsSchema } from '../src/policy.ts'

const START = Date.parse('2026-11-26T12:00:00.000Z')
const MINUTE = 60_000
const OPTIONS: WatchOptions = { intervalMs: 15_000, idleGraceMs: 5 * MINUTE, quietMs: 20 * MINUTE,
  probeTimeoutMs: 5_000, responseMs: 10 * MINUTE, maxRecoveries: 1 }

let cleanup: (() => void)[] = []
afterEach(() => { for (const run of cleanup.reverse()) run(); cleanup = [] })

/** A Session, as DSH reports one: its status, its committed events, and whether a job still runs for it. */
type EventInput = { type: string; seq?: number; time?: number; text?: string; turn?: number; reason?: string; interrupted?: true; tool?: boolean }
function session(id: string, over: { status?: 'idle' | 'running'; events?: readonly EventInput[]; job?: boolean; queued?: boolean } = {}) {
  return {
    id,
    status: over.status ?? 'idle',
    jobRunning: over.job ?? false,
    inbox: { nextTurn: over.queued ? [{}] : [], nextStep: [] },
    session: { id, snapshotEvents: () => (over.events ?? []).map((event, index) => ({
      type: event.type, seq: event.seq ?? index, time: event.time ?? START,
      data: { turn: event.turn ?? 1,
        ...event.type === 'turn/end' ? { reason: { kind: event.reason ?? 'completed' } } : {},
        ...event.type === 'assistant/message' ? { interrupted: event.interrupted, message: { content: [
          { type: 'text', text: event.text ?? '' }, ...event.tool ? [{ type: 'tool-call', id: 'call-1', name: 'test', arguments: '{}' }] : [],
        ] } } : {},
      },
    })) },
  }
}

/** A context shaped like the one `probeAgent` reads: `sessionController.resolveAgent` and, optionally, a job registry. */
function contextOf(lookup: (id: string) => unknown, predicate?: (id: string) => boolean) {
  return {
    sessionController: {
      resolveAgent: async (id: string) => {
        const found = lookup(id)
        return found ? { agent: found } : { error: { code: 'session/not-found' } }
      },
    },
    ...predicate === undefined ? {} : { jobs: { list: (caller: string) => [{ status: predicate(caller) ? 'running' : 'done' }] } },
  } as never
}

/** A watchdog over a real Store, with the probe, the send and the notice all observable. */
function harness(directory: string, lookup: (id: string) => unknown, predicate?: (id: string) => boolean,
  tickets: { get(id: string): Ticket | undefined } = { get: () => undefined }) {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  cleanup.push(() => store.close())
  const sent: { id: string; text: string }[] = []
  const notices: { id: string; text: string }[] = []
  const failures: { id: string; reason: string }[] = []
  const observations: Probed[] = []
  let clock = START
  const ctx = contextOf(lookup, predicate)
  const host: WatchHost = {
    store,
    observe: async run => {
      const seen = await probeAgent({ context: ctx }, run, OPTIONS.probeTimeoutMs)
      observations.push(seen)
      return { state: seen.state, ...seen.activeBackground === undefined ? {} : { activeBackground: seen.activeBackground },
        ...seen.lastActivity === undefined ? {} : { lastActivity: seen.lastActivity },
        ...seen.answer === undefined ? {} : { answer: seen.answer },
        ...seen.turn === undefined ? {} : { turn: seen.turn },
        ...seen.turnCompleted === undefined ? {} : { turnCompleted: seen.turnCompleted },
        // The same wiring `Runtime` uses: a ticket run's result is the Executor's report, not the conversation.
        ...reportedAssignment(tickets, run) ? { reported: true } : {} }
    },
    send: async (_run, id, text) => { sent.push({ id, text }) },
    notify: (_run, id, text) => { notices.push({ id, text }) },
    complete: (run, turn, text) => { notices.push({ id: workerCompletionKey({ routerId: run.routerId, workerId: run.sessionId, turn }), text }) },
    fail: (run, reason) => { failures.push({ id: run.id, reason }) },
    stopped: () => false,
    closing: () => false,
    now: () => clock,
  }
  const watchdog = new WorkerWatchdog(host, () => OPTIONS)
  return { store, watchdog, sent, notices, failures, observations,
    /** Move the clock, which is what a threshold crossing is. */
    at: (ms: number) => { clock = START + ms },
    record: (id: string) => watchdog.list().find(item => item.run.id === id) }
}

const run = (over: Partial<WatchRun> = {}): WatchRun => ({ id: 'watch-1', sessionId: 'session-worker-1', routerId: 'session-router',
  title: 'Fix the parser', from: 0, startedAt: START, baselineTurn: -1, ...over })

describe('the three cases, through the real probe and the real record', () => {
  const open = () => { const directory = mkdtempSync(join(tmpdir(), 'watch-e2e-')); cleanup.push(() => rmSync(directory, { recursive: true, force: true })); return directory }

  it('says nothing about a worker that answered, and closes the run as completed', async () => {
    const h = harness(open(), () => session('session-worker-1', { events: [
      { type: 'turn/start' }, { type: 'user/message', time: START },
      { type: 'assistant/message', time: START + MINUTE, text: 'Fixed the parser and the tests pass.' },
      { type: 'turn/end', time: START + MINUTE }] }))
    h.watchdog.track(run())
    h.at(2 * MINUTE)
    await h.watchdog.run()
    expect(h.sent).toEqual([])
    // No stall, no request, no failure. The one message is the answer itself, delivered because the Router never got it
    // (this conversation was handed work by a tool call whose relay is the very thing that can be lost).
    expect(h.notices.map(item => item.id)).toEqual([workerCompletionKey({ routerId: 'session-router', workerId: 'session-worker-1', turn: 1 })])
    expect(h.notices[0]?.text).toBe('Fixed the parser and the tests pass.')
    expect(h.record('watch-1')).toMatchObject({ state: 'completed' })
    // The probe saw an idle conversation that had answered, which is what makes the closure a fact rather than a guess.
    expect(h.observations[0]).toMatchObject({ state: 'idle', turn: 1, turnCompleted: true, answer: 'Fixed the parser and the tests pass.' })
  })

  it('ignores a reused worker’s earlier completed answer and activity before the hand-off seq', async () => {
    const h = harness(open(), () => session('session-worker-1', { events: [
      { type: 'turn/start', turn: 1 },
      { type: 'assistant/message', turn: 1, text: 'The previous assignment passed.', time: START + MINUTE },
      { type: 'turn/end', turn: 1, time: START + MINUTE },
    ] }))
    h.watchdog.track(run({ from: 3 }))
    h.at(15_000)
    await h.watchdog.run()
    expect(h.observations[0]).toMatchObject({ state: 'idle', answer: '', turnCompleted: false })
    expect(h.observations[0]?.lastActivity).toBeUndefined()
    expect(h.record('watch-1')).toMatchObject({ state: 'tracking', lastActivity: START })
    expect(h.notices).toEqual([])
    expect(h.sent).toEqual([])
  })

  it('accepts only the new completed turn of a reused worker after a nonzero hand-off seq', async () => {
    const worker = session('session-worker-1', { events: [
      { type: 'turn/start', turn: 1 }, { type: 'assistant/message', turn: 1, text: 'Old result.' }, { type: 'turn/end', turn: 1 },
      { type: 'turn/start', turn: 2 }, { type: 'assistant/message', turn: 2, text: 'New result verified.' }, { type: 'turn/end', turn: 2 },
    ] })
    expect(completedWorkerTurn(worker.session.snapshotEvents() as never, 3)).toEqual({ turn: 2, answer: 'New result verified.' })
    const h = harness(open(), () => worker)
    h.watchdog.track(run({ from: 3 }))
    h.at(15_000)
    await h.watchdog.run()
    expect(h.record('watch-1')?.state).toBe('completed')
    expect(h.observations[0]).toMatchObject({ turn: 2, turnCompleted: true, answer: 'New result verified.' })
    expect(h.notices).toEqual([{ id: workerCompletionKey({ routerId: 'session-router', workerId: 'session-worker-1', turn: 2 }), text: 'New result verified.' }])
  })

  it.each(['running', 'idle'] as const)('does not complete from commentary in an unfinished %s turn', async status => {
    const h = harness(open(), () => session('session-worker-1', { status, events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'The parser change is ready; checking the tests.' },
    ] }))
    h.watchdog.track(run())
    h.at(15_000)
    await h.watchdog.run()
    expect(h.record('watch-1')?.state).toBe('tracking')
    expect(h.observations[0]).toMatchObject({ answer: '', turnCompleted: false })
    expect(h.sent).toEqual([])
    expect(h.notices).toEqual([])
  })

  it.each(['aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked'])('does not accept a turn ended as %s', async reason => {
    const ctx = contextOf(() => session('session-worker-1', { events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'The first change is ready.' }, { type: 'turn/end', reason },
    ] }))
    expect(await probeAgent({ context: ctx }, run(), 1_000)).toMatchObject({ state: 'idle', answer: '', turnCompleted: false })
  })

  it.each([
    { interrupted: true as const }, { tool: true }, { turn: 2 },
  ])('refuses an interrupted, tool-calling or mismatched final message: %j', async message => {
    const ctx = contextOf(() => session('session-worker-1', { events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'The first change is ready.', ...message }, { type: 'turn/end' },
    ] }))
    expect(await probeAgent({ context: ctx }, run(), 1_000)).toMatchObject({ answer: '', turnCompleted: false })
  })

  it('requires the latest turn to complete even when an earlier post-handoff turn finished', async () => {
    const ctx = contextOf(() => session('session-worker-1', { events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'First pass finished.' }, { type: 'turn/end' },
      { type: 'turn/start', turn: 2 }, { type: 'assistant/message', turn: 2, text: 'Second pass in progress.' },
    ] }))
    expect(await probeAgent({ context: ctx }, run(), 1_000)).toMatchObject({ answer: '', turnCompleted: false })
  })

  it('finds the current turn start before the bounded tail without including historical answers', async () => {
    const ctx = contextOf(() => session('session-worker-1', { events: [
      { type: 'turn/start' }, ...Array.from({ length: 450 }, () => ({ type: 'tool/result' })),
      { type: 'assistant/message', text: 'Fixed and tested after the long tool run.' }, { type: 'turn/end' },
    ] }))
    expect(await probeAgent({ context: ctx }, run(), 1_000)).toMatchObject({ turnCompleted: true, answer: 'Fixed and tested after the long tool run.' })
  })

  it('keeps queued input active even after a genuine completed turn', async () => {
    const h = harness(open(), () => session('session-worker-1', { queued: true, events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'First pass finished.' }, { type: 'turn/end' },
    ] }))
    h.watchdog.track(run())
    for (const minute of [1, 30, 120]) { h.at(minute * MINUTE); await h.watchdog.run() }
    expect(h.observations[0]).toMatchObject({ state: 'running', turnCompleted: false, answer: '' })
    expect(h.record('watch-1')?.state).toBe('tracking')
    expect(h.sent).toEqual([])
    expect(h.failures).toEqual([])
  })

  it('leaves a final answer open while its background work runs, then accepts it when the work ends', async () => {
    let active = true
    const h = harness(open(), () => session('session-worker-1', { events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'All checks passed.' }, { type: 'turn/end' },
    ] }), () => active)
    h.watchdog.track(run())
    h.at(MINUTE)
    await h.watchdog.run()
    expect(h.observations[0]).toMatchObject({ state: 'running', activeBackground: true, answer: '', turnCompleted: false })
    expect(h.record('watch-1')?.state).toBe('tracking')
    expect(h.notices).toEqual([])
    expect(h.sent).toEqual([])
    active = false
    await h.watchdog.run()
    expect(h.record('watch-1')?.state).toBe('completed')
    expect(h.notices.map(item => item.id)).toEqual([workerCompletionKey({ routerId: 'session-router', workerId: 'session-worker-1', turn: 1 })])
  })

  it.each(['jobs', 'snapshot', 'seq', 'status'] as const)('records unknown when %s evidence is unreadable', async fault => {
    const worker = session('session-worker-1', { events: [
      { type: 'turn/start' }, { type: 'assistant/message', text: 'All checks passed.' }, { type: 'turn/end', seq: fault === 'seq' ? 20 : 2 },
    ] })
    if (fault === 'snapshot') worker.session.snapshotEvents = () => { throw new Error('snapshot unavailable') }
    const ctx = { ...(contextOf(() => fault === 'status' ? { ...worker, status: 'disposed' } : worker) as object),
      ...fault === 'jobs' ? { jobs: { list: () => { throw new Error('jobs unavailable') } } } : {},
    } as never
    const seen = await probeAgent({ context: ctx }, run(), 1_000)
    expect(seen.state).toBe('unknown')
    expect(seen.turnCompleted).not.toBe(true)
    expect(seen.answer).toBeUndefined()
  })

  it('asks an idle worker that said nothing, then reports it and re-drives the original assignment once', async () => {
    const h = harness(open(), () => session('session-worker-1', { events: [{ type: 'user/message', time: START }] }))
    h.watchdog.track(run())

    // Inside the grace window: nothing is said, because a worker that just ended its turn may still be writing. The window
    // runs from the first pass that actually saw the conversation idle, not from the hand-off: a worker that was busy for
    // an hour and then stopped silently must still get its full grace.
    h.at(4 * MINUTE)
    await h.watchdog.run()
    expect(h.sent).toEqual([])
    expect(h.notices).toEqual([])

    // Past it: the status request goes out before anything is re-driven or reported as a failure.
    h.at(10 * MINUTE)
    await h.watchdog.run()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.id).toBe('worker-watch:watch-1:probe:2')
    expect(h.sent[0]?.text).toContain('Status only')
    // The Router is told what happened rather than left to wonder, and the wording is an observation.
    expect(h.notices.map(item => item.id)).toEqual(['worker-watch:watch-1:idle:2'])
    expect(h.notices[0]?.text).toContain('idle without a result')
    expect(h.record('watch-1')?.state).toBe('probing')

    // Still nothing ten minutes after that: stalled, reported, and the original assignment resumed exactly once.
    h.at(21 * MINUTE)
    await h.watchdog.run()
    expect(h.notices.map(item => item.id)).toContain('worker-watch:watch-1:stalled:0')
    expect(h.record('watch-1')).toMatchObject({ state: 'recovering', recoveries: 1 })
    const resume = h.sent.at(-1)
    expect(resume?.id).toBe('worker-watch:watch-1:resume:1')
    expect(resume?.text).toContain('Resume your original assignment')
    expect(resume?.text).toContain('Do not start a different assignment')

    // And when the resume is ignored too, it stops re-driving and ends the run with a reason.
    h.at(45 * MINUTE)
    await h.watchdog.run()
    expect(h.record('watch-1')?.state).toBe('failed')
    expect(h.failures).toEqual([{ id: 'watch-1', reason: expect.stringContaining('budget exhausted') }])
    expect(h.notices.map(item => item.id)).toContain('worker-watch:watch-1:failed')
  })

  it('takes the Executor report as the result a ticket run needs, so a reported worker is completed and never stalled', async () => {
    const assignment = { id: 'assignment-1', sessionId: 'session-worker-1', state: 'running',
      createdAt: new Date(START - 1_000).toISOString(),
      report: { state: 'completed', summary: 'Fixed the parser and the tests pass.', at: new Date(START + 2 * MINUTE).toISOString() } }
    const ticket = { id: 'ticket-1', assignments: [assignment] } as unknown as Ticket
    const h = harness(open(), () => session('session-worker-1', { events: [{ type: 'user/message', time: START }] }), undefined,
      { get: id => id === 'ticket-1' ? ticket : undefined })
    h.watchdog.track(run({ ticketId: 'ticket-1', assignmentId: 'assignment-1' }))

    h.at(1 * MINUTE)
    await h.watchdog.run()
    // The conversation said nothing at all; the report is the only thing that makes this a result, and it is what the
    // probe used to drop on the floor.
    expect(h.observations[0]).toMatchObject({ state: 'idle', answer: '' })
    expect(h.record('watch-1')?.state).toBe('completed')
    expect(h.notices).toEqual([])
    expect(h.sent).toEqual([])

    // Long past every window: a completed run is never re-read as a stall.
    h.at(60 * MINUTE)
    await h.watchdog.run()
    expect(h.record('watch-1')?.state).toBe('completed')
    expect(h.notices).toEqual([])
    expect(h.sent).toEqual([])
    expect(h.failures).toEqual([])
  })

  it('does not accept the Executor silent stand-in as that report', async () => {
    const assignment = { id: 'assignment-1', sessionId: 'session-worker-1', state: 'running',
      createdAt: new Date(START - 1_000).toISOString(),
      report: { state: 'interrupted', summary: '', at: new Date(START + 2 * MINUTE).toISOString(), by: 'executor', unreported: true } }
    const ticket = { id: 'ticket-1', assignments: [assignment] } as unknown as Ticket
    const h = harness(open(), () => session('session-worker-1', { events: [{ type: 'user/message', time: START }] }), undefined,
      { get: id => id === 'ticket-1' ? ticket : undefined })
    h.watchdog.track(run({ ticketId: 'ticket-1', assignmentId: 'assignment-1' }))

    h.at(1 * MINUTE)
    await h.watchdog.run()
    // The stand-in says only that the turn ended with nothing, which is exactly the case that is not a report.
    expect(h.record('watch-1')?.state).toBe('tracking')
    expect(h.notices).toEqual([])
  })

  it('confirms a vanished conversation twice before failing it, and never on a timeout', async () => {
    const directory = open()
    const h = harness(directory, () => undefined)
    h.watchdog.track(run())

    // First sighting: reported as being checked, not as a failure.
    h.at(1 * MINUTE)
    await h.watchdog.run()
    expect(h.observations[0]?.state).toBe('missing')
    expect(h.notices.map(item => item.id)).toEqual(['worker-watch:watch-1:missing:2'])
    expect(h.failures).toEqual([])

    // Second sighting, still inside the confirm window: still not a failure.
    h.at(3 * MINUTE)
    await h.watchdog.run()
    expect(h.failures).toEqual([])

    // Past it: now it is a fact, with the reason recorded for the Router.
    h.at(12 * MINUTE)
    await h.watchdog.run()
    expect(h.record('watch-1')?.state).toBe('failed')
    expect(h.failures[0]?.reason).toContain('missing')
  })

  it('treats a host that cannot answer as unknown, which never becomes a failure', async () => {
    const h = harness(open(), () => session('session-worker-1'), () => false)
    // A controller that never settles is a busy host; the probe's own deadline is what turns it into `unknown`.
    const slow = { sessionController: { resolveAgent: () => new Promise(() => {}) } } as never
    const seen = await probeAgent({ context: slow }, run(), 50)
    expect(seen.state).toBe('unknown')
    expect(seen.detail).toContain('did not answer')
    // And an existing run stays exactly where it was through such a pass.
    h.watchdog.track(run())
    h.at(30 * MINUTE)
    await h.watchdog.run()
    expect(h.failures).toEqual([])
  })
})

describe('what is never interrupted', () => {
  const open = () => { const directory = mkdtempSync(join(tmpdir(), 'watch-safe-')); cleanup.push(() => rmSync(directory, { recursive: true, force: true })); return directory }

  it('leaves a worker that is still running alone, however long it has been working', async () => {
    const h = harness(open(), () => session('session-worker-1', { status: 'running' }))
    h.watchdog.track(run())
    for (const minute of [10, 60, 240, 1440]) {
      h.at(minute * MINUTE)
      await h.watchdog.run()
    }
    // Not one message, not one failure: a long turn is the case this must not break.
    expect(h.sent).toEqual([])
    expect(h.failures).toEqual([])
    expect(h.record('watch-1')?.state).toBe('tracking')
  })

  it('counts a worker whose own background job outlives its turn as still working', async () => {
    // The turn ended, but a shell job it started is still running: the executor holds its slot, and so does this.
    const h = harness(open(), () => session('session-worker-1', { status: 'idle' }), () => true)
    h.watchdog.track(run())
    h.at(30 * MINUTE)
    await h.watchdog.run()
    expect(h.observations[0]).toMatchObject({ state: 'running', activeBackground: true })
    expect(h.sent).toEqual([])
    expect(h.failures).toEqual([])
  })

  it('says nothing at all about a hand-off that never expected an answer', async () => {
    const h = harness(open(), () => session('session-worker-1'))
    h.watchdog.track(run({ expectsAnswer: false }))
    h.at(30 * MINUTE)
    await h.watchdog.run()
    expect(h.sent).toEqual([])
    expect(h.notices).toEqual([])
    expect(h.record('watch-1')?.state).toBe('completed')
  })
})

describe('the wiring the deployment actually uses', () => {
  it('derives its windows from the watch settings, so an operator can change them without touching code', () => {
    const defaults = watchOptions(SettingsSchema.parse({}))
    expect(defaults).toMatchObject({ idleGraceMs: 5 * MINUTE, quietMs: 20 * MINUTE })
    const tuned = watchOptions(SettingsSchema.parse({ watch: { idleGraceMinutes: 30, quietMinutes: 90 } }))
    expect(tuned).toMatchObject({ idleGraceMs: 30 * MINUTE, quietMs: 90 * MINUTE })
    // The bounds a probe imposes on itself are not configurable: a host that cannot answer in ten seconds has a
    // different problem, and letting an operator raise that would only make a slow host look alive for longer.
    expect(tuned.probeTimeoutMs).toBe(10_000)
    expect(tuned.maxRecoveries).toBe(1)
  })

  it('rejects a settings value outside the range an operator could mean', () => {
    expect(() => SettingsSchema.parse({ watch: { idleGraceMinutes: 0 } })).toThrow()
    expect(() => SettingsSchema.parse({ watch: { quietMinutes: 1 } })).toThrow()
    // Its own block, so the Executor's stored shape — which migrations and every saved snapshot already carry — is
    // untouched by a setting about patience rather than about how work runs.
    expect(SettingsSchema.parse({}).executor).not.toHaveProperty('watch')
  })

  it('keeps the notice payload to the fields a Router needs', () => {
    const fields = watchedRun(run({ ticketId: 'ticket-9' }))
    expect(fields).toMatchObject({ watch: 'watch-1', session: 'session-worker-1', title: 'Fix the parser', ticket_id: 'ticket-9' })
    // The watchdog's own bookkeeping must not travel into a model's context.
    expect(Object.keys(fields)).not.toContain('pending')
    expect(Object.keys(fields)).not.toContain('history')
  })

  it('ships the mechanism in the built bundle, which is what an operator actually loads', () => {
    // A test that passes against `src/` proves nothing about the artifact the client loads: the watchdog would be
    // invisible if `tsdown` dropped it from the entry graph. This reads the built file and fails when the mechanism is
    // absent, so a build that silently omits it cannot ship.
    const built = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'index.js')
    if (!existsSync(built)) return // A checkout that has not been built yet; `pnpm build` is what proves it.
    const text = readFileSync(built, 'utf8')
    for (const symbol of ['WorkerWatchdog', 'probeAgent', 'watchOptions', 'watchedRun', 'WatchConfigSchema']) {
      expect(text, `${symbol} must be in the built bundle`).toContain(symbol)
    }
  })
})