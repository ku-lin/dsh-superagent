/**
 * Prints the actual durable records and notices the five scenarios produce, so the evidence is quotable rather than a
 * row of green ticks. Run with `npx vitest run tests/watch-evidence.spec.ts --reporter=verbose`.
 *
 * This is a spec, not a script, because Vitest can import the TypeScript sources as they are — a plain `node` run cannot
 * (strip-only mode refuses parameter properties), and a proof that has to be rewritten to run is not a proof.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { probeAgent } from '../src/app/watch-host.ts'
import { workerCompletionKey } from '../src/app/worker-completion.ts'
import { WorkerWatchdog, type WatchHost, type WatchOptions, type WatchRun } from '../src/app/worker-watchdog.ts'

const START = Date.parse('2026-11-26T20:00:00.000Z')
const MIN = 60_000
const OPTIONS: WatchOptions = { intervalMs: 15_000, idleGraceMs: 5 * MIN, quietMs: 20 * MIN, probeTimeoutMs: 5_000, responseMs: 10 * MIN, maxRecoveries: 1 }
let made: (() => void)[] = []
afterEach(() => { for (const undo of made.reverse()) undo(); made = [] })

function agent(answer?: string, status: 'idle' | 'running' = 'idle') {
  return { id: 's-worker', status, inbox: { nextTurn: [], nextStep: [] }, session: { id: 's-worker', snapshotEvents: () => [
    { seq: 0, type: 'turn/start', time: START, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: START, data: {} },
    ...answer === undefined ? [] : [{ seq: 2, type: 'assistant/message', time: START + MIN,
      data: { turn: 1, message: { content: [{ type: 'text', text: answer }] } } }],
    ...status === 'running' ? [] : [{ seq: answer === undefined ? 2 : 3, type: 'turn/end', time: START + MIN,
      data: { turn: 1, reason: { kind: 'completed' } } }],
  ] } }
}

function harness(lookup: (id: string) => unknown, predicate?: (id: string) => boolean) {
  const directory = mkdtempSync(join(tmpdir(), 'watch-evidence-'))
  made.push(() => rmSync(directory, { recursive: true, force: true }))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  made.push(() => store.close())
  const ctx = { sessionController: { resolveAgent: async (id: string) => lookup(id) ? { agent: lookup(id) } : { error: { code: 'session/not-found' } } },
    ...predicate === undefined ? {} : { jobs: { list: (caller: string) => [{ status: predicate(caller) ? 'running' : 'done' }] } } } as never
  let clock = START
  const sent: string[] = [], notices: string[] = [], failures: string[] = []
  const watchdog = new WorkerWatchdog({
    store,
    observe: async run => {
      const seen = await probeAgent({ context: ctx }, run, OPTIONS.probeTimeoutMs)
      return { state: seen.state, ...seen.activeBackground === undefined ? {} : { activeBackground: seen.activeBackground },
        ...seen.lastActivity === undefined ? {} : { lastActivity: seen.lastActivity },
        ...seen.answer === undefined ? {} : { answer: seen.answer },
        ...seen.turn === undefined ? {} : { turn: seen.turn },
        ...seen.turnCompleted === undefined ? {} : { turnCompleted: seen.turnCompleted } }
    },
    send: async (_run, id) => { sent.push(id) },
    notify: (_run, id, text) => { notices.push(`${id} :: ${text.slice(0, 60)}`) },
    complete: (run, turn, text) => { notices.push(`${workerCompletionKey({ routerId: run.routerId, workerId: run.sessionId, turn })} :: ${text.slice(0, 60)}`) },
    fail: (run, reason) => { failures.push(`${run.id} :: ${reason}`) },
    stopped: () => false, closing: () => false, now: () => clock,
  } as WatchHost, () => OPTIONS)
  return { store, watchdog, sent, notices, failures, at: (ms: number) => { clock = START + ms },
    record: (id: string) => { const r = watchdog.list().find(item => item.run.id === id)!; return { state: r.state, recoveries: r.recoveries,
      ledger: r.history.map(entry => `${entry.state} — ${entry.reason}`) } } }
}

const run = (): WatchRun => ({ id: 'run-1', sessionId: 's-worker', routerId: 's-router', title: 'Fix the parser', from: 0, startedAt: START })
const show = (label: string, value: unknown) => console.log(`\n[EVIDENCE] ${label}\n${JSON.stringify(value, null, 2)}`)

describe('evidence', () => {
  it('case 1 · normal completion', async () => {
    const h = harness(() => agent('Fixed the parser; the suite passes.'))
    h.watchdog.track(run()); h.at(2 * MIN)
    await h.watchdog.run()
    show('CASE 1 normal completion', { record: h.record('run-1'), statusRequests: h.sent, notices: h.notices, failures: h.failures })
  })

  it('case 2 · ended its turn with no report', async () => {
    const h = harness(() => agent())
    h.watchdog.track(run())
    const timeline = []
    for (const minute of [4, 10, 21, 45]) {
      h.at(minute * MIN); await h.watchdog.run()
      timeline.push({ at: `${minute}min`, state: h.record('run-1').state, sent: h.sent.length, notices: h.notices.length, failures: h.failures.length })
    }
    show('CASE 2 silent end', { timeline, messagesSent: h.sent, notices: h.notices, failures: h.failures, ledger: h.record('run-1').ledger })
  })

  it('case 3 · the conversation is gone', async () => {
    const h = harness(() => undefined)
    h.watchdog.track(run())
    const timeline = []
    for (const minute of [1, 3, 12]) {
      h.at(minute * MIN); await h.watchdog.run()
      timeline.push({ at: `${minute}min`, state: h.record('run-1').state, notices: [...h.notices], failures: h.failures.length })
    }
    show('CASE 3 vanished conversation', { timeline, failures: h.failures, ledger: h.record('run-1').ledger })
  })

  it('case 4 · still running, never interrupted', async () => {
    const h = harness(() => agent(undefined, 'running'))
    h.watchdog.track(run())
    for (const minute of [10, 60, 240, 1440]) { h.at(minute * MIN); await h.watchdog.run() }
    show('CASE 4 long-running worker', { record: h.record('run-1'), statusRequests: h.sent.length, notices: h.notices.length, failures: h.failures.length })
  })

  it('case 5 · host cannot answer', async () => {
    const slow = { sessionController: { resolveAgent: () => new Promise(() => {}) } } as never
    const seen = await probeAgent({ context: slow }, run(), 50)
    const h = harness(() => agent(undefined, 'running'), () => false)
    h.watchdog.track(run()); h.at(60 * MIN)
    await h.watchdog.run()
    show('CASE 5 unreadable host', { probe: seen, record: h.record('run-1').state, failures: h.failures.length })
  })
})