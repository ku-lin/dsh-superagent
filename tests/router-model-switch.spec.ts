import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { startRuntime, type Host } from './fixtures/host.ts'

// Exercise the actual DSH selection cache and request middleware, optionally against a deployed Web profile.
const entry = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller',
  process.env.DSH_SWITCH_TEST_PROFILE ? { paths: [process.env.DSH_SWITCH_TEST_PROFILE] } : undefined)
const { ApiSessionAgentController } = await import(new URL('types/agent.js', pathToFileURL(entry)).href)
const model = { provider: 'adapter', model: 'group/exact', reasoningEffort: 'high' }
let h: Host, session: string, worker: Agent
const change = (args: object, session_id = session) => h.runTool(h.runtime.masterId, 'orchestrator_model_route', { session_id, ...args })
const listModels = vi.fn(async () => [{ id: model.model }])
beforeEach(async () => {
  h = await startRuntime()
  const native = new ApiSessionAgentController({ typert: { lookups: { configure() {} }, contexts: { configureHost() {} } },
    sessionProjections: { stateOf: () => ({ pending: null }) }, agentDefaultModel: { currentSelection: () => ({ provider: 'old', model: 'default' }) } })
  Object.assign(h.controller, { agents: native })
  Object.assign(h.ctx.llm, { listProviders: () => [{ id: model.provider }], listModels })
  session = String((await h.runTool(h.runtime.masterId, 'orchestrator_worker_create', {
    request_id: 'switch', title: 'worker', directory: h.directory, text: 'begin',
  })).session)
  worker = h.agents.get(session) as unknown as Agent
  Object.assign(worker, { session: Session.create(SessionId(session)) })
  worker.session.append('request/header', { header: { config: { provider: 'old', model: 'before' } }, reason: 'initial' })
  native.selectionFor(worker)
  h.controller.resolveAgent.mockClear()
})
afterEach(async () => { await h.stop() })

it('keeps the in-flight step, then switches prompt and request on a busy worker without waking it or changing defaults', async () => {
  const assembly = { variables: {} }
  const assemble = () => worker.ctx.waterfall('system-prompt/assemble', assembly as never, {} as never, async () => assembly as never)
  const request = () => agentEvents(worker.ctx, worker).waterfall('agent/request', {
    turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ provider: 'base', model: 'base' }))
  const before = h.deliveries.mock.calls.length
  expect(worker.status).toBe('running')
  await assemble()
  expect(await change({ model })).toEqual({ session, selected: model, effective: 'next_request' })
  expect(await request()).toEqual({ provider: 'old', model: 'before' })
  expect((await assemble()).variables).toMatchObject({ provider: model.provider, model: model.model })
  expect(await request()).toEqual(model)
  expect(worker.session.snapshotEvents().at(-1)).toMatchObject({ type: 'model/selection', data: model })
  expect(h.controller.selectModel).not.toHaveBeenCalled()
  expect(worker.cancel).not.toHaveBeenCalled()
  expect(h.deliveries).toHaveBeenCalledTimes(before)
  expect(h.ctx.sessionPersistence.flush).toHaveBeenCalled()
})

it('switches self, resolves cold workers and returns the normalized model without inheriting effort', async () => {
  const simple = { provider: model.provider, model: model.model }
  expect(await change({ model: simple }, 'self')).toMatchObject({ session: h.runtime.masterId, selected: simple })
  const cold = h.agents.get(session)!
  h.agents.delete(session)
  h.controller.resolveAgent.mockImplementationOnce(async id => { h.agents.set(id, cold); return { agent: cold } })
  expect(await change({ model: simple })).toEqual({ session, selected: simple, effective: 'next_request' })
  expect(h.controller.selectModel).not.toHaveBeenCalled()
})

it('rejects invalid, ambiguous and unsupported selections without committing a change', async () => {
  expect((await change({})).refused).toBeTruthy()
  expect((await change({ model, routing: {} })).refused).toBeTruthy()
  expect((await change({ model: { ...model, provider: 'wrong' } })).refused).toMatch(/provider/)
  expect((await change({ model: { ...model, model: 'wrong' } })).refused).toMatch(/model/)
  vi.mocked(h.ctx.llm.resolveCallConfig).mockRejectedValueOnce(new Error('unsupported reasoning effort'))
  expect((await change({ model })).refused).toMatch(/effort/)
  Object.assign(h.controller, { agents: undefined })
  expect((await change({ model })).refused).toMatch(/unavailable/)
  expect(h.controller.selectModel).not.toHaveBeenCalled()
  expect(worker.session.snapshotEvents().at(-1)?.type).toBe('request/header')
})

