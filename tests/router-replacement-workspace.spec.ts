/**
 * A replacement Router joins the Router's own Workspace, never the directory its predecessor happened to sit in.
 *
 * This pins the one link the boundary tests cannot see: the Runtime's `RefreshHost.workspace` wiring. The archive-and-
 * refresh engine already takes the Workspace id from that boundary, and `router-directory.spec.ts` already proves which
 * directory `routerDir` resolves to; what was missing was a test that the *Runtime* answers that Router Workspace even
 * when the Session being replaced lives somewhere else. A refresh that inherited the predecessor's folder was the whole
 * bug: every generation drifted to wherever the last one ran, so the Router could never be filed on its own.
 *
 * Falsification: restore the previous wiring (`workspace: replacing => ctx.agents.get(replacing).session.header.cwd` based)
 * and this case fails, because the staged replacement would carry the predecessor's directory instead of the Router's.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { ROUTER_PRESET } from '../src/app/router-sessions.ts'
import { samePath } from '../src/app/sessions.ts'
import { startRuntime } from './fixtures/host.ts'

describe('a replacement Router joins the Router Workspace', () => {
  it('stages the replacement in the Router directory even when the replaced Session lives elsewhere', async () => {
    const host = await startRuntime()
    try {
      const routerDir = host.runtime.sessions.routerDirectory()
      const elsewhere = join(host.directory, 'some-other-project')
      // A predecessor whose own `cwd` is a different directory: the previous rule staged the replacement there, which is
      // exactly the drift this test forbids. The new wiring must ignore it and ask the Router Workspace instead.
      host.agents.set('session-predecessor', {
        id: 'session-predecessor', status: 'idle', inbox: { nextTurn: [], nextStep: [] },
        session: { header: { cwd: elsewhere, agentPreset: ROUTER_PRESET }, snapshotEvents: () => [] },
      } as never)
      host.controller.create.mockClear()

      await host.runtime.routerHost!.create('session-replacement', 'project-x', 'session-predecessor')

      const call = host.controller.create.mock.calls.at(-1)![0] as { sessionId: string; workspaceId: string; agentPreset: string }
      expect(call.sessionId).toBe('session-replacement')
      expect(call.agentPreset).toBe(ROUTER_PRESET)
      // The Router's own directory, not the predecessor's.
      expect(samePath(call.workspaceId, routerDir)).toBe(true)
      expect(samePath(call.workspaceId, elsewhere)).toBe(false)
    } finally { await host.stop() }
  })
})
