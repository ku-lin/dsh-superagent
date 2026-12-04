/**
 * The coordinator end to end over a fake host: the store is a map, the clock is fixed, and the
 * Workspace is one directory. Those are the only things the coordinator reads, which is why this
 * needs no DSH runtime and can pin the request in milliseconds.
 *
 * The cases are chosen around the ways this can be quietly wrong: a guard that refuses the holder's
 * own write, an admission that starts a ticket with nothing, a release that does not wake the queue,
 * and a wait that is allowed in the one direction that can cycle.
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { WorkspaceCoordinator, type CoordinationHost } from '../src/app/coordination.ts'
import { overlaps } from '../src/core/claims.ts'
import { cycleIn } from '../src/core/regions.ts'
import { liveTicket, type Ticket } from '../src/core/model.ts'

const ws = path.resolve('/work/acme')
const stateDir = path.resolve('/state')

/** One ticket with only the fields the coordinator reads; the rest keeps it a legal `Ticket`. */
function ticket(id: string, claims: string[] | undefined, options: { createdAt?: string; strength?: 'explicit' | 'inferred'; ended?: boolean } = {}): Ticket {
  const directory = path.resolve(`/state/work/ticket-${id}`)
  return {
    id, title: `ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: options.strength ?? 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'chat', id: 'alice' },
      scope: 'chat', ...(claims === undefined ? {} : { claims }) },
    channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: options.createdAt ?? '2026-11-30T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z',
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] },
    execution: { name: `ticket-${id}`, directory, assignment: '' },
    ...(options.ended ? { ended: { at: '2026-11-30T00:01:00Z', by: 'person' as const, outcome: 'dropped' as const } } : {}),
  } as Ticket
}

/** The KV records a host would hold: only the direct-worker family is read by the guard. */
function harness(tickets: Ticket[], directWorkers: string[] = [], notify?: CoordinationHost['notify'], retaining?: CoordinationHost['retaining']) {
  const stored = new Map(tickets.map(item => [item.id, item]))
  const notices: string[] = []
  const clock = { now: Date.parse('2026-11-30T00:10:00Z') }
  const records = new Map(directWorkers.map((sessionId, index) =>
    [`direct-worker:${index}`, { signature: `${index}`, requestedId: `r${index}`, workspaceId: 'ws', sessionId }]))
  const coordinator = new WorkspaceCoordinator({
    store: { tickets: { get: id => stored.get(id), open: () => [...stored.values()].filter(liveTicket) },
      settings: () => ({ executor: { workspace: ws } }),
      keys: family => [...records.keys()].filter(name => name.startsWith(typeof family === 'string' ? family : family.prefix)),
      get: name => records.get(name) },
    stateDir, workspaceOf: () => ws, now: () => clock.now, retaining,
    notify: (key, text) => { notify?.(key, text); notices.push(`${key}: ${text}`) },
  })
  return { coordinator, stored, notices, records, clock }
}

const write = (sessionId: string, cwd: string, file: string) =>
  ({ name: 'write', arguments: { file_path: file, content: 'x' }, agent: { id: sessionId, session: { header: { cwd } } } })

describe('admission', () => {
  it('gives two tickets in one Workspace disjoint regions', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', ['src/core'])
    const { coordinator } = harness([a, b])
    expect(coordinator.admit(a)).toMatchObject({ kind: 'granted' })
    const second = coordinator.admit(b)
    expect(second.kind).toBe('granted')
    expect(second.region).toEqual([path.join(ws, 'src/core')])
  })

  it('withholds the overlapping path and starts on what is free', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', ['src/panel/rows.tsx', 'docs/readme.md'])
    const { coordinator } = harness([a, b])
    coordinator.admit(a)
    const second = coordinator.admit(b)
    expect(second.kind).toBe('granted')
    expect(second.region).toEqual([path.join(ws, 'docs/readme.md')])
    expect(second.withheld).toMatchObject([{ ticket: 'A', holderPath: path.join(ws, 'src/panel') }])
  })

  it('parks a ticket whose every declared path is held, and starts it when the holder lets go', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', ['src/panel/rows.tsx'])
    const { coordinator } = harness([a, b])
    coordinator.admit(a)
    expect(coordinator.admit(b).kind).toBe('parked')
    coordinator.release('A')
    expect(coordinator.admit(b)).toMatchObject({ kind: 'granted', region: [path.join(ws, 'src/panel/rows.tsx')] })
  })

  it('names the holding work by title in the Router notice, not only by its id', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', ['src/panel/rows.tsx', 'docs/readme.md'])
    const { coordinator, notices } = harness([a, b])
    coordinator.admit(a)
    coordinator.admit(b)
    expect(notices.join('\n')).toContain('A “ticket A”')
  })

  it('leaves a ticket that declared nothing unprotected and does not park it', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', undefined)
    const { coordinator } = harness([a, b])
    coordinator.admit(a)
    expect(coordinator.admit(b)).toEqual({ kind: 'unprotected', region: [], withheld: [] })
  })

  it.each(['ended', 'removed'] as const)('does not re-admit a stale ticket object after it is %s', state => {
    const original = ticket('A', ['src/panel'])
    const { coordinator, stored, notices } = harness([original])
    coordinator.admit(original)
    if (state === 'ended') stored.set('A', ticket('A', ['src/panel'], { ended: true }))
    else stored.delete('A')

    expect(coordinator.admit(original)).toEqual({ kind: 'parked', region: [], withheld: [] })
    expect(coordinator.snapshot()).toMatchObject([{ holders: [], demands: [] }])
    expect(notices).toEqual([])
  })

  it('uses the current declaration when admission receives an older ticket object', () => {
    const original = ticket('A', ['src/old'])
    const { coordinator, stored } = harness([original])
    stored.set('A', ticket('A', ['src/current']))
    expect(coordinator.admit(original)).toMatchObject({ kind: 'granted', region: [path.join(ws, 'src/current')] })
  })

  it('parks a declaration whose paths are all invalid instead of launching it unprotected', () => {
    const invalid = ticket('A', ['../outside', '.'])
    const { coordinator, notices } = harness([invalid])
    expect(coordinator.admit(invalid)).toMatchObject({ kind: 'parked', region: [],
      withheld: [{ path: '../outside', ticket: '' }, { path: '.', ticket: '' }] })
    expect(coordinator.snapshot()[0]?.holders).toEqual([])
    coordinator.admit(invalid)
    expect(notices).toHaveLength(1)
  })

  it('refuses a declaration outside the Workspace without losing the rest', () => {
    const b = ticket('B', ['../escape.txt', 'docs/readme.md'])
    const { coordinator } = harness([b])
    const admitted = coordinator.admit(b)
    expect(admitted.kind).toBe('granted')
    expect(admitted.region).toEqual([path.join(ws, 'docs/readme.md')])
    expect(admitted.withheld).toMatchObject([{ ticket: '', reason: 'outside the Workspace' }])
  })
})

describe('the write guard', () => {
  it('denies a write into another live ticket claim, naming the holder', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', undefined)
    const { coordinator } = harness([a, b])
    coordinator.admit(a)
    coordinator.admit(b)
    const reason = coordinator.check(write('worker-B', '/state/work/ticket-B', 'src/panel/rows.tsx')) ?? ''
    expect(reason).toContain('[claim]')
    expect(reason).toContain('A')
    // The refusal names the holding work by title as well as by id, so a worker can report what blocked it.
    expect(reason).toContain('ticket A')
    expect(reason.toLowerCase()).toContain('report')
  })

  it('denies a colliding write from a worktree nested inside the Workspace', () => {
    const holder = ticket('A', ['src/panel'])
    const writer = ticket('B', undefined)
    const nested = path.join(ws, '.worktrees', 'worker-B')
    const nestedWriter = { ...writer, execution: { ...writer.execution!, directory: nested } }
    const { coordinator } = harness([holder, nestedWriter])
    coordinator.admit(holder); coordinator.admit(nestedWriter)
    expect(coordinator.check(write('worker-B', nested, 'src/panel/rows.tsx'))).toContain('[claim]')
    expect(coordinator.check(write('worker-B', nested, 'src/other.ts'))).toBeUndefined()
    expect(coordinator.check(write('worker-A', ws, 'src/panel/rows.tsx'))).toBeUndefined()
  })

  it('denies Workspace writes when the writer ticket directory contains the Workspace', () => {
    const holder = ticket('A', ['src/panel'])
    const writer = ticket('B', undefined)
    const outer = path.dirname(ws)
    const outerWriter = { ...writer, execution: { ...writer.execution!, directory: outer } }
    const { coordinator } = harness([holder, outerWriter])
    coordinator.admit(holder); coordinator.admit(outerWriter)
    expect(coordinator.check(write('worker-B', outer, path.join(ws, 'src/panel/rows.tsx')))).toContain('[claim]')
  })

  it('allows the holder its own write, and anyone an unclaimed file', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', undefined)
    const { coordinator } = harness([a, b])
    coordinator.admit(a); coordinator.admit(b)
    expect(coordinator.check(write('worker-A', '/state/work/ticket-A', 'src/panel/rows.tsx'))).toBeUndefined()
    expect(coordinator.check(write('worker-B', '/state/work/ticket-B', 'src/panel/rows.tsx'))).toBeDefined()
    expect(coordinator.check(write('worker-B', '/state/work/ticket-B', 'src/other/new.ts'))).toBeUndefined()
  })

  it('does not police reads, shells or Sessions that are not this plugin\'s workers', () => {
    const a = ticket('A', ['src/panel'])
    const { coordinator } = harness([a])
    coordinator.admit(a)
    expect(coordinator.check({ name: 'read', arguments: { file_path: 'src/panel/rows.tsx' }, agent: { id: 'worker-B' } })).toBeUndefined()
    expect(coordinator.check({ name: 'pwsh', arguments: { command: 'echo x > src/panel/rows.tsx' }, agent: { id: 'worker-B' } })).toBeUndefined()
    expect(coordinator.check(write('someone-else', '/state/work/x', 'src/panel/rows.tsx'))).toBeUndefined()
  })

  it('lets go of a claim as soon as the ticket ends, without waiting for a release call', () => {
    const a = ticket('A', ['src/panel'], { ended: true })
    const b = ticket('B', ['src/panel'])
    const { coordinator } = harness([a, b])
    coordinator.admit(a)
    expect(coordinator.admit(b).kind).toBe('granted')
  })

  /**
   * A worker the Router started directly is not `worker-<ticketId>` and is not a Ticket's borrowed conversation, yet
   * it runs in the same Workspace and writes the same files. Before this case existed the guard answered `undefined`
   * for it, so the collision it would have caused was exactly the silent one claims are meant to prevent.
   */
  it('polices a Router-started worker that has no ticket of its own', () => {
    const a = ticket('A', ['src/panel'])
    const { coordinator } = harness([a], ['session-9f3c'])
    coordinator.admit(a)
    const blocked = coordinator.check(write('session-9f3c', ws, 'src/panel/rows.tsx')) ?? ''
    expect(blocked).toContain('[claim]')
    expect(blocked).toContain('ticket A')
    // The same worker is free everywhere the claim does not reach, and keeps no claim of its own to block others.
    expect(coordinator.check(write('session-9f3c', ws, 'src/other/new.ts'))).toBeUndefined()
    expect(coordinator.snapshot()[0]?.holders.map(holder => holder.ticket)).toEqual(['A'])
  })

  it('leaves a session it cannot identify alone, so a person\'s own conversation is not trapped', () => {
    // Not a Ticket's Session and not a direct-worker record: the guard must not guess, or opening the Workspace in a
    // conversation would start refusing that person's edits.
    const a = ticket('A', ['src/panel'])
    const { coordinator } = harness([a])
    coordinator.admit(a)
    expect(coordinator.check(write('a-persons-session', ws, 'src/panel/rows.tsx'))).toBeUndefined()
  })
})

describe('runtime expansion and wait-die', () => {
  it('queues the older requester and grants it when the holder releases', () => {
    const older = ticket('A', ['src/core'], { createdAt: '2026-11-30T00:00:01Z' })
    const younger = ticket('B', ['src/panel'], { createdAt: '2026-11-30T00:00:02Z' })
    const { coordinator } = harness([older, younger])
    coordinator.admit(older); coordinator.admit(younger)
    const queued = coordinator.request(older, ['src/panel'])
    expect(queued.state).toBe('queued')
    expect(queued.waitingFor).toEqual(['B'])
    expect(coordinator.view(older).queued).toHaveLength(1)
    // The holder's release promotes the queued demand; the region now includes the requested path.
    coordinator.release('B')
    expect(coordinator.snapshot()).toMatchObject([{ holders: [{ ticket: 'A', paths: expect.arrayContaining([path.join(ws, 'src/panel')]) }], demands: [] }])
  })

  it('refuses a mixed-priority multi-holder request without reporting it as queued', () => {
    const olderHolder = ticket('A', ['src/alpha'], { createdAt: '2026-11-30T00:00:01Z' })
    const requester = ticket('B', ['docs/current.md'], { createdAt: '2026-11-30T00:00:02Z' })
    const youngerHolder = ticket('C', ['src/beta'], { createdAt: '2026-11-30T00:00:03Z' })
    const { coordinator } = harness([olderHolder, requester, youngerHolder])
    coordinator.admit(olderHolder); coordinator.admit(requester); coordinator.admit(youngerHolder)

    const result = coordinator.request(requester, ['docs/next.md', 'src'])
    expect(result).toMatchObject({ state: 'refused', granted: [path.join(ws, 'docs/next.md')], waitingFor: ['A', 'C'] })
    expect(result.withheld.map(item => item.ticket)).toEqual(['A', 'C'])
    expect(coordinator.view(requester).queued).toEqual([])
    expect(coordinator.snapshot()[0]?.demands).toMatchObject([{ ticket: 'B', waitingFor: ['A', 'C'], state: 'refused' }])
  })

  it('promotes the oldest requester even when it holds no region, and rechecks other waiters', () => {
    const oldest = ticket('Z', undefined, { createdAt: '2026-11-30T00:00:00Z' })
    const next = ticket('A', ['docs'], { createdAt: '2026-11-30T00:00:01Z' })
    const first = ticket('B', ['src/alpha'], { createdAt: '2026-11-30T00:00:02Z' })
    const last = ticket('C', ['src/beta'], { createdAt: '2026-11-30T00:00:03Z' })
    const { coordinator, notices } = harness([oldest, next, first, last])
    for (const item of [oldest, next, first, last]) coordinator.admit(item)
    expect(coordinator.request(next, ['src']).state).toBe('queued')
    expect(coordinator.request(oldest, ['src']).state).toBe('queued')
    expect(coordinator.view(oldest).queued[0]?.paths).toEqual([path.join(ws, 'src')])

    coordinator.release('B')
    expect(coordinator.view(oldest).queued[0]?.waitingFor).toEqual(['C'])
    coordinator.release('C')
    expect(coordinator.view(oldest).region).toEqual([path.join(ws, 'src')])
    expect(coordinator.view(next).queued).toEqual([])
    expect(coordinator.snapshot()[0]?.demands).toMatchObject([{ ticket: 'A', state: 'refused', waitingFor: ['Z'] }])
    expect(notices.filter(item => item.startsWith('promoted:Z'))).toHaveLength(1)
  })

  it('removes already granted paths from a demand that still waits on another holder', () => {
    const requester = ticket('A', ['docs'])
    const first = ticket('B', ['src/alpha'], { createdAt: '2026-11-30T00:00:01Z' })
    const last = ticket('C', ['src/beta'], { createdAt: '2026-11-30T00:00:02Z' })
    const { coordinator } = harness([requester, first, last])
    for (const item of [requester, first, last]) coordinator.admit(item)
    coordinator.request(requester, ['src/alpha', 'src/beta'])
    coordinator.release('B')
    expect(coordinator.view(requester)).toMatchObject({ region: expect.arrayContaining([path.join(ws, 'src/alpha')]),
      queued: [{ paths: [path.join(ws, 'src/beta')], waitingFor: ['C'] }] })
    coordinator.release('C')
    expect(coordinator.view(requester).queued).toEqual([])
    expect(coordinator.view(requester).region).toEqual(expect.arrayContaining([path.join(ws, 'src/alpha'), path.join(ws, 'src/beta')]))
  })

  it('revalidates an existing wait before a changed priority can close a cycle', () => {
    const older = ticket('A', ['src/alpha'])
    const younger = ticket('B', ['src/beta'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, stored } = harness([older, younger])
    coordinator.admit(older); coordinator.admit(younger)
    coordinator.request(older, ['src/beta'])
    stored.set('A', ticket('A', ['src/alpha'], { strength: 'inferred' }))
    expect(coordinator.request(younger, ['src/alpha']).state).toBe('queued')
    expect(coordinator.view(older).queued).toEqual([])
    const demands = coordinator.snapshot()[0]!.demands
    expect(demands).toMatchObject([{ ticket: 'A', state: 'refused' }, { ticket: 'B', state: 'queued' }])
    expect(cycleIn(new Map(demands.filter(item => item.state === 'queued').map(item => [item.ticket, item.waitingFor])))).toBeUndefined()
  })

  it('refreshes a broad waiter when a new older holder claims one of its requested children', () => {
    const older = ticket('A', ['docs'])
    const waiter = ticket('B', ['tests'], { createdAt: '2026-11-30T00:00:01Z' })
    const holder = ticket('C', ['src/x'], { createdAt: '2026-11-30T00:00:02Z' })
    const { coordinator } = harness([older, waiter, holder])
    for (const item of [older, waiter, holder]) coordinator.admit(item)
    coordinator.request(waiter, ['src'])
    expect(coordinator.request(older, ['src/y']).state).toBe('granted')
    expect(coordinator.view(waiter).queued).toEqual([])
    expect(coordinator.snapshot()[0]?.demands).toMatchObject([{ ticket: 'B', state: 'refused', waitingFor: ['A', 'C'] }])
    expect(coordinator.request(older, ['tests']).state).toBe('queued')
    expect(coordinator.snapshot()[0]?.demands.filter(item => item.state === 'queued').map(item => item.ticket)).toEqual(['A'])
  })

  it('refreshes existing waiters when a newly admitted ticket obtains a conflicting child', () => {
    const waiter = ticket('B', ['docs'], { createdAt: '2026-11-30T00:00:01Z' })
    const holder = ticket('C', ['src/x'], { createdAt: '2026-11-30T00:00:02Z' })
    const newcomer = ticket('A', ['src/y'])
    const { coordinator } = harness([waiter, holder, newcomer])
    coordinator.admit(waiter); coordinator.admit(holder)
    coordinator.request(waiter, ['src'])
    coordinator.admit(newcomer)
    expect(coordinator.view(waiter).queued).toEqual([])
    expect(coordinator.snapshot()[0]?.demands).toMatchObject([{ ticket: 'B', state: 'refused', waitingFor: ['C', 'A'] }])
  })

  it('refuses a younger requester at once rather than letting it wait into a cycle', () => {
    const older = ticket('A', ['src/core'], { createdAt: '2026-11-30T00:00:01Z' })
    const younger = ticket('B', ['src/panel'], { createdAt: '2026-11-30T00:00:02Z' })
    const { coordinator } = harness([older, younger])
    coordinator.admit(older); coordinator.admit(younger)
    const refused = coordinator.request(younger, ['src/core'])
    expect(refused.state).toBe('refused')
    expect(refused.reason).toContain('Wait-die')
    expect(refused.waitingFor).toEqual(['A'])
    // A refused demand is not queued, so the other side queuing cannot make a cycle.
    expect(coordinator.request(older, ['src/panel']).state).toBe('queued')
    expect(coordinator.snapshot()[0]?.demands.filter(item => item.state === 'queued').map(item => item.ticket)).toEqual(['A'])
  })

  it('replays the runtime.ts incident: two lines holding one file each, neither waiting for ever', () => {
    // The real case: one line had uncommitted changes in `src/app/runtime.ts`, the other needed that same file to
    // wire its own modules. Each politely waited for the other's hand-off, which is hold-and-wait on one resource.
    // Under the coordinator the older line queues for the second file and the younger is refused at once, so one of
    // them proceeds and the other reports blocked instead of both stopping.
    const first = ticket('A', ['src/app/runtime.ts'], { createdAt: '2026-11-30T00:00:01Z' })
    const second = ticket('B', ['src/app/sessions.ts'], { createdAt: '2026-11-30T00:00:02Z' })
    const { coordinator } = harness([first, second])
    coordinator.admit(first); coordinator.admit(second)

    expect(coordinator.request(first, ['src/app/sessions.ts'])).toMatchObject({ state: 'queued', waitingFor: ['B'] })
    const refused = coordinator.request(second, ['src/app/runtime.ts'])
    expect(refused.state).toBe('refused')
    expect(refused.reason).toContain('Wait-die')
    // No cycle can exist: only the older demand is queued, and it is granted when the younger ticket ends.
    expect(coordinator.snapshot()[0]?.demands.filter(item => item.state === 'queued').map(item => item.ticket)).toEqual(['A'])
    coordinator.release('B')
    expect(coordinator.view(first).region).toEqual(expect.arrayContaining([path.join(ws, 'src/app/runtime.ts'), path.join(ws, 'src/app/sessions.ts')]))
  })

  it('grants a request immediately when the path is free', () => {
    const a = ticket('A', ['src/core'])
    const { coordinator } = harness([a])
    coordinator.admit(a)
    expect(coordinator.request(a, ['docs/readme.md'])).toMatchObject({ state: 'granted', granted: [path.join(ws, 'docs/readme.md')] })
    expect(coordinator.view(a).region).toHaveLength(2)
  })

  it('prunes an ended holder when a diagnostic snapshot is requested', () => {
    const holder = ticket('A', ['src/panel'], { createdAt: '2026-11-30T00:00:02Z' })
    const requester = ticket('B', ['src/core'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, stored } = harness([holder, requester])
    coordinator.admit(holder); coordinator.admit(requester)
    expect(coordinator.request(requester, ['src/panel'])).toMatchObject({ state: 'queued', waitingFor: ['A'] })

    stored.set('A', ticket('A', ['src/panel'], { ended: true }))
    expect(coordinator.snapshot()).toMatchObject([{ holders: [{ ticket: 'B', paths: expect.arrayContaining([path.join(ws, 'src/panel')]) }], demands: [] }])
  })

  it('prunes a removed holder and its ended queued requester in one snapshot', () => {
    const holder = ticket('A', ['src/panel'], { createdAt: '2026-11-30T00:00:02Z' })
    const requester = ticket('B', ['src/core'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, stored } = harness([holder, requester])
    coordinator.admit(holder); coordinator.admit(requester)
    expect(coordinator.request(requester, ['src/panel'])).toMatchObject({ state: 'queued', waitingFor: ['A'] })

    stored.delete('A')
    stored.set('B', ticket('B', ['src/core'], { createdAt: '2026-11-30T00:00:01Z', ended: true }))
    expect(coordinator.snapshot()).toMatchObject([{ holders: [], demands: [] }])
  })

  it('keeps live holders and their waiters across a long pause without a lease timeout', () => {
    const requester = ticket('A', ['docs'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, stored, clock } = harness([requester, holder])
    coordinator.admit(requester); coordinator.admit(holder)
    coordinator.request(requester, ['src'])
    const since = coordinator.view(requester).queued[0]?.since
    clock.now += 15 * 60 * 60 * 1000
    expect(coordinator.check(write('worker-A', ws, 'src/a.ts'))).toContain('[claim]')
    expect(coordinator.view(requester).queued).toMatchObject([{ waitingFor: ['B'], since }])
    stored.delete('B')
    expect(coordinator.note(requester)).toContain('src')
    expect(coordinator.view(requester).queued).toEqual([])
    expect(coordinator.view(requester).region).toContain(path.join(ws, 'src'))
  })

  it('refuses runtime expansion for a ticket that is no longer live', () => {
    const ended = ticket('A', ['src/core'], { ended: true })
    const { coordinator } = harness([ended])

    expect(coordinator.request(ended, ['src/panel'])).toMatchObject({
      state: 'refused', granted: [], waitingFor: [], reason: 'Ticket is no longer live; request refused.',
    })
    expect(coordinator.snapshot()).toMatchObject([{ holders: [], demands: [] }])
  })

  it.each(['ended', 'removed'] as const)('refuses an old runtime request after its ticket is %s', state => {
    const original = ticket('A', ['src/core'])
    const { coordinator, stored } = harness([original])
    coordinator.admit(original)
    if (state === 'ended') stored.set('A', ticket('A', ['src/core'], { ended: true }))
    else stored.delete('A')

    expect(coordinator.request(original, ['src/panel'])).toMatchObject({ state: 'refused', granted: [], waitingFor: [] })
    expect(coordinator.snapshot()).toMatchObject([{ holders: [], demands: [] }])
  })

  it('uses the current mandate priority for a request made with an older ticket object', () => {
    const original = ticket('A', ['docs'], { strength: 'explicit' })
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, stored } = harness([original, holder])
    coordinator.admit(original); coordinator.admit(holder)
    stored.set('A', ticket('A', ['docs'], { strength: 'inferred' }))
    expect(coordinator.request(original, ['src'])).toMatchObject({ state: 'refused', waitingFor: ['B'] })
    expect(coordinator.view(original).queued).toEqual([])
  })

  it('treats a request outside the Workspace as refused instead of claiming it', () => {
    const a = ticket('A', [])
    const { coordinator } = harness([a])
    const refused = coordinator.request(a, ['../outside.txt'])
    expect(refused.state).toBe('refused')
    expect(refused.withheld).toMatchObject([{ reason: 'outside the Workspace' }])
  })
})

describe('settling a retired holder', () => {
  it.each(['ended', 'removed'] as const)('retains an %s holder until its host observes quiescence', state => {
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const waiter = ticket('A', ['docs'])
    let busy = true
    const { coordinator, stored } = harness([holder, waiter], [], undefined, id => id === 'B' && busy)
    coordinator.admit(holder); coordinator.admit(waiter)
    coordinator.request(waiter, ['src'])
    if (state === 'ended') stored.set('B', ticket('B', ['src'], { ended: true }))
    else stored.delete('B')
    coordinator.release('B')
    expect(coordinator.view(waiter).queued).toMatchObject([{ waitingFor: ['B'] }])
    expect(coordinator.check(write('worker-A', ws, 'src/a.ts'))).toContain('[claim]')
    busy = false
    coordinator.release('B')
    expect(coordinator.view(waiter).queued).toEqual([])
    expect(coordinator.view(waiter).region).toContain(path.join(ws, 'src'))
  })

  it('defers explicit release of a live orphan and forbids expansion during teardown', () => {
    const holder = ticket('B', ['src'])
    let busy = true
    const { coordinator } = harness([holder], [], undefined, () => busy)
    coordinator.admit(holder)
    coordinator.release('B')
    expect(coordinator.request(holder, ['tests']).state).toBe('refused')
    expect(coordinator.view(holder).region).toEqual([path.join(ws, 'src')])
    busy = false
    expect(coordinator.view(holder).region).toEqual([])
    expect(coordinator.admit(holder).kind).toBe('granted')
  })
})

describe('repeated runtime requests', () => {
  it('retains earlier pending paths when a ticket asks for another occupied path', () => {
    const requester = ticket('A', ['docs'])
    const first = ticket('B', ['src/alpha'], { createdAt: '2026-11-30T00:00:01Z' })
    const last = ticket('C', ['src/beta'], { createdAt: '2026-11-30T00:00:02Z' })
    const { coordinator } = harness([requester, first, last])
    for (const item of [requester, first, last]) coordinator.admit(item)
    coordinator.request(requester, ['src/alpha'])
    expect(coordinator.request(requester, ['src/beta'])).toMatchObject({ state: 'queued', waitingFor: ['B', 'C'] })
    expect(coordinator.view(requester).queued[0]?.paths).toEqual([path.join(ws, 'src/alpha'), path.join(ws, 'src/beta')])
    coordinator.release('B')
    coordinator.release('C')
    expect(coordinator.view(requester).region).toEqual(expect.arrayContaining([path.join(ws, 'src/alpha'), path.join(ws, 'src/beta')]))
    expect(coordinator.view(requester).queued).toEqual([])
  })

  it('keeps the original wait age through a retry, a free addition and an invalid request', () => {
    const requester = ticket('A', ['docs'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, clock } = harness([requester, holder])
    coordinator.admit(requester); coordinator.admit(holder)
    coordinator.request(requester, ['src'])
    const since = coordinator.view(requester).queued[0]?.since
    clock.now += 60_000
    coordinator.request(requester, ['src', 'src'])
    expect(coordinator.view(requester).queued).toMatchObject([{ paths: [path.join(ws, 'src')], since }])
    expect(coordinator.request(requester, ['tests'])).toMatchObject({ state: 'queued', granted: [path.join(ws, 'tests')] })
    expect(coordinator.request(requester, ['../outside'])).toMatchObject({ state: 'refused' })
    expect(coordinator.view(requester).queued).toMatchObject([{ paths: [path.join(ws, 'src')], since }])
  })

  it('does not report already held paths as newly granted on a replay', () => {
    const requester = ticket('A', ['docs'])
    const { coordinator } = harness([requester])
    coordinator.admit(requester)
    const since = coordinator.snapshot()[0]?.holders[0]?.since
    expect(coordinator.request(requester, ['tests', 'tests']).granted).toEqual([path.join(ws, 'tests')])
    expect(coordinator.request(requester, ['tests'])).toMatchObject({ state: 'granted', granted: [] })
    expect(coordinator.snapshot()[0]?.holders).toMatchObject([{ paths: [path.join(ws, 'docs'), path.join(ws, 'tests')], since }])
  })
})

describe('coordination notices', () => {
  it('notifies unchanged parked admissions once but names a new holder on the next conflict', () => {
    const holder = ticket('A', ['src'])
    const parked = ticket('B', ['src'])
    const replacement = ticket('C', ['src'])
    const { coordinator, notices } = harness([holder, parked, replacement])
    coordinator.admit(holder)
    for (let retry = 0; retry < 20; retry++) coordinator.admit(parked)
    expect(notices).toHaveLength(1)
    coordinator.release('A')
    coordinator.admit(replacement)
    coordinator.admit(parked)
    expect(notices).toHaveLength(2)
    expect(notices[1]).toContain('held by C “ticket C”')
    expect(notices[0]?.split(': B is')[0]).not.toBe(notices[1]?.split(': B is')[0])
  })

  it('resets a conflict notice after admission becomes unprotected', () => {
    const holder = ticket('A', ['src'])
    const parked = ticket('B', ['src'])
    const { coordinator, stored, notices } = harness([holder, parked])
    coordinator.admit(holder)
    coordinator.admit(parked)
    stored.set('B', ticket('B', []))
    expect(coordinator.admit(parked).kind).toBe('unprotected')
    stored.set('B', parked)
    coordinator.admit(parked)
    expect(notices).toHaveLength(2)
    expect(notices[1]).not.toEqual(notices[0])
  })

  it('drops an undelivered parked notice when admission no longer declares paths', () => {
    const holder = ticket('A', ['src'])
    const parked = ticket('B', ['src'])
    let fail = true
    const { coordinator, stored, notices } = harness([holder, parked], [], () => {
      if (fail) throw new Error('notice queue unavailable')
    })
    coordinator.admit(holder)
    coordinator.admit(parked)
    stored.set('B', ticket('B', []))
    fail = false
    coordinator.admit(parked)
    expect(notices).toEqual([])
  })

  it('deduplicates repeated partial admissions and refused requests', () => {
    const holder = ticket('A', ['src'])
    const partial = ticket('B', ['src', 'docs'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, notices } = harness([holder, partial])
    coordinator.admit(holder)
    for (let retry = 0; retry < 20; retry++) coordinator.admit(partial)
    expect(notices).toHaveLength(1)
    for (let retry = 0; retry < 20; retry++) coordinator.request(partial, ['src'])
    expect(notices).toHaveLength(2)
    expect(notices[1]).toMatch(/^refused:B:/)
  })

  it('detects a changed holder beyond the four names shown in a notice', () => {
    const holders = ['A', 'B', 'C', 'D', 'E'].map(id => ticket(id, [`src/${id}`]))
    const parked = ticket('Z', ['src'])
    const replacement = ticket('F', ['src/F'])
    const { coordinator, notices } = harness([...holders, parked, replacement])
    for (const holder of holders) coordinator.admit(holder)
    coordinator.admit(parked)
    coordinator.release('E')
    coordinator.admit(replacement)
    coordinator.admit(parked)
    expect(notices).toHaveLength(2)
    expect(notices[1]).toContain('and 1 more')
  })

  it('deduplicates queued requests but gives a later identical wait a fresh delivery identity', () => {
    const requester = ticket('A', ['docs'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator, notices } = harness([requester, holder])
    coordinator.admit(requester); coordinator.admit(holder)
    for (let retry = 0; retry < 20; retry++) coordinator.request(requester, ['src'])
    expect(notices).toHaveLength(1)
    coordinator.release('B')
    expect(notices).toHaveLength(2)
    coordinator.release('A')
    coordinator.admit(holder)
    coordinator.admit(requester)
    coordinator.request(requester, ['src'])
    expect(notices).toHaveLength(3)
    expect(notices[2]).not.toEqual(notices[0])
  })

  it('retries a failed delivery with the same key and preserves write denials', () => {
    const holder = ticket('A', ['src'])
    const requester = ticket('B', ['docs'], { createdAt: '2026-11-30T00:00:01Z' })
    const attempted: string[] = []
    let fail = true
    const { coordinator, notices } = harness([holder, requester], [], key => {
      attempted.push(key)
      if (fail) throw new Error('notice queue unavailable')
    })
    coordinator.admit(holder); coordinator.admit(requester)
    expect(coordinator.request(requester, ['src']).state).toBe('refused')
    expect(coordinator.check(write('worker-B', ws, 'src/a.ts'))).toContain('[claim]')
    fail = false
    coordinator.view(requester)
    expect(new Set(attempted).size).toBe(1)
    expect(notices).toHaveLength(1)
    coordinator.view(requester)
    expect(notices).toHaveLength(1)
  })

  it('finishes all promotions even if their first notification cannot be queued', () => {
    const first = ticket('A', ['docs/alpha'])
    const second = ticket('B', ['docs/beta'], { createdAt: '2026-11-30T00:00:01Z' })
    const holder = ticket('C', ['src'], { createdAt: '2026-11-30T00:00:02Z' })
    let fail = true
    const { coordinator, notices } = harness([first, second, holder], [], key => {
      if (fail && key.startsWith('promoted:')) throw new Error('notice queue unavailable')
    })
    for (const item of [first, second, holder]) coordinator.admit(item)
    coordinator.request(first, ['src/alpha'])
    coordinator.request(second, ['src/beta'])
    expect(() => coordinator.release('C')).not.toThrow()
    fail = false
    expect(coordinator.snapshot()[0]?.demands).toEqual([])
    expect(coordinator.view(first).region).toContain(path.join(ws, 'src/alpha'))
    expect(coordinator.view(second).region).toContain(path.join(ws, 'src/beta'))
    expect(notices.filter(item => item.startsWith('promoted:'))).toHaveLength(2)
  })

  it('lets a notification read status without recursion or duplicate promotions', () => {
    const requester = ticket('A', ['docs'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    let active: WorkspaceCoordinator | undefined
    const { coordinator, notices } = harness([requester, holder], [], () => { active?.snapshot() })
    active = coordinator
    coordinator.admit(requester); coordinator.admit(holder)
    coordinator.request(requester, ['src'])
    coordinator.release('B')
    expect(notices).toHaveLength(2)
    expect(coordinator.view(requester).queued).toEqual([])
  })

  it('checks the claims acquired by a promotion callback before allowing a write', () => {
    const requester = ticket('A', ['docs/alpha'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const writer = ticket('C', ['docs/beta'], { createdAt: '2026-11-30T00:00:02Z' })
    let active: WorkspaceCoordinator | undefined
    const { coordinator, stored } = harness([requester, holder, writer], [], key => {
      if (key.startsWith('promoted:A')) active!.request(requester, ['tests'])
    })
    active = coordinator
    for (const item of [requester, holder, writer]) coordinator.admit(item)
    coordinator.request(requester, ['src'])
    stored.set('B', ticket('B', ['src'], { ended: true }))
    expect(coordinator.check(write('worker-C', ws, 'tests/new.ts'))).toContain('[claim]')
    expect(coordinator.view(requester).region).toContain(path.join(ws, 'tests'))
  })

  it('checks a failed notice retry callback before returning its final write verdict', () => {
    const requester = ticket('A', ['docs/alpha'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const writer = ticket('C', ['docs/beta'], { createdAt: '2026-11-30T00:00:02Z' })
    let active: WorkspaceCoordinator | undefined
    let fail = true
    const { coordinator } = harness([requester, holder, writer], [], key => {
      if (!key.startsWith('queued:A')) return
      if (fail) throw new Error('notice queue unavailable')
      active!.request(requester, ['tests'])
    })
    active = coordinator
    for (const item of [requester, holder, writer]) coordinator.admit(item)
    coordinator.request(requester, ['src'])
    fail = false
    expect(coordinator.check(write('worker-C', ws, 'tests/new.ts'))).toContain('[claim]')
  })

  it('does not replay a captured demand after a callback releases and requeues another ticket', () => {
    const first = ticket('A', ['docs/alpha'])
    const second = ticket('B', ['docs/beta'], { createdAt: '2026-11-30T00:00:01Z' })
    const holder = ticket('C', ['src'], { createdAt: '2026-11-30T00:00:02Z' })
    const other = ticket('D', ['tests'], { createdAt: '2026-11-30T00:00:03Z' })
    let active: WorkspaceCoordinator | undefined
    let changed = false
    const { coordinator, notices } = harness([first, second, holder, other], [], key => {
      if (!key.startsWith('promoted:A') || changed) return
      changed = true
      active!.release('B')
      active!.request(second, ['tests'])
    })
    active = coordinator
    for (const item of [first, second, holder, other]) coordinator.admit(item)
    coordinator.request(first, ['src/alpha'])
    coordinator.request(second, ['src/beta'])
    coordinator.release('C')
    expect(changed).toBe(true)
    expect(coordinator.view(second).region).toEqual([])
    expect(coordinator.view(second).queued).toMatchObject([{ paths: [path.join(ws, 'tests')], waitingFor: ['D'] }])
    expect(notices.filter(item => item.startsWith('promoted:B'))).toEqual([])
    coordinator.release('D')
    expect(coordinator.view(second).region).toEqual([path.join(ws, 'tests')])
  })
})

describe('the invariants over a random sequence', () => {
  /**
   * The two promises the whole feature rests on, checked after every single operation rather than at the end: two
   * live tickets never hold overlapping paths, and the wait-for graph never contains a cycle. A deterministic LCG
   * keeps the sequence reproducible without a property-testing dependency; a failure prints the step and the state
   * that broke it, so it can be replayed.
   */
  it('never leaves two regions overlapping and never builds a wait cycle', () => {
    let state = 0x5eed
    const random = (): number => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32 }
    const paths = ['src/a', 'src/b', 'src/c', 'docs', 'src/a/one.ts', 'src/b/two.ts', 'tests']
    const tickets = Array.from({ length: 6 }, (_, index) => ticket(`T${index}`, undefined,
      { createdAt: new Date(Date.parse('2026-11-30T00:00:00Z') + index * 1000).toISOString() }))
    const { coordinator, stored } = harness(tickets)

    for (let step = 0; step < 200; step++) {
      const who = tickets[Math.floor(random() * tickets.length)]!
      const choice = random()
      if (choice < 0.4) coordinator.admit(stored.get(who.id)!)
      else if (choice < 0.8) coordinator.request(who, [paths[Math.floor(random() * paths.length)]!])
      else coordinator.release(who.id)
      coordinator.note(who)

      for (const space of coordinator.snapshot()) {
        const clash: string[] = []
        for (let left = 0; left < space.holders.length; left++) {
          for (let right = left + 1; right < space.holders.length; right++) {
            for (const one of space.holders[left]!.paths) {
              for (const other of space.holders[right]!.paths) {
                if (overlaps(one, other)) clash.push(`${space.holders[left]!.ticket} ${one} / ${space.holders[right]!.ticket} ${other}`)
              }
            }
          }
        }
        expect({ step, clash }).toEqual({ step, clash: [] })
        const edges = new Map(space.demands.filter(item => item.state === 'queued').map(item => [item.ticket, item.waitingFor]))
        const actualEdges = new Map(space.demands.filter(item => item.state === 'queued').map(demand => {
          const holders = space.holders.filter(holder => holder.ticket !== demand.ticket
            && demand.paths.some(wanted => holder.paths.some(held => overlaps(wanted, held)))).map(holder => holder.ticket)
          expect({ step, recorded: [...demand.waitingFor].sort() }).toEqual({ step, recorded: [...holders].sort() })
          return [demand.ticket, holders] as const
        }))
        expect({ step, cycle: cycleIn(edges) }).toEqual({ step, cycle: undefined })
        expect({ step, cycle: cycleIn(actualEdges) }).toEqual({ step, cycle: undefined })
      }
    }
  })
})

describe('the assignment note', () => {
  it('names the region and what was withheld', () => {
    const a = ticket('A', ['src/panel'])
    const b = ticket('B', ['src/panel/rows.tsx', 'docs/readme.md'])
    const { coordinator } = harness([a, b])
    coordinator.admit(a); coordinator.admit(b)
    const note = coordinator.note(b)
    expect(note).toContain('Region: docs/readme.md')
    expect(note).toContain('Withheld')
    expect(note).toContain('held by A')
  })

  it('prunes a ticket that ended before its assignment note is read', () => {
    const original = ticket('A', ['src'])
    const { coordinator, stored } = harness([original])
    coordinator.admit(original)
    stored.set('A', ticket('A', ['src'], { ended: true }))
    expect(coordinator.note(original)).toBeUndefined()
  })

  it('clears an ended parked ticket and refreshes stale holder names without granting a path', () => {
    const holder = ticket('A', ['src'])
    const parked = ticket('B', ['src'])
    const partial = ticket('C', ['src', 'docs'])
    const replacement = ticket('D', ['src'])
    const { coordinator, stored } = harness([holder, parked, partial, replacement])
    coordinator.admit(holder); coordinator.admit(parked); coordinator.admit(partial)
    stored.set('B', ticket('B', ['src'], { ended: true }))
    expect(coordinator.view(parked).withheld).toEqual([])
    coordinator.release('A')
    expect(coordinator.view(partial).withheld).toEqual([])
    expect(coordinator.view(partial).region).toEqual([path.join(ws, 'docs')])
    coordinator.admit(replacement)
    expect(coordinator.view(partial).withheld).toMatchObject([{ ticket: 'D', title: 'ticket D' }])
    expect(coordinator.note(partial)).toContain('held by D')
  })

  it('preserves an invalid declaration when another requested path is promoted', () => {
    const requester = ticket('A', ['../outside', 'docs'])
    const holder = ticket('B', ['src'], { createdAt: '2026-11-30T00:00:01Z' })
    const { coordinator } = harness([requester, holder])
    coordinator.admit(requester); coordinator.admit(holder)
    coordinator.request(requester, ['src'])
    coordinator.release('B')
    expect(coordinator.view(requester).withheld).toMatchObject([{ path: '../outside', reason: 'outside the Workspace' }])
    expect(coordinator.note(requester)).toContain('../outside')
  })

  it('says nothing for a ticket that declared nothing', () => {
    const a = ticket('A', undefined)
    const { coordinator } = harness([a])
    expect(coordinator.note(a)).toBeUndefined()
  })
})