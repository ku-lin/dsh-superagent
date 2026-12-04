/**
 * The Executor's `workspace` setting decides which Workspace a worker Session joins.
 *
 * The legacy rule files a worker under the Workspace containing its ticket directory. Because the ticket directory
 * defaults to `<stateDir>/work`, and a state directory usually sits inside the deployment's own checkout, that rule put
 * every worker among the project's conversations. Naming one directory puts them all in that directory's Workspace
 * instead — and leaving the setting empty has to keep the old placement exactly, so an installation that never sets it
 * sees no change.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ExecutorConfigSchema, SettingsSchema } from '../src/policy.ts'
import { latestAssignment, type Ticket } from '../src/core/index.ts'
import { waitUntil } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Path comparison that ignores the case and separator spelling Windows accepts for one directory. */
const samePlace = (left: string, right: string): boolean => {
  const shape = (value: string): string => {
    const absolute = resolve(value).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  }
  return shape(left) === shape(right)
}

/** Save the executor block the way the management panel does, so the panel-only guard does not refuse it. */
const saveExecutor = (patch: Partial<ReturnType<typeof ExecutorConfigSchema.parse>>) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, ...patch } })
}

/** The `create` request DSH received for `sessionId`, as the host saw it. */
type Created = { sessionId: string; workspaceId: string; cwd?: string; agentPreset?: string }
const createRequest = (sessionId: string): Created | undefined => h.controller.create.mock.calls
  .map(([created]) => created as unknown as Created).find(created => created.sessionId === sessionId)

describe('the workspace setting', () => {
  it('defaults to empty, which is the legacy placement', () => {
    expect(ExecutorConfigSchema.parse({}).workspace).toBe('')
    // And a settings snapshot written before the field existed still parses, gaining the empty default.
    expect(SettingsSchema.parse({}).executor.workspace).toBe('')
  })

  it('accepts an absolute path and rejects a relative one', () => {
    expect(ExecutorConfigSchema.parse({ workspace: 'S:/share/dsh_work_place' }).workspace).toBe('S:/share/dsh_work_place')
    expect(() => ExecutorConfigSchema.parse({ workspace: 'relative/work' })).toThrow('An absolute path')
  })
})

describe('a worker Session joins the configured Workspace', () => {
  it('creates the Session in the configured directory instead of the ticket directory\'s Workspace', async () => {
    const configured = join(h.directory, 'workers-home')
    saveExecutor({ workspace: configured })
    h.controller.create.mockClear()
    h.workspaceRegistry.create.mockClear()

    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await waitUntil(() => createRequest(sessionId) !== undefined)

    // The configured directory is its own Workspace, registered exactly as opening it would register it…
    expect(h.workspaceRegistry.create).toHaveBeenCalledTimes(1)
    expect(samePlace(h.workspaceRegistry.create.mock.calls[0]![0], configured)).toBe(true)
    // …and it is created on disk, because a Worker Session cannot run in a directory that is not there.
    expect(existsSync(configured)).toBe(true)

    const request = createRequest(sessionId)!
    // `workspaceId` alone: DSH rejects a create that names both a Workspace and a cwd.
    expect(request).not.toHaveProperty('cwd')
    expect(samePlace(request.workspaceId, configured)).toBe(true)
    expect(samePlace(request.workspaceId, ticket.execution!.directory)).toBe(false)
  })

  it('puts two Tickets in the same configured Workspace, where the legacy rule separated them', async () => {
    const configured = join(h.directory, 'out', 'shared-workers')
    saveExecutor({ workspace: configured })
    h.controller.create.mockClear()
    // After startup: the Router registers its own Workspace too, which is not what this case is about.
    h.workspaceRegistry.create.mockClear()

    const first = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await waitUntil(() => createRequest(first.sessionId) !== undefined)
    const second = await h.acceptedTicket(feishu('2', '@bot 修二'))
    await waitUntil(() => createRequest(second.sessionId) !== undefined)

    const one = createRequest(first.sessionId)!, two = createRequest(second.sessionId)!
    expect(samePlace(one.workspaceId, configured)).toBe(true)
    expect(samePlace(two.workspaceId, configured)).toBe(true)
    // The two Tickets still get directories of their own; only the Workspace is shared.
    expect(first.ticket.execution!.directory).not.toBe(second.ticket.execution!.directory)
    // Every registration named the configured directory — never a ticket directory. (The fixture's registry does not
    // remember what it created, so the call count proves nothing here; in a real registry the same path answers its
    // existing record, which the case below covers.)
    const registered = h.workspaceRegistry.create.mock.calls.map(([cwd]) => cwd)
    expect(registered.length).toBeGreaterThan(0)
    for (const cwd of registered) expect(samePlace(cwd, configured)).toBe(true)
  })

  it('joins an already-registered Workspace for that directory rather than registering a second one', async () => {
    const configured = join(h.directory, 'already-open')
    h.workspaceRegistry.list.mockResolvedValue([
      { id: 'ws-elsewhere', path: join(h.directory, 'some-other-project') },
      { id: 'ws-workers', path: configured },
    ])
    saveExecutor({ workspace: configured })
    h.controller.create.mockClear()
    h.workspaceRegistry.create.mockClear()

    const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await waitUntil(() => createRequest(sessionId) !== undefined)

    expect(h.workspaceRegistry.create).not.toHaveBeenCalled()
    // Exact match only: the sibling Workspace must not claim it through a loose comparison.
    expect(createRequest(sessionId)!.workspaceId).toBe('ws-workers')
  })
})

