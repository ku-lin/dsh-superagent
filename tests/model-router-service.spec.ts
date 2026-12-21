import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { ModelRouterConfigSchema } from '../src/model-router.ts'
import { selectModel } from '../src/core/model-router.ts'
import { ModelRouter, catalogFromLive } from '../src/app/model-router.ts'

const profile = { provider: 'muze', route: 'magpie-responses', transport: 'responses', model: 'exact', modalities: { input: ['text'], output: ['text'] }, contextWindow: 100000, reasoningDepth: 3, multistep: true, structured: true }
const catalog = { groups: [{ id: 'magpie-responses', models: [{ id: 'exact' }] }], failures: [] }
function fixture(enabled = true) {
  let config = ModelRouterConfigSchema.parse({ enabled, providers: ['muze'], profiles: [profile] })
  const data = new Map<string, unknown>(), handlers = new Map<string, Function>()
  const host = { settings: () => config, catalog: vi.fn(async () => catalog), context: { logger: { warn: vi.fn() } }, lifetime: new AbortController().signal,
    store: { get: (key: string) => data.get(key), set: (key: string, value: unknown) => data.set(key, value), delete: (key: string) => data.delete(key) } }
  const agent = { id: 'worker', ctx: { on: (name: string, fn: Function) => { handlers.set(name, fn); return () => handlers.delete(name) } }, session: { requestHeader: () => undefined, snapshotEvents: () => [] } }
  const router = new ModelRouter(host as never); router.attach(agent as never)
  return { router, host, handlers, data, disable: () => { config = { ...config, enabled: false } }, agent }
}
describe('model router backend integration', () => {
  it('drops an in-flight automatic lookup after a manual pin, even when the lookup fails', async () => {
    for (const fail of [false, true]) {
      const f = fixture()
      f.host.catalog.mockImplementationOnce(async () => {
        f.router.attach(f.agent as never, { manual: true })
        if (fail) throw new Error('offline')
        return catalog
      })
      const native = { provider: 'manual', model: 'new' }
      const assembly = await f.handlers.get('system-prompt/assemble')!({ variables: {} }, {}, async () => ({ variables: native }))
      expect(assembly.variables).toEqual(native)
      expect(await f.handlers.get('agent/request')!({}, async () => native)).toBe(native)
      expect(f.router.decisionFor('worker')).toBeUndefined()
    }
  })
  it('refuses phase changes on unrelated or running conversations without writing overrides', () => {
    const f = fixture()
    expect(() => f.router.rebind({ ...f.agent, id: 'unrelated' } as never, 'hello', {})).toThrow('not owned')
    expect(() => f.router.rebind({ ...f.agent, status: 'running' } as never, 'hello', {})).toThrow('idle')
    expect(f.router.overrideOf('worker')).toBeUndefined()
    expect(f.router.overrideOf('unrelated')).toBeUndefined()
  })
  it('routes prompt and request through the same registered adapter and retains phase overrides', async () => {
    const f = fixture(); f.router.setOverride('worker', 'hello', { transport: 'responses' })
    const prompt = await f.handlers.get('system-prompt/assemble')!({ variables: {} }, {}, async () => ({ variables: {} }))
    const request = await f.handlers.get('agent/request')!({}, async () => ({ provider: 'legacy', model: 'old' }))
    expect(prompt.variables).toMatchObject({ provider: 'magpie-responses', model: 'exact' }); expect(request).toMatchObject(prompt.variables)
    const restored = new ModelRouter(f.host as never); expect(restored.overrideOf('worker')?.override.transport).toBe('responses')
  })
  it('disabled routing performs no lookup and preserves the native request', async () => {
    const f = fixture(false), native = { provider: 'legacy', model: 'old' }
    await f.handlers.get('system-prompt/assemble')!({ variables: {} }, {}, async () => ({ variables: {} }))
    expect(await f.handlers.get('agent/request')!({}, async () => native)).toBe(native); expect(f.host.catalog).not.toHaveBeenCalled()
  })
  it('disabling after assembly clears the pending dynamic request override', async () => {
    const f = fixture(); await f.handlers.get('system-prompt/assemble')!({ variables: {} }, {}, async () => ({ variables: {} })); f.disable()
    const native = { provider: 'legacy', model: 'old' }; expect(await f.handlers.get('agent/request')!({}, async () => native)).toBe(native)
  })
  it('attributes actual request failures and deduplicates replay across service recreation', async () => {
    const f = fixture(); await f.handlers.get('system-prompt/assemble')!({ variables: {} }, {}, async () => ({ variables: {} }))
    await f.handlers.get('agent/request')!({}, async () => ({}))
    f.handlers.get('agent/assistant-stream')!({ agent: f.agent, frame: { type: 'end', outcome: { kind: 'committed', eventType: 'assistant/attempt' } } })
    expect(f.router.feedback().records).toHaveLength(0)
    const payload = { provider: 'magpie-responses', turn: 1, step: 1, failure: { status: 429, message: 'synthetic-secret' } }
    await f.handlers.get('agent/request-error')!(payload, async () => undefined)
    expect(f.router.feedback().records).toHaveLength(1); const record = f.router.feedback().records[0]!
    const restored = new ModelRouter(f.host as never); restored.recordFeedback({ ...record, at: 'different-time' }); expect(restored.feedback().records).toHaveLength(1)
    expect(record).toMatchObject({ provider: 'muze', model: 'exact', success: false, failure: '429' })
  })
  it('intersects exact IDs by registered route and refuses incomplete catalogs', () => {
    const config = ModelRouterConfigSchema.parse({ enabled: true, providers: ['muze'], profiles: [profile] })
    expect(catalogFromLive({ data: [{ id: 'delisted' }] }, catalog as never, config).groups).toEqual([])
    const live = catalogFromLive({ data: [{ id: 'exact' }], has_more: true }, catalog as never, config)
    expect(selectModel(config, { description: 'hello' }, live).selected).toBeNull()
    expect(selectModel(config, { description: 'hello', transport: 'chat' }, catalog).candidates[0]?.exclusions).toContain('transport:chat')
  })
  it('loads ten exact Muze profiles while unknown capability evidence fails hard gates', () => {
    const config = ModelRouterConfigSchema.parse(JSON.parse(readFileSync(new URL('../examples/model-router-muze.json', import.meta.url), 'utf8')))
    expect(config.profiles).toHaveLength(10); expect(config.routeAliases).toEqual({})
    const codex = config.profiles.find(p => p.model === 'muze/codex-auto-review')!; expect(codex.reasoningDepth).toBeNull(); expect(codex.contextWindow).toBeNull(); expect(codex.reasoningEfforts).toEqual([])
    expect(config.profiles.every(p => p.provider === 'muze' && p.route === 'magpie-responses' && p.transport === 'responses')).toBe(true)
    const decision = selectModel({ ...config, enabled: true }, { description: 'hello' }, { groups: [{ id: 'magpie-responses', models: config.profiles.map(p => ({ id: p.model })) }] })
    expect(decision.selected).toBeNull(); expect(decision.candidates.every(p => p.exclusions.some(e => e.startsWith('reasoning-depth:')))).toBe(true)
  })
})

