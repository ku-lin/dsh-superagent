import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import {
  WorkerIncidentLog, raiseFromAbort, raiseFromWatch, raiseFromWatchNotice, workerIncidentKey, type IncidentHost,
} from '../src/app/worker-incident.ts'
import {
  abortOf, incidentIdentity, parseIncident, questionOf, readIncidentMarkers, reauditPlan, stripIncidentMarkers,
  type IncidentSignal, type IncidentWorker, type RoundView,
} from '../src/core/worker-incident.ts'
import type { WatchRecord } from '../src/app/worker-watchdog.ts'

let directory: string
const opened: Store[] = []
const open = (file = 'state.sqlite') => { const store = new Store(join(directory, file)); opened.push(store); return store }

const AT = '2026-11-30T04:00:00.000Z'
const LATER = '2026-11-30T04:05:00.000Z'
const worker: IncidentWorker = { session: 'worker-1', router: 'router-1', title: 'runtime.ts line' }
const json = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>

/** A host that records what reached the Router, in order. */
function recordingHost(): { host: IncidentHost; sent: { requestId: string; text: string; routerId?: string }[] } {
  const sent: { requestId: string; text: string; routerId?: string }[] = []
  return { sent, host: { notifyRouter: (requestId, text, routerId) => { sent.push({ requestId, text, ...(routerId === undefined ? {} : { routerId }) }) }, now: () => Date.parse(AT) } }
}

const aborted = (over: Partial<IncidentSignal> = {}): IncidentSignal => ({ kind: 'aborted', detail: 'AbortError: the tool call was interrupted', worker, at: AT, ...over })

const activeRound = (over: Partial<RoundView> = {}): RoundView => ({ id: 'R1', phase: 'active', attempts: 1, maxAttempts: 2, run: 'run-1',
  acceptance: [{ id: 'compiles', statement: 'TypeScript compiles' }, { id: 'tests', statement: 'focused tests pass' }], ...over })

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'worker-incident-test-')) })
afterEach(() => {
  for (const store of opened.splice(0)) { try { store.close() } catch { /* closed explicitly for the reopen test */ } }
  const target = resolve(directory)
  if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1)!.startsWith('worker-incident-test-')) throw new Error('unsafe cleanup target')
  rmSync(target, { recursive: true, force: true })
})

