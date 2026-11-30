/**
 * A Router's tool surface is a closed allow-list: `ROUTER_TOOLS` plus the tools the plugin registers itself, and nothing a
 * profile or a mounted module contributes.
 *
 * The form matters, not just the outcome. A deny-list only hides what it names at decoration time, so a module mounted
 * mid-conversation added its whole catalogue and the client reported it as a tool-surface update: hundreds of tools the
 * Router then had to choose between. An allow-list hides everything else by construction, including tools that arrive later.
 *
 * Runs against the REAL `@deepseek-ai/dsh-tools` registry and `@deepseek-ai/dsh-scope` keys, because the behaviour under
 * test is exactly the interaction between the two: a module registers into its own scope layer, the preset generation
 * binds under it, the Session binds under that, and `restrict` masks everything the Session inherits.
 */
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import { bindScopeParent, createScope, scopeOf, type ScopeParentBinding, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { expect, it } from 'vitest'
import { routerAllowedToolsForTest } from '../src/app/sessions.ts'

const ROUTER_TOOLS = ['skill', 'read', 'read_image']
const PROFILE_TOOLS = ['write', 'edit', 'pwsh', 'bash', 'glob', 'grep', 'web_search', 'todo_write']

/** A defined scope key; `scopeOf` is declared optional but a `createScope` result always has one. */
const keyOf = (ctx: Context): ScopeKey => scopeOf(ctx) as ScopeKey

/** One tool definition with the shape `defineTool` requires (a parameter DSL plus a JSON-Schema output). */
const tool = (name: string) => defineTool({
  name,
  description: `test tool ${name}`,
  parameters: { note: { type: 'string' as const } },
  output: { schema: { type: 'object' as const, properties: {}, additionalProperties: false }, render: () => [{ type: 'text' as const, text: name }] },
  execute: async () => ({}),
})

/**
 * Build the real scope chain `[session, generation, module]`.
 * The profile's wide tools are global; the preset's own tools (including a shell and a delegation entry) sit in the
 * generation layer; the module's tools sit in the module layer; superagent's own tools sit in the session layer.
 */
function chain(moduleTools: string[], routerTools: string[] = ROUTER_TOOLS) {
  const root = new Context()
  root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 })
  const tools = new ToolRuntime(root, { mode: 'native' })
  for (const name of PROFILE_TOOLS) tools.register(tool(name))

  const moduleScope = createScope(root, { kind: 'module', id: 'test-module' })
  for (const name of moduleTools) moduleScope.ctx.tools.register(tool(name))

  const generationScope = createScope(root, {})
  for (const name of [...routerTools, 'bash', 'spawn_teammate']) generationScope.ctx.tools.register(tool(name))

  const sessionScope = createScope(root, {})
  const own = ['orchestrator_read', 'orchestrator_route']
  for (const name of own) sessionScope.ctx.tools.register(tool(name))

  const binding: ScopeParentBinding = bindScopeParent(keyOf(generationScope.ctx), keyOf(moduleScope.ctx))
  bindScopeParent(keyOf(sessionScope.ctx), keyOf(generationScope.ctx))
  return { root, tools, moduleScope, sessionScope, binding, key: keyOf(sessionScope.ctx), own }
}

/** What the Session actually sees once the Router's allow-list is installed. */
function visibleWithRouterBoundary(scope: { tools: ToolRuntime; sessionScope: { ctx: Context }; key: ScopeKey; own: string[] }) {
  const allow = routerAllowedToolsForTest(scope.tools, scope.key)
  const lift = scope.sessionScope.ctx.tools.restrict({ allow })
  const visible = scope.tools.schemas(scope.key).map(schema => schema.name).sort()
  lift()
  return { allow, visible }
}

it('keeps exactly the Router tools and its own registrations, masking profile and preset tools alike', () => {
  const scope = chain([])
  const { allow, visible } = visibleWithRouterBoundary(scope)
  expect(visible).toEqual([...ROUTER_TOOLS, ...scope.own].sort())
  expect([...allow].sort()).toEqual([...ROUTER_TOOLS].sort())
  expect(visible).not.toContain('write')
  expect(visible).not.toContain('pwsh')
  expect(visible).not.toContain('bash')
  expect(visible).not.toContain('spawn_teammate')
})

it('never shows a mounted module tool, whatever the module is', () => {
  const scope = chain(['ctf_scan_binary', 'ctf_dump'])
  const { visible } = visibleWithRouterBoundary(scope)
  expect(visible).toEqual([...ROUTER_TOOLS, ...scope.own].sort())
  expect(visible).not.toContain('ctf_scan_binary')
  expect(visible).not.toContain('ctf_dump')
})

it('still shows nothing after a module is mounted later, which is the reported tool-surface update', async () => {
  const scope = chain([])
  const before = visibleWithRouterBoundary(scope).visible
  expect(before).toEqual([...ROUTER_TOOLS, ...scope.own].sort())

  // Mount a module after the Router was decorated: the case a deny-list could not cover, because the tool did not exist when
  // the list was computed. The allow-list needs no recomputation, and the late tool stays hidden.
  const next = createScope(scope.root, { kind: 'module', id: 'late-module' })
  next.ctx.tools.register(tool('forensics_timeline'))
  const after = visibleWithRouterBoundary(scope)
  expect([...after.allow].sort()).toEqual([...ROUTER_TOOLS].sort())
  expect(after.visible).not.toContain('forensics_timeline')
})

it('names only the Router tools the profile really provides, so `restrict` cannot refuse the list', () => {
  // A profile without `read_image`: the name must be omitted rather than named, or `restrict` throws and the Router is left
  // undecorated.
  const scope = chain([], ['skill', 'read'])
  const { allow } = visibleWithRouterBoundary(scope)
  expect([...allow].sort()).toEqual(['read', 'skill'])
  expect(() => scope.sessionScope.ctx.tools.restrict({ allow })).not.toThrow()
})
