import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const definition = (name: string) => defineTool({ name, description: `${name} definition`,
  parameters: { note: { type: 'string' as const } },
  output: { schema: { type: 'object' as const, properties: {}, additionalProperties: false }, render: () => [{ type: 'text' as const, text: name }] },
  execute: async () => ({}),
})

function realWorkerTools(localLeaks: string[] = []) {
  const root = new Context()
  const section = vi.fn(() => () => {})
  root.provide('systemPrompt', { tools: () => () => {}, section, getSectionOrder: () => 0 })
  const runtime = new ToolRuntime(root, { mode: 'native' })
  // `subagent` is what the real preset contributes to every conversation, inherited by the worker rather than
  // registered by it. It is here so the leak check cannot pass by simply never seeing an inherited tool the card
  // does not allow — the reason a card-bound worker could not be created in production.
  for (const name of ['read', 'grep', 'glob', 'read_image', 'write', 'edit', 'pwsh', 'subagent', 'mcp__rea__open_binary', 'mcp__genoffice__create_docx']) runtime.register(definition(name))
  const generation = createScope(root, {})
  const session = createScope(root, {})
  const scope = scopeOf(session.ctx)!
  bindScopeParent(scope, scopeOf(generation.ctx)!)
  for (const name of localLeaks) session.ctx.tools.register(definition(name))
  return { root, generation, runtime, session, scope, section }
}

async function create(role = 'scout-planner', localLeaks: string[] = [], requestId = 'role-test') {
  const real = realWorkerTools(localLeaks)
  const listeners = vi.spyOn(h.ctx, 'on')
  const original = h.controller.create.getMockImplementation()!
  h.controller.create.mockImplementation((async (input: { sessionId: string }) => {
    await original(input)
    const agent = h.agents.get(input.sessionId)!
    const actual = createScope(real.root, agent as never, { parent: scopeOf(real.generation.ctx)! })
    for (const name of localLeaks) actual.ctx.tools.register(definition(name))
    Object.assign(agent, { ctx: actual.ctx })
    Object.assign((agent as unknown as { session: object }).session, { header: { agentPreset: 'standard', cwd: h.directory } })
    // The production tool service uses Agent as the scope key.
    // Agent is the actual registration scope, not an extra child of it.
    return { sessionId: input.sessionId }
  }) as never)
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_worker_create')!
  const result = await tool.execute({ request_id: requestId, title: 'Inspect', directory: h.directory, text: 'Read this task only', role_card_id: role }, { signal: new AbortController().signal }) as { session?: string; refused?: string }
  const check = listeners.mock.calls.find(([event]) => String(event) === 'agent/pre-step')?.[1] as unknown as
    ((payload: { agent: unknown }, next: () => Promise<{ kind: 'enter'; messages: never[] }>) => Promise<{ kind: string }>) | undefined
  return { ...real, result, check }
}

it('accepts a model-facing role card and hides real MCP schemas before delivery', async () => {
  const { runtime, result, section } = await create()
  expect(result.refused).toBeUndefined()
  expect(result.session).toBeDefined()
  const agent = h.agents.get(result.session!)!
  const names = runtime.schemas(agent as never).map(tool => tool.name).sort()
  expect(names).toEqual(['glob', 'grep', 'read', 'read_image'])
  expect(h.deliveries).toHaveBeenCalledWith(expect.objectContaining({ sessionId: result.session, text: 'Read this task only' }))
  expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'dsh-superagent-role-card' }))
})

it('checks late own-layer tools and stale bindings before admitting another model step', async () => {
  const { runtime, result, check } = await create()
  expect(check).toBeDefined()
  const agent = h.agents.get(result.session!)!
  const next = async () => ({ kind: 'enter' as const, messages: [] as never[] })
  expect((await check!({ agent }, next)).kind).toBe('enter')
  runtime.register(definition('mcp__rea__late_global'))
  expect(runtime.schemas(agent as never).map(t => t.name)).not.toContain('mcp__rea__late_global')
  const agentCtx = (agent as unknown as { ctx: Context }).ctx
  const remove = agentCtx.tools.register(definition('mcp__rea__late_local'))
  expect((await check!({ agent }, next)).kind).toBe('reject')
  remove()
  expect((await check!({ agent }, next)).kind).toBe('enter')
  const key = h.runtime.store.keys(KV.sessions.directWorker)[0]!
  const recordKey = key as ReturnType<typeof KV.sessions.directWorker>
  const saved = h.runtime.store.get(recordKey)!
  h.runtime.store.set(recordKey, { ...saved, roleCardVersion: 'obsolete' })
  expect((await check!({ agent }, next)).kind).toBe('reject')
})

it('refuses a local-layer leak rather than pretending the inherited mask hides it', async () => {
  const { result } = await create('scout-planner', ['mcp__rea__local_tool'])
  expect(result.refused).toMatch(/isolation unavailable/)
  expect(h.deliveries).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'Read this task only' }))
})