describe('worker incidents — what counts as a problem, and how it returns', () => {
  it('an interrupted call twice is one incident with two occurrences and two demands', () => {
    const { host, sent } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const first = log.raise(aborted())
    expect(first.record).toMatchObject({ kind: 'aborted', severity: 'blocking', status: 'reaudit-pending', occurrences: 1, revision: 1 })
    expect(first.notice?.requestId).toBe(`worker-incident:${first.record.id}:1`)
    const second = log.raise(aborted({ detail: 'AbortError: the second call was interrupted', at: LATER }))
    expect(second.record.id).toBe(first.record.id)
    expect(second.record).toMatchObject({ occurrences: 2, revision: 2, severity: 'blocking' })
    expect(second.notice?.revision).toBe(2)
    expect(sent).toHaveLength(2)
    expect(sent.every(item => item.routerId === 'router-1')).toBe(true)
    const payload = json(sent[1]!.text)
    expect(payload).toMatchObject({ kind: 'worker_incident', incident_kind: 'aborted', severity: 'blocking', session: 'worker-1', occurrences: 2 })
    expect(String(payload.directive)).toContain('This is not a status report.')
    expect(String(payload.directive)).toContain('Choose one disposition')
    // The third occurrence is not a new demand: the same problem is already open.
    const third = log.raise(aborted({ detail: 'AbortError: the third call was interrupted', at: LATER }))
    expect(third.record.occurrences).toBe(3)
    expect(third.notice).toBeUndefined()
    expect(sent).toHaveLength(2)
  })

  it('the third unanswered ask escalates once, and different questions stay separate', () => {
    const { host, sent } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const answer = 'I cannot proceed.\nShould I release runtime.ts before touching the round iterator?'
    const first = log.whenUnanswered(worker, answer)!
    expect(first.record).toMatchObject({ kind: 'unanswered', severity: 'degraded', occurrences: 1 })
    expect(first.notice).toBeDefined()
    const second = log.whenUnanswered(worker, answer)!
    expect(second.record.occurrences).toBe(2)
    expect(second.notice).toBeUndefined()
    const third = log.whenUnanswered(worker, answer)!
    expect(third.record).toMatchObject({ occurrences: 3, severity: 'blocking', revision: 2 })
    expect(third.notice?.revision).toBe(2)
    expect(sent).toHaveLength(2)
    const other = log.whenUnanswered(worker, 'Done with the module. Do you want the docs too?')!
    expect(other.record.id).not.toBe(first.record.id)
    expect(log.open()).toHaveLength(2)
  })

  it('a session that ends with an unanswered question escalates it to blocking exactly once', () => {
    const { host, sent } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const raised = log.whenUnanswered(worker, 'Should I drop the vendor directory?')!
    expect(raised.record.severity).toBe('degraded')
    const concluded = log.concludeSession('worker-1')
    expect(concluded).toHaveLength(1)
    expect(concluded[0]!.record.severity).toBe('blocking')
    expect(sent).toHaveLength(2)
    expect(log.concludeSession('worker-1')).toEqual([])
  })

  it('a capability gap the worker reports itself reaches the Router without a tool', () => {
    const { host, sent } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const answer = 'I can only run on the model this session started with.\n'
      + 'INCIDENT {"kind":"capability-gap","capability":"model-switch","detail":"This session has no model-switch tool; it is running on cheap-first."}\n'
      + 'The rest of the assignment needs that switch.'
    const report = log.selfReport(worker, answer)
    expect(report.malformed).toBe(0)
    expect(report.reports).toHaveLength(1)
    expect(report.reports[0]!.record).toMatchObject({ kind: 'capability-gap', severity: 'degraded', detail: 'This session has no model-switch tool; it is running on cheap-first.' })
    expect(sent).toHaveLength(1)
    expect(json(sent[0]!.text)).toMatchObject({ incident_kind: 'capability-gap' })
  })

  it('residue is outstanding until released, and a session end makes it degraded', () => {
    const { host, sent } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const declared = log.selfReport(worker, 'Evidence gathered.\nINCIDENT {"kind":"residue","detail":"Kali VM and three listeners started for evidence","resources":[{"ref":"kali-vm-1","kind":"vm"},{"ref":"tcp:4444","kind":"listener"},{"ref":"tcp:8080","kind":"listener"},{"ref":"tcp:9000","kind":"listener"}]}')
    expect(declared.reports).toHaveLength(1)
    const record = declared.reports[0]!.record
    expect(record).toMatchObject({ kind: 'residue', severity: 'hygiene', status: 'reaudit-pending' })
    expect(record.resources).toHaveLength(4)
    expect(sent).toHaveLength(1)
    const concluded = log.concludeSession('worker-1')
    expect(concluded).toHaveLength(1)
    expect(concluded[0]!.record.severity).toBe('degraded')
    expect(String(json(concluded[0]!.text).directive)).toContain('Outstanding declared resources')
    // A partial release is progress, not a new demand, and keeps the incident open.
    const partial = log.selfReport(worker, 'INCIDENT {"kind":"residue","released":["kali-vm-1","tcp:4444"]}')
    expect(partial.released).toEqual(['kali-vm-1', 'tcp:4444'])
    expect(log.get(record.id)).toMatchObject({ status: 'reaudit-pending', severity: 'degraded' })
    expect(log.get(record.id)!.resources!.filter(item => !item.released)).toHaveLength(2)
    // Releasing the last two closes it with the worker's own disposition.
    const rest = log.selfReport(worker, 'INCIDENT {"kind":"residue","released":["tcp:8080","tcp:9000"]}')
    expect(rest.released).toEqual(['tcp:8080', 'tcp:9000'])
    expect(log.get(record.id)).toMatchObject({ status: 'resolved', resolution: { disposition: 'released' } })
    expect(log.concludeSession('worker-1')).toEqual([])
  })

  it('re-audit mechanics follow the round phase, and passed work is never silently un-passed', () => {
    const { host } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const active = log.raise(aborted(), activeRound())
    const plan = reauditPlan(active.record, activeRound())
    expect(plan).toMatchObject({ action: 'rejudge', round: 'R1', phase: 'active' })
    expect(plan!.conditions).toEqual(['compiles', 'tests'])
    const call = json(plan!.call!) as { tool: string; args: { action: string; run: string; round: string; results: { condition: string; status: string }[] } }
    expect(call.tool).toBe('orchestrator_round')
    expect(call.args).toMatchObject({ action: 'judge', run: 'run-1', round: 'R1' })
    expect(call.args.results.map(item => item.condition)).toEqual(['compiles', 'tests'])
    expect(json(active.notice!.text).reaudit).toMatchObject({ action: 'rejudge', round: 'R1' })

    expect(reauditPlan(active.record, activeRound({ phase: 'intervening' })).action).toBe('resume-or-block')
    const passed = reauditPlan(active.record, activeRound({ phase: 'passed' }))
    expect(passed.action).toBe('new-generation')
    expect(passed.call).toBeUndefined()
    expect(String(json(active.notice!.text).directive)).toContain('Re-judge it now')
    const unbound = reauditPlan(active.record)
    expect(unbound.action).toBe('dispatch-decision')
    expect(unbound.options.map(option => option.disposition)).toEqual(['resumed', 'replaced', 'taken-over', 'closed'])
    for (const phase of ['passed', 'blocked', 'intervening'] as const) {
      const planFor = reauditPlan({ ...active.record, round: 'R1' }, activeRound({ phase }))
      const directive = JSON.stringify(planFor)
      expect(directive).toContain('Do not accept the worker')
    }
  })

  it('the first disposition is recorded, a recurrence reopens, and a conflicting decision is refused', () => {
    const { host, sent } = recordingHost()
    const log = new WorkerIncidentLog(open(), host)
    const raised = log.raise(aborted())
    const resolved = log.resolve(raised.record.id, 'resumed', 'sent a corrective instruction and kept the worker')
    expect(resolved).toMatchObject({ status: 'resolved', resolution: { disposition: 'resumed' } })
    expect(log.resolve(raised.record.id, 'resumed', 'sent a corrective instruction and kept the worker')).toStrictEqual(resolved)
    expect(() => log.resolve(raised.record.id, 'closed', 'close it')).toThrow('already resolved')
    const again = log.raise(aborted({ detail: 'AbortError: it happened again', at: LATER }))
    expect(again.record).toMatchObject({ status: 'reaudit-pending', occurrences: 2, revision: 2 })
    expect(again.notice).toBeDefined()
    expect(sent).toHaveLength(2)
  })

  it('the ledger is durable, instance-independent, and never loses an undelivered revision', () => {
    const { host, sent } = recordingHost()
    const first = new WorkerIncidentLog(open(), host)
    const raised = first.raise(aborted())
    opened.at(-1)!.close()
    const store = open()
    const reopened = new WorkerIncidentLog(store, host)
    expect(reopened.get(raised.record.id)).toEqual(raised.record)
    // A second occurrence with no reachable Router keeps its revision undelivered; the next wired instance delivers it.
    const silent = new WorkerIncidentLog(store)
    const second = silent.raise(aborted({ detail: 'AbortError: second', at: LATER }))
    expect(second.notice).toBeUndefined()
    expect(second.record).toMatchObject({ occurrences: 2, revision: 2, notifiedRevision: 1 })
    expect(sent).toHaveLength(1)
    const third = reopened.raise(aborted({ detail: 'AbortError: third', at: LATER }))
    expect(third.record.occurrences).toBe(3)
    expect(third.notice?.revision).toBe(2)
    expect(third.record.notifiedRevision).toBe(2)
    expect(sent).toHaveLength(2)
    const fourth = reopened.raise(aborted({ detail: 'AbortError: fourth', at: LATER }))
    expect(fourth.notice).toBeUndefined()
    expect(sent).toHaveLength(2)
  })

  it('a record whose identity or close-out is inconsistent is rejected, never repaired', () => {
    const { host } = recordingHost()
    const store = open()
    const log = new WorkerIncidentLog(store, host)
    const raised = log.raise(aborted())
    const valid = raised.record
    expect(parseIncident(valid)).toEqual(valid)
    const bad: unknown[] = [
      { ...valid, version: 2 },
      { ...valid, id: 'deadbeef' },
      { ...valid, severity: 'critical' },
      { ...valid, occurrences: 0 },
      { ...valid, status: 'resolved' },
      { ...valid, lastAt: '2026-11-30T03:00:00.000Z' },
      { ...valid, resources: [{ ref: 'vm', kind: 'vm', released: false }] },
      { ...valid, resolution: { disposition: 'released', note: 'gone', at: AT } },
    ]
    for (const value of bad) {
      store.set(workerIncidentKey(valid.id), value as never)
      expect(() => log.get(valid.id)).toThrow()
    }
    store.set(workerIncidentKey(valid.id), valid)
    store.set(workerIncidentKey('corrupt-key'), { nonsense: true } as never)
    const scan = log.scan()
    expect(scan.incidents).toHaveLength(1)
    expect(scan.corrupt).toHaveLength(1)
    expect(() => log.list()).toThrow('unreadable incident state')
  })

  it('watchdog states and interruptions map to the right kinds, and supervision is not an incident', () => {
    const watched = (over: Partial<WatchRecord>): WatchRecord => ({
      run: { id: 'watch-1', sessionId: 'worker-1', routerId: 'router-1', title: 'cluster', from: 0, startedAt: Date.parse(AT) },
      state: 'stalled', recoveries: 1, lastActivity: Date.parse(AT),
      history: [{ at: Date.parse(AT), state: 'stalled', reason: 'Worker idle 60s after a watchdog message with no result' }], ...over })
    expect(raiseFromWatch(watched({ state: 'tracking' }), AT)).toBeUndefined()
    expect(raiseFromWatch(watched({}), AT)).toMatchObject({ kind: 'stalled', fingerprint: 'watch-1', worker: { session: 'worker-1', router: 'router-1' } })
    expect(raiseFromWatch(watched({ state: 'failed', history: [{ at: Date.parse(AT), state: 'failed', reason: 'Worker session was confirmed missing twice' }] }), AT))
      .toMatchObject({ kind: 'missing' })
    expect(raiseFromWatch(watched({ state: 'failed', history: [{ at: Date.parse(AT), state: 'failed', reason: 'Watchdog recovery budget exhausted' }] }), AT))
      .toMatchObject({ kind: 'failed' })
    // `notify` runs before the watchdog writes its record, so the notice name/text are the transition it can see.
    const run = watched({}).run
    expect(raiseFromWatchNotice(run, 'worker-watch:watch-1:stalled:0', 'cluster: worker is stalled after an unanswered watchdog message.', AT))
      .toMatchObject({ kind: 'stalled', fingerprint: 'watch-1' })
    expect(raiseFromWatchNotice(run, 'worker-watch:watch-1:failed', 'cluster: Worker session was confirmed missing twice', AT))
      .toMatchObject({ kind: 'missing' })
    expect(raiseFromWatchNotice(run, 'worker-watch:watch-1:probe:3', 'status only', AT)).toBeUndefined()
    const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    expect(raiseFromAbort(abort, worker, AT)).toMatchObject({ kind: 'aborted' })
    expect(raiseFromAbort(new Error('Ticket ended'), worker, AT)).toBeUndefined()
  })

  it('question, abort and marker readers stay narrow', () => {
    expect(questionOf('All good.\nShould I release runtime.ts first?')).toBe('Should I release runtime.ts first?')
    expect(questionOf('const x = a ?? b\nDone; tests pass.')).toBeUndefined()
    expect(questionOf('请确认是否继续')).toBe('请确认是否继续')
    expect(abortOf(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))).toBeDefined()
    expect(abortOf(new Error('Ticket ended'))).toBeUndefined()
    const markers = readIncidentMarkers([
      'INCIDENT {"kind":"capability-gap","capability":"model-switch","detail":"no switch"}',
      'INCIDENT {"kind":"nonsense","detail":"x"}',
      'INCIDENT {not json}',
      'INCIDENT {"kind":"residue","released":["a"]}',
    ].join('\n'))
    expect(markers.reports).toHaveLength(2)
    expect(markers.reports[0]).toMatchObject({ kind: 'capability-gap', capability: 'model-switch' })
    expect(markers.reports[1]).toMatchObject({ kind: 'residue', released: ['a'] })
    expect(markers.malformed).toBe(2)
    const answer = 'A finding.\nINCIDENT {"kind":"capability-gap","capability":"model-switch","detail":"no switch"}\nMore prose.'
    expect(readIncidentMarkers(answer).reports).toHaveLength(1)
    expect(stripIncidentMarkers(answer)).toBe('A finding.\nMore prose.')
    // Identity is stable across spacing/punctuation in a question, so three asks are one incident.
    const one = incidentIdentity({ kind: 'unanswered', detail: 'x', worker, at: AT, question: 'Should I drop it?' })
    const two = incidentIdentity({ kind: 'unanswered', detail: 'x', worker, at: AT, question: 'should i drop it' })
    expect(one.id).toBe(two.id)
  })

  it('the ledger keeps a bounded number of resolved incidents and never drops an open one', () => {
    const { host } = recordingHost()
    const store = open()
    const log = new WorkerIncidentLog(store, host, 5)
    for (let index = 0; index < 6; index++) {
      const raised = log.raise(aborted({ fingerprint: `f-${index}`, detail: `old ${index}` }))
      log.resolve(raised.record.id, 'closed', 'closed for the bound test')
    }
    expect(store.keys(workerIncidentKey.prefix).length).toBe(5)
    const stillOpen = log.raise(aborted({ fingerprint: 'still-open', detail: 'the one that matters' }))
    expect(log.get(stillOpen.record.id)).toBeDefined()
    expect(store.keys(workerIncidentKey.prefix).length).toBe(5)
    expect(log.list().some(record => record.status === 'reaudit-pending')).toBe(true)
  })
})