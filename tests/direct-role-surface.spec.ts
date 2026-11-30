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

function realWorkerTools(localLeak = false) {
  const root = new Context()
  const section = vi.fn(() => () => {})
  root.provide('systemPrompt', { tools: () => () => {}, section, getSectionOrder: () => 0 })
  const runtime = new ToolRuntime(root, { mode: 'native' })
  for (const name of ['read', 'grep', 'glob', 'read_image', 'write', 'edit', 'pwsh', 'mcp__rea__open_binary', 'mcp__genoffice__create_docx']) runtime.register(definition(name))
  const generation = createScope(root, {})
  const session = createScope(root, {})
  const scope = scopeOf(session.ctx)!
  bindScopeParent(scope, scopeOf(generation.ctx)!)
  if (localLeak) session.ctx.tools.register(definition('mcp__rea__local_tool'))
  return { root, generation, runtime, session, scope, section }
}

async function create(role = 'scout-planner', localLeak = false) {
  const real = realWorkerTools(localLeak)
  const listeners = vi.spyOn(h.ctx, 'on')
  const original = h.controller.create.getMockImplementation()!
  h.controller.create.mockImplementation((async (input: { sessionId: string }) => {
    await original(input)
    const agent = h.agents.get(input.sessionId)!
    const actual = createScope(real.root, agent as never, { parent: scopeOf(real.generation.ctx)! })
    if (localLeak) actual.ctx.tools.register(definition('mcp__rea__local_tool'))
    Object.assign(agent, { ctx: actual.ctx })
    Object.assign((agent as unknown as { session: object }).session, { header: { agentPreset: 'standard', cwd: h.directory } })
    // The production tool service uses Agent as the scope key.
    // Agent is the actual registration scope, not an extra child of it.
    return { sessionId: input.sessionId }
  }) as never)
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_worker_create')!
  const result = await tool.execute({ request_id: 'role-test', title: 'Inspect', directory: h.directory, text: 'Read this task only', role_card_id: role }, { signal: new AbortController().signal }) as { session?: string; refused?: string }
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
  const { result } = await create('scout-planner', true)
  expect(result.refused).toMatch(/isolation unavailable/)
  expect(h.deliveries).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'Read this task only' }))
})