it('denies foreign and archived sessions before resolution and checks again after catalog I/O', async () => {
  expect((await change({ model }, 'unknown')).refused).toBeTruthy()
  const archived = [session]
  Object.assign(h.workspaceRegistry, { archivedSessionIds: archived })
  expect((await change({ model })).refused).toBeTruthy()
  archived.pop()
  expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  listModels.mockImplementationOnce(async () => {
    h.runtime.store.db.prepare('UPDATE router_task SET project_id=? WHERE session_id=?').run('other', session)
    return [{ id: model.model }]
  })
  expect((await change({ model })).refused).toBeTruthy()
  h.controller.resolveAgent.mockClear()
  expect((await change({ routing: {} })).refused).toBeTruthy()
  expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  expect(worker.session.snapshotEvents().at(-1)?.type).toBe('request/header')
})

it('persists manual priority, hands back to auto and respects subsequent UI choices', async () => {
  expect((await change({ model })).selected).toEqual(model)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, router: { ...settings.router, enabled: true } })
  const router = h.runtime.modelRouter!
  router.detach(worker); router.attach(worker)
  expect(router.routes(worker)).toBe(false)
  expect(await change({ routing: {} })).toMatchObject({ session, routing: {}, enabled: true })
  expect(router.routes(worker)).toBe(true)
  worker.session.append('model/selection', { provider: 'new', model: 'user-choice' })
  expect(router.routes(worker)).toBe(false)
})

it('refuses disabled auto without releasing the pin and shows how to retry on the same session', async () => {
  const router = h.runtime.modelRouter!
  expect(router.enabled()).toBe(false)
  const original = router.setOverride(session, 'prior task', { balance: 17 })
  expect(await change({ model })).toMatchObject({ selected: model })
  h.controller.resolveAgent.mockClear()
  const events = worker.session.snapshotEvents().length
  const result = await change({ routing: {}, task: 'switch to group/exact' })
  expect(result).toMatchObject({ session, enabled: false, effective: 'unchanged', refused: expect.stringMatching(/disabled/),
    example: { session_id: session, model: { provider: expect.any(String), model: expect.any(String) } } })
  expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  expect(router.overrideOf(session)).toEqual(original)
  expect(worker.session.snapshotEvents()).toHaveLength(events)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, router: { ...settings.router, enabled: true } })
  expect(router.routes(worker)).toBe(false)
  expect(worker.cancel).not.toHaveBeenCalled()
})

it('explains misplaced model fields and accepts the exact selection as a JSON object string', async () => {
  await expect(change({ routing: { ...model, transport: 'chat' }, task: 'switch' })).rejects.toThrow('top-level model')
  expect(await change({ model: JSON.stringify(model) })).toEqual({ session, selected: model, effective: 'next_request' })
  await expect(change({ model: JSON.stringify({ ...model, extra: true }) })).rejects.toThrow()
  expect(worker.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
})

it('decodes one settings object without bypassing executor guards or changing the current session', async () => {
  const store = h.runtime.store
  const before = store.settings().executor
  const revision = store.blockRevision('executor')
  const save = (value: unknown, rev = revision) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save',
    { block: 'executor', revision: rev, value })
  const value = JSON.stringify({ ...before, model })
  for (const invalid of ['{', 'null', '[]', JSON.stringify(value), JSON.stringify({ ...before, prepare: 'other' })])
    await expect(save(invalid)).rejects.toThrow()
  expect(store.settings().executor).toEqual(before)
  expect(await save(value)).toMatchObject({ saved: true, revision: revision + 1 })
  expect(store.settings().executor).toEqual({ ...before, model })
  await expect(save(value)).rejects.toThrow(/changed/)
  expect(worker.session.snapshotEvents().at(-1)?.type).toBe('request/header')
})
