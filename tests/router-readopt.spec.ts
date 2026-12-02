/**
 * A Router must survive the plugin being replaced in place by a live profile-patch reload.
 *
 * The reload disposes the plugin instance but not the DSH Agents it composed; nothing fires `agent/created` for them
 * again, so a new instance that only listens for that event leaves the Router as an ordinary conversation with the
 * profile's whole tool surface (the bug this pins: the client reported hundreds of added tools and every
 * `orchestrator_*` call answered `unknown tool`).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** The plugin's own lifecycle and re-adoption, as its disposal and next mount call them. */
type Manageable = { release(agent: unknown): void; adoptLiveSessions(): Promise<void> }

it('re-adopts a live Router Session after the instance that composed it is disposed', async () => {
  const id = h.runtime.masterId
  const agent = h.agents.get(id)!
  const sessionTools = h.tools.get(id)!
  const sessions = h.runtime.sessions as unknown as Manageable
  // The first instance composed this Router: its own dispatch tools are registered under the Session's scope.
  expect(sessionTools.has('orchestrator_read')).toBe(true)

  // Disposing the instance (a live patch reload, or an Agent pluck) releases exactly this decoration.
  sessions.release(agent)
  expect(sessionTools.has('orchestrator_read')).toBe(false)

  // The mounted-over instance adopts the Agent that is still running instead of waiting for `agent/created`.
  await sessions.adoptLiveSessions()
  expect(sessionTools.has('orchestrator_read')).toBe(true)
  expect(sessionTools.has('orchestrator_worker_create')).toBe(true)
})

it('leaves a conversation the plugin does not own untouched', async () => {
  const plain = 'session-plain'
  h.agents.set(plain, { id: plain, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    session: { header: { agentPreset: 'standard' }, snapshotEvents: () => [] }, cancel: vi.fn() } as never)
  const sessions = h.runtime.sessions as unknown as Manageable
  await expect(sessions.adoptLiveSessions()).resolves.toBeUndefined()
})