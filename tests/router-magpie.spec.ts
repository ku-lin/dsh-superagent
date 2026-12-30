import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { startRuntime, type Host } from './fixtures/host.ts'

const provider = 'magpie-responses'
const route = { api: 'openai-responses', baseURL: 'http://127.0.0.1:3425/v1', apiKeyEnv: 'TEST_REF' }
let h: Host, profile: typeof route, key: string
const discover = vi.fn(async () => [{ id: key === 'synthetic-A' ? 'first' : 'second' }, { id: 'other' }])
const describeKey = vi.fn(async (_ref: string) => ({ configured: !!key, source: 'file', value: key }))
const read = (resource = 'magpie') => h.runTool(h.runtime.masterId, 'orchestrator_read', { resource })
const emitHost = (event: string, ...args: string[]) => (h.ctx as unknown as { emit(event: string, ...args: string[]): void }).emit(event, ...args)
const notify = (ref = 'TEST_REF') => emitHost('credentials/reference-updated', ref)
const live = `magpie/${provider}`
beforeEach(async () => {
  h = await startRuntime()
  profile = { ...route }; key = 'synthetic-A'
  h.ctx.reflect.provide('credentials', { describe: describeKey, resolve: () => { throw new Error('must not resolve') } })
  h.ctx.reflect.provide('settings', { describe: (options: unknown) => {
    expect(options).toEqual({ redactSecrets: true })
    return [{ ns: 'pi', value: { providers: { [provider]: profile } } }]
  } })
  Object.assign(h.ctx.llm, { listConfigurableProviders: () => [{ provider, settingsNs: 'pi', settingsPath: ['providers', provider] }],
    discoverModels: discover, listModels: async () => [{ id: 'second' }] })
  const service = h.runtime.modelRouter!.magpie
  service.dispose(); service.install(h.directory)
})
afterEach(async () => { await h.stop(); vi.clearAllMocks() })

it('tracks rotation on the same Router with automatic scoring off, without leaking the secret', async () => {
  expect(h.runtime.modelRouter!.enabled()).toBe(false)
  const initial = await read()
  expect(initial).toMatchObject({ revision: 0, routes: [{ credential: { configured: true, source: 'file' }, last_request: null }] })
  expect(JSON.stringify(initial)).not.toContain(key)
  expect(discover).not.toHaveBeenCalled()
  expect(await read(live)).toMatchObject({ items: [{ id: 'first', registered: false }, { id: 'other' }] })
  expect(discover).toHaveBeenCalledWith('pi', { provider, api: route.api, baseURL: route.baseURL }, expect.any(AbortSignal))
  key = 'synthetic-B'; notify('unrelated'); expect((await read()).revision).toBe(0)
  notify()
  expect(await read()).toMatchObject({ revision: 1, changes: { credential: expect.any(String) }, routes: [{ last_request: null }] })
  expect(await read(live)).toMatchObject({ revision: 1, items: [{ id: 'second', registered: true }, { id: 'other' }] })
  expect(JSON.stringify(await read())).not.toContain(key)
  key = ''; notify()
  expect(await read()).toMatchObject({ routes: [{ credential: { configured: false } }] })
})

it('follows an updated host reference and invalidates on Magpie desktop saves without reading their contents', async () => {
  profile.apiKeyEnv = 'NEW_REF'
  emitHost('loader/volatile-update')
  notify(); notify('NEW_REF')
  expect(await read()).toMatchObject({ revision: 2, changes: { profile: expect.any(String), credential: expect.any(String) } })
  expect(describeKey).toHaveBeenCalledWith('NEW_REF')
  writeFileSync(join(h.directory, 'providers.json'), 'not json')
  await vi.waitFor(async () => expect(await read()).toMatchObject({ changes: { providers: expect.any(String) } }))
})

it('does not treat a public listing, an old response, or a committed failed attempt as a successful generation', async () => {
  const agent = h.agents.get(h.runtime.masterId) as unknown as Agent
  const events = agentEvents(agent.ctx, agent)
  const step = { turn: 1, step: 1, signal: new AbortController().signal }
  const request = () => events.waterfall('agent/request', step, async () => ({ provider, model: 'first' }))
  const end = (eventType: string) => events.emit('agent/assistant-stream', { frame: { type: 'end', outcome: { kind: 'committed', eventType } } } as never)
  await request(); notify(); end('assistant/message'); await read(live)
  expect(await read()).toMatchObject({ routes: [{ last_request: null }] })
  await request(); end('assistant/attempt')
  await events.waterfall('agent/request-error', { ...step, provider, failure: { status: 401, message: key } } as never, async () => undefined)
  expect(await read()).toMatchObject({ routes: [{ last_request: { result: 'unauthorized' } }] })
  expect(JSON.stringify(await read())).not.toContain(key)
  notify(); await request(); end('assistant/message')
  expect(await read()).toMatchObject({ routes: [{ last_request: { result: 'response' } }] })
})

it('never probes foreign endpoints and only returns fixed error codes', async () => {
  for (const url of ['https://example.org/v1', 'http://127.0.0.1:3425@evil/v1', `${route.baseURL}?token=x`, 'http://localhost:9090/v1']) {
    profile.baseURL = url
    expect(await read(live)).toEqual({ listing: 'unsupported' })
  }
  expect(discover).not.toHaveBeenCalled()
  profile.baseURL = route.baseURL
  discover.mockRejectedValueOnce(new Error(`answered 403 ${key}`))
  expect(await read(live)).toEqual({ listing: 'denied' })
  discover.mockImplementationOnce(async () => { notify(); return [{ id: 'old' }] })
  expect(await read(live)).toEqual({ listing: 'configuration_changed' })
})

it('cancels discovery even if the host list stalls and releases notifications on shutdown', async () => {
  const state = h.runtime.modelRouter!.magpie
  const cancel = new AbortController()
  Object.assign(h.ctx.llm, { listModels: () => new Promise(() => {}) })
  const pending = state.discover(provider, cancel.signal)
  cancel.abort()
  expect(await pending).toEqual({ listing: 'aborted' })
  state.dispose(); notify()
  expect(await state.status()).toMatchObject({ watching_magpie: false, revision: 0 })
})

it('rejects stale catalog completions and bypasses the TTL on adapter changes', async () => {
  const router = h.runtime.modelRouter!
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  const modelCatalog = vi.fn(async () => ({ groups: [{ id: provider, models: [{ id: 'new' }] }], failures: [] }))
  modelCatalog.mockImplementationOnce(async () => { await ready; return { groups: [], failures: [] } })
  Object.assign(h.controller, { modelCatalog })
  const first = router.ensureCatalog()
  notify(); await router.ensureCatalog(); release()
  await expect(first).rejects.toThrow('configuration changed')
  expect(router.snapshot()?.models).toEqual(['new'])
  h.ctx.emit('llm/adapters-updated')
  await router.ensureCatalog()
  expect(modelCatalog).toHaveBeenCalledTimes(3)
})