describe('transport and catalog regressions', () => {
  it('enforces both transport directions and infers legacy adapter transport', () => {
    const config = ModelRouterConfigSchema.parse({enabled:true, profiles:[{...profile, provider:'magpie', route:undefined, transport:undefined}]})
    const live = {groups:[{id:'magpie',models:[{id:'exact'}]}]}
    expect(selectModel(config,{description:'hello',transport:'chat'},live).selected?.provider).toBe('magpie')
    expect(selectModel(config,{description:'hello',transport:'responses'},live).selected).toBeNull()
    const inconsistent = {...config, profiles:config.profiles.map(p=>({...p,transport:'responses' as const}))}
    expect(selectModel(inconsistent,{description:'hello'},live).candidates[0]?.exclusions).toContain('transport-route-mismatch')
  })
  it('rejects complete=false and failed executable routes despite retained model rows', () => {
    const config = ModelRouterConfigSchema.parse({enabled:true,providers:['muze'],profiles:[profile]})
    const incomplete = catalogFromLive({data:[{id:'exact'}],complete:false},catalog as never,config)
    expect(selectModel(config,{description:'hello'},incomplete).reason).toContain('catalog-incomplete')
    const failed = catalogFromLive({data:[{id:'exact'}]},{...catalog,failures:[{id:'magpie-responses'}]} as never,config)
    expect(selectModel(config,{description:'hello'},failed).selected).toBeNull()
  })
  it('keeps manual sessions entirely outside lookup and mutation hooks', async () => {
    const f=fixture();f.router.attach(f.agent as never,{manual:true})
    const native={provider:'manual',model:'exact',reasoningEffort:'high'}
    const assembly={variables:{provider:'manual',model:'exact'}}
    expect(await f.handlers.get('system-prompt/assemble')!(assembly,{},async()=>assembly)).toBe(assembly)
    expect(await f.handlers.get('agent/request')!({},async()=>native)).toBe(native)
    expect(f.host.catalog).not.toHaveBeenCalled();expect(f.router.decisionFor('worker')).toBeUndefined()
  })
  it('refreshes delisting and refuses before downstream assembly can execute', async () => {
    const f=fixture();await f.router.refresh()
    f.host.catalog.mockResolvedValueOnce({groups:[{id:'magpie-responses',models:[{id:'other'}]}],failures:[]})
    await f.router.refresh();const next=vi.fn(async()=>({variables:{}}))
    await expect(f.handlers.get('system-prompt/assemble')!({variables:{}},{},next)).rejects.toThrow('no eligible model')
    expect(next).not.toHaveBeenCalled();expect(f.router.decisionFor('worker')?.selected).toBeNull()
  })
  it('does not fabricate unknown input/output, context, quality or structured support', () => {
    const config=ModelRouterConfigSchema.parse({enabled:true,providers:['muze'],profiles:[{...profile,modalities:{input:null,output:null},contextWindow:null,reasoningDepth:null,multistep:null,structured:null}]})
    const result=selectModel(config,{description:'hello',reasoningDepth:1,structured:true,multistep:true},catalog)
    expect(result.selected).toBeNull();expect(result.candidates[0]?.exclusions).toEqual(expect.arrayContaining(['input-modality:text','output-modality:text','reasoning-depth:1','structured','multistep']))
  })
})
