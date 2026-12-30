import { describe, expect, it } from 'vitest'
import { gateWithAutoMount, type ModuleLayerService } from '../src/app/module-gate.ts'

/** A service whose workspace becomes loaded only after `ensureWorkspaceLoaded` runs. */
function service(initial: 'not-loaded' | 'failed' = 'not-loaded') {
  let loaded = false
  let ensures = 0
  let stateWord: string = initial
  const api: ModuleLayerService = {
    async states() {
      return { mod: { isolation: 'scope', state: loaded ? 'running' : stateWord } }
    },
    async stateOfWorkspace(workspaceId) {
      return loaded
        ? { workspaceId, moduleIds: ['mod'], loaded: true }
        : { workspaceId, moduleIds: ['mod'], loaded: false, reason: 'module-not-loaded:mod' }
    },
    async ensureWorkspaceLoaded() {
      ensures += 1
      if (stateWord === 'failed') {
        return { ok: false, workspaceId: 'ws', moduleIds: ['mod'], mounted: [], elapsedMs: 1, error: 'module mod is failed' }
      }
      loaded = true
      return { ok: true, workspaceId: 'ws', moduleIds: ['mod'], mounted: ['mod'], elapsedMs: 5 }
    },
  }
  return { api, ensures: () => ensures, setState: (value: 'not-loaded' | 'failed') => { stateWord = value } }
}

describe('gateWithAutoMount', () => {
  it('mounts once, retries once, and logs the auto-mount', async () => {
    const fixture = service()
    const logs: string[] = []
    const verdict = await gateWithAutoMount(fixture.api, 'ws', { log: (message) => logs.push(message) })
    expect(verdict.refused).toBe(false)
    expect(fixture.ensures()).toBe(1)
    expect(logs).toEqual(['module gate: auto-mounted mod for ws in 5ms'])
  })

  it('never retries a failed module and keeps the refusal', async () => {
    const fixture = service('failed')
    const verdict = await gateWithAutoMount(fixture.api, 'ws')
    expect(verdict.refused).toBe(true)
    expect(fixture.ensures()).toBe(0)
  })

  it('reports the mount error in the refusal (for example a process module)', async () => {
    const fixture = service()
    const verdict = await gateWithAutoMount({ ...fixture.api, async ensureWorkspaceLoaded() {
      return { ok: false, workspaceId: 'ws', moduleIds: ['ark'], mounted: [], elapsedMs: 1, error: 'process module ark must be started, not mounted in-process' }
    } }, 'ws')
    expect(verdict.refused).toBe(true)
    if (verdict.refused) expect(verdict.reason).toContain('process module ark')
  })

  it('keeps the plain refusal when the module layer is older and has no ensure method', async () => {
    const fixture = service()
    const { ensureWorkspaceLoaded: _drop, ...legacy } = fixture.api
    const verdict = await gateWithAutoMount(legacy as ModuleLayerService, 'ws')
    expect(verdict.refused).toBe(true)
    expect(fixture.ensures()).toBe(0)
  })
})