describe('a Router-started conversation follows the same setting', () => {
  const created = (): Created[] => h.controller.create.mock.calls.map(([request]) => request as unknown as Created)
  /**
   * Run the tool and answer the `create` request it makes with a session id of its own, which is what DSH does. The
   * fixture's agent registry does not know that id, so what these cases assert is the `create` request — exactly the
   * decision this setting changes — rather than the conversation the fixture never built.
   */
  const invoke = async (args: Record<string, unknown>): Promise<Created | undefined> => {
    // The fixture types `create` as returning nothing, while the real controller answers the Session it made; the cast
    // keeps this test's stub honest about what DSH returns without weakening the fixture for every other test.
    h.controller.create.mockImplementation((async () => ({ sessionId: `session-direct-${h.controller.create.mock.calls.length}`,
      agentPreset: 'standard' })) as never)
    await h.tools.get(h.runtime.masterId)!.get('orchestrator_worker_create')!
      .execute(args, { signal: new AbortController().signal }).catch(() => undefined)
    return created().at(-1)
  }

  it('uses the configured directory when the Router names none', async () => {
    const configured = join(h.directory, 'router-workers')
    saveExecutor({ workspace: configured })
    h.controller.create.mockClear()

    const request = await invoke({ request_id: 'r1', title: 'Look around', text: 'go' })

    expect(request).toBeDefined()
    expect(samePlace(request!.workspaceId, configured)).toBe(true)
    // Still `workspaceId` alone, and still a plain conversation rather than a worker-preset one.
    expect(request!).not.toHaveProperty('cwd')
    expect(request!.agentPreset).toBe('standard')
    // The configured directory is created on disk, because the person never named it and cannot be told to fix it.
    expect(existsSync(configured)).toBe(true)
  })

  it('still honours a directory the person named', async () => {
    const configured = join(h.directory, 'router-workers')
    const named = join(h.directory, 'named-by-person')
    mkdirSync(named, { recursive: true })
    saveExecutor({ workspace: configured })
    h.controller.create.mockClear()

    const request = await invoke({ request_id: 'r2', title: 'Look here', directory: named, text: 'go' })

    expect(samePlace(request!.workspaceId, named)).toBe(true)
  })
})

describe('an installation that never sets it keeps the legacy placement', () => {
  it('files the worker under the Workspace that contains its ticket directory', async () => {
    // No `workspace`: the default. The ticket directory lives under the state directory, and the state directory has a
    // Workspace of its own here — which is exactly the deployment checkout that used to claim every worker.
    const project = h.directory
    h.workspaceRegistry.list.mockResolvedValue([{ id: 'ws-project', path: project }])
    h.controller.create.mockClear()
    h.workspaceRegistry.create.mockClear()

    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await waitUntil(() => createRequest(sessionId) !== undefined)

    expect(createRequest(sessionId)!.workspaceId).toBe('ws-project')
    // Nothing new was registered: the deepest registered parent already covered the ticket directory.
    expect(h.workspaceRegistry.create).not.toHaveBeenCalled()
    expect(samePlace(ticket.execution!.directory, project)).toBe(false)
  })

  it('registers the ticket directory when no Workspace contains it', async () => {
    h.workspaceRegistry.list.mockResolvedValue([])
    h.controller.create.mockClear()
    h.workspaceRegistry.create.mockClear()

    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await waitUntil(() => createRequest(sessionId) !== undefined)

    expect(h.workspaceRegistry.create).toHaveBeenCalledTimes(1)
    expect(samePlace(h.workspaceRegistry.create.mock.calls[0]![0], ticket.execution!.directory)).toBe(true)
  })
})

describe('claim handoff follows observed worker quiescence', () => {
  const claim = (ticket: Ticket, paths: string[]) => {
    const current = h.runtime.store.tickets.get(ticket.id)!
    const updated = { ...current, mandate: { ...current.mandate, claims: paths } }
    h.runtime.store.tickets.save(updated)
    h.runtime.executor.coordination.admit(updated)
    return updated
  }

  it('retains an ended worker claim until both its foreground turn and jobs finish', async () => {
    saveExecutor({ workspace: join(h.directory, 'out', 'shared-claims') })
    const first = await h.acceptedTicket(feishu('1', '@bot first'))
    const second = await h.acceptedTicket(feishu('2', '@bot second'))
    const holder = claim(first.ticket, ['src'])
    const competitor = claim(second.ticket, ['docs'])
    const agent = h.agents.get(first.sessionId)!
    agent.cancel.mockImplementation(() => {})
    const job = h.jobs.run(first.sessionId)
    h.jobs.service.kill.mockImplementationOnce(() => 'requested')
    h.runtime.engine.stopTicket(holder.id)
    const coordinator = h.runtime.executor.coordination
    expect(coordinator.request(competitor, ['src']).state).toBe('refused')
    expect(coordinator.snapshot().flatMap(space => space.holders).some(item => item.ticket === holder.id)).toBe(true)
    agent.status = 'idle'
    await Promise.resolve()
    expect(coordinator.request(competitor, ['src']).state).toBe('refused')
    h.jobs.end(job, 'killed')
    await waitUntil(() => !coordinator.snapshot().flatMap(space => space.holders).some(item => item.ticket === holder.id))
    expect(coordinator.request(competitor, ['src']).state).toBe('granted')
  })

  it('keeps a live idle worker claim until disposal, then drains its jobs before release', async () => {
    saveExecutor({ workspace: join(h.directory, 'out', 'shared-idle-claims') })
    const first = await h.acceptedTicket(feishu('1', '@bot idle'))
    const holder = claim(first.ticket, ['src'])
    const coordinator = h.runtime.executor.coordination
    const agent = h.agents.get(first.sessionId)!
    agent.status = 'idle'
    expect(coordinator.view(holder).region).toHaveLength(1)
    const job = h.jobs.run(first.sessionId)
    h.jobs.service.kill.mockImplementationOnce(() => 'requested')
    await h.ctx.parallel('agent/disposed', { agent } as never)
    expect(coordinator.view(holder).region).toHaveLength(1)
    h.jobs.end(job, 'killed')
    await waitUntil(() => coordinator.view(holder).region.length === 0)
  })

  it('does not let a late disposal of an old Agent release its replacement claim', async () => {
    saveExecutor({ workspace: join(h.directory, 'out', 'shared-replacement-claims') })
    const first = await h.acceptedTicket(feishu('1', '@bot replacement'))
    const holder = claim(first.ticket, ['src'])
    const agent = h.agents.get(first.sessionId)!
    const old = { ...agent, status: 'idle' }
    await h.ctx.parallel('agent/disposed', { agent: old } as never)
    expect(h.runtime.executor.coordination.view(holder).region).toHaveLength(1)
    expect(agent.cancel).not.toHaveBeenCalled()
  })

  it('stops and releases a host-failed assignment without ending its ticket', async () => {
    saveExecutor({ workspace: join(h.directory, 'out', 'shared-failed-claims') })
    const first = await h.acceptedTicket(feishu('1', '@bot failing'))
    const holder = claim(first.ticket, ['src'])
    const agent = h.agents.get(first.sessionId)!
    await h.ctx.parallel('agent/error', { agent, error: new Error('terminal fixture failure'), turn: 1, step: 1 } as never)
    await waitUntil(() => latestAssignment(h.runtime.store.tickets.get(holder.id)!)?.report?.state === 'failed')
    await waitUntil(() => h.runtime.executor.coordination.view(holder).region.length === 0)
    expect(h.runtime.store.tickets.get(holder.id)?.ended).toBeUndefined()
    expect(agent.cancel).toHaveBeenCalled()
  })
})

describe('a worker can read the region it holds', () => {
  /**
   * The region tool is registered on the Agent's own scope, not through the shared tool host: that is what lets it
   * survive the inherited allow-list a worker runs under. This case pins the consequence — the worker really has the
   * tool, and it answers for the ticket it belongs to — rather than the registration mechanism.
   */
  it('registers orchestrator_region on the worker and answers with its region', async () => {
    const configured = join(h.directory, 'region-workspace')
    saveExecutor({ workspace: configured })
    const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await waitUntil(() => createRequest(sessionId) !== undefined)

    const tool = h.tools.get(sessionId)?.get('orchestrator_region')
    expect(tool).toBeDefined()
    const view = await tool!.execute({ op: 'status' }, { signal: new AbortController().signal }) as { workspace: string; region: unknown[] }
    // A ticket whose assessment declared no paths is unprotected: it has a Workspace to measure against and no region.
    expect(view.region).toEqual([])
    expect(typeof view.workspace).toBe('string')
  })
})