// The production failure this guards: a card that does not name `subagent` still inherits it from the preset. The
// allow-list masks inherited tools, so the worker's own surface is exactly the card's — refusing it was a false
// positive that made every role card unusable.
it('creates a card worker when the unlisted tool is only inherited, not registered by the worker', async () => {
  const { result, runtime } = await create('forensics-mobile')
  expect(result.refused).toBeUndefined()
  expect(result.session).toBeDefined()
  const agent = h.agents.get(result.session!)!
  // The inherited `subagent` is masked rather than removed from the registry, so the card's surface stays the card's.
  expect(runtime.schemas(agent as never).map(tool => tool.name)).not.toContain('subagent')
  // …and `subagent` really does exist in the registry, so the passing assertion above is not vacuous.
  expect((runtime as unknown as { get: (name: string, scope?: unknown) => unknown }).get('subagent')).toBeDefined()
})

// The preset is the other half of the same leak: `standard` mounts the subagent tool in the Session's OWN layer, where
// `restrict` cannot mask it. A card worker therefore runs the role preset, which mounts only the four families.
it('runs a card worker under the role preset', async () => {
  await create('forensics-mobile')
  expect(h.controller.create).toHaveBeenCalledWith(expect.objectContaining({ agentPreset: 'dsh-superagent-role' }))
})

// A card may tolerate a preset's plumbing by naming it. `job_list` is in forensics-mobile's `pipeline_tools`.
it('tolerates a pipeline tool the card names', async () => {
  const tolerated = await create('forensics-mobile', ['job_list'], 'role-pipeline-1')
  expect(tolerated.result.refused).toBeUndefined()
  expect(tolerated.result.session).toBeDefined()
})

// …but only the names it lists: an own-layer tool outside both lists is still refused, and named.
it('refuses an own-layer tool that is neither granted nor in the pipeline list', async () => {
  const mixed = await create('forensics-mobile', ['job_list', 'web_search'], 'role-pipeline-2')
  expect(mixed.result.refused).toMatch(/web_search/)
  expect(mixed.result.refused).not.toMatch(/job_list/)
})

/** The `model/selection` events a worker Session recorded, as the worker's first request would read them. */
const selections = (session: string) => {
  // FakeAgent carries only what the orchestrator reads; the Session object is attached to it at runtime.
  const append = (h.agents.get(session) as unknown as { session: { append: ReturnType<typeof vi.fn> } }).session.append
  return append.mock.calls.filter(([type]) => type === 'model/selection').map(([, value]) => value)
}

// The explicit route is the person's "use the strong model for this one" channel. It rides the same session event
// DSH's own picker writes, so the first request already carries it and no later turn re-decides it.
it('seeds an explicitly requested model on the direct worker', async () => {
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_worker_create', {
    request_id: 'model-explicit', title: 'Hard task', directory: h.directory, text: 'Do the hard thing',
    model: { provider: 'magpie-responses', model: 'group/gpt-6-1-sol' },
  }) as { session?: string; refused?: string }
  expect(result.refused).toBeUndefined()
  expect(selections(result.session!)).toEqual([{ provider: 'magpie-responses', model: 'group/gpt-6-1-sol' }])
})

// Without the argument the Execution settings decide, which is what makes "worker default = DeepSeek" a settings
// change rather than a per-call one — and what keeps the automatic path from ever picking the expensive model.
it('falls back to the configured worker model when none is requested', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings,
    executor: { ...settings.executor, model: { provider: 'magpie', model: 'group/deepseek-v4.1f-cheep' } } })
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_worker_create', {
    request_id: 'model-default', title: 'Ordinary task', directory: h.directory, text: 'Do the ordinary thing',
  }) as { session?: string; refused?: string }
  expect(result.refused).toBeUndefined()
  expect(selections(result.session!)).toEqual([{ provider: 'magpie', model: 'group/deepseek-v4.1f-cheep' }])
})

// An unavailable route is refused with what the provider layer said, rather than starting a worker that cannot
// answer. This is the production mouthful the host printed on 2026-12-04: `no adapter registered for provider "magpie"`.
it('refuses an explicit model the live providers cannot serve', async () => {
  const llm = h.ctx.get('llm') as unknown as { resolveCallConfig: ReturnType<typeof vi.fn> }
  llm.resolveCallConfig.mockRejectedValueOnce(new Error('no adapter registered for provider "magpie"'))
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_worker_create', {
    request_id: 'model-unavailable', title: 'Unavailable', directory: h.directory, text: 'Try anyway',
    model: { provider: 'magpie', model: 'group/deepseek-v4.1f-cheep' },
  }) as { session?: string; refused?: string }
  expect(result.refused).toMatch(/no adapter registered for provider "magpie"/)
  expect(result.session).toBeUndefined()
})

