/**
 * Where the Router's own Workspace lives, asserted from the configuration alone.
 *
 * Kept out of `deployment.spec.ts` on purpose: that file's fixture creates a symlink, which this platform refuses with
 * `EPERM`, so nothing in it can run here and a case added there would be unverifiable on the machine the change was made
 * for. This file needs no fixture beyond the schema, so the claim — an unset field is a resolved default, a named one is
 * honoured, a relative one is refused — is actually executed.
 */
import { describe, expect, it } from 'vitest'
import { Config, machineOf } from '../src/deployment.ts'

/** Written out rather than joined: `path.join` on Windows rewrites `/srv/x` into `\srv\x`, which is not the value tested. */
const stateDir = '/srv/dsh-superagent'
const defaultRouterDir = '/srv/dsh-superagent/router-workspace'

describe('the Router directory', () => {
  it('defaults to a directory beside the state directory rather than to nothing', () => {
    const machine = machineOf(Config({ stateDir }))
    // Resolved here, so every reader names one absolute path and no caller re-decides the fallback. The separator is the
    // platform's (`path.join` decides it), so the claim is the placement, not the spelling.
    expect(machine.routerDir.replaceAll('\\', '/')).toBe(defaultRouterDir)
    expect(machineOf(Config({ stateDir, routerDir: '' })).routerDir.replaceAll('\\', '/')).toBe(defaultRouterDir)
  })

  it('puts the Router where the deployment names it, so its material can live with the project it is about', () => {
    expect(machineOf(Config({ stateDir, routerDir: '/srv/router-room' })).routerDir).toBe('/srv/router-room')
    // An absolute path in any of the forms the state directory accepts.
    for (const routerDir of ['/srv/router', 'C:\\dsh\\router', 'C:/dsh/router', '\\\\server\\share\\router']) {
      expect(machineOf(Config({ stateDir, routerDir })).routerDir).toBe(routerDir)
    }
  })

  it('refuses a relative Router directory, because a Workspace path has to be answerable', () => {
    expect(() => Config({ stateDir, routerDir: 'somewhere/relative' })).toThrow()
    expect(() => Config({ stateDir, routerDir: '~/router' })).toThrow()
  })

  it('never lets the Router directory fall back to the state directory itself', () => {
    // The two are separate on purpose: a Router accounted to the state directory would be filed among the plugin's own
    // bookkeeping, and the whole point of the field is a directory a person can open.
    const machine = machineOf(Config({ stateDir }))
    expect(machine.routerDir).not.toBe(machine.stateDir)
    expect(machineOf(Config({ stateDir, routerDir: stateDir })).routerDir).toBe(stateDir)
  })
})
