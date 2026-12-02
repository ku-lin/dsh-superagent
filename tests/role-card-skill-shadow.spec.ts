/**
 * The premise `installCardSkills` rests on, checked against the real DSH tool registry rather than assumed.
 *
 * DSH's `skill` tool publishes its `<available_skills>` catalog only while the calling Session resolves *that*
 * registration (`ctx.tools.get('skill', agent) === skillTool`). If a Session's own layer registers a same-name tool,
 * the resolution must return the Session's tool instead — otherwise the card-scoped loader would sit beside the
 * profile-wide catalog instead of replacing it, and the worker would still see every installed skill name.
 *
 * No host, no restart: a bare Cordis root, the real `@deepseek-ai/dsh-tools` runtime, and two scopes.
 */
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { describe, expect, it } from 'vitest'

const definition = (name: string) => defineTool({
  name, description: `${name} definition`,
  parameters: { name: { type: 'string' as const } },
  output: { schema: { type: 'object' as const, properties: {}, additionalProperties: false }, render: () => [{ type: 'text' as const, text: name }] },
  execute: async () => ({}),
})

describe('a Session-scoped skill loader replaces the host one', () => {
  it('resolves the Session registration ahead of the host registration, and back again once released', () => {
    const root = new Context()
    root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 })
    const runtime = new ToolRuntime(root, { mode: 'native' })
    const host = definition('skill')
    runtime.register(host)
    // The Agent IS the scope key: registering in a scope nobody resolves would prove nothing.
    const agent = {} as never
    const session = createScope(root, agent)

    // Before: the Session resolves the host's loader, which is exactly when DSH publishes the whole catalog.
    expect(runtime.get('skill', agent)).toBe(host)

    const release = session.ctx.tools.register(definition('skill'))
    // While the card's loader is installed, the Session resolves its own tool: the host catalog branch is not taken.
    expect(runtime.get('skill', agent)).not.toBe(host)
    expect(runtime.schemas(agent as never).filter(tool => tool.name === 'skill')).toHaveLength(1)

    release()
    // Releasing the decoration restores the host loader, so nothing is left shadowed after an unmount.
    expect(runtime.get('skill', agent)).toBe(host)
  })
})