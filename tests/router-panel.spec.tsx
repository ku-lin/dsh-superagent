// @vitest-environment jsdom
/**
 * The Router page is the only place a Router can be replaced or deleted.
 *
 * The conversations themselves are listed natively by the sidebar, in the group their own Workspace draws, so this page
 * carries every control write over them: archive-and-refresh a bound project Router, and delete a conversation that is
 * no longer the live generation. Losing either action would leave a Router that can never be replaced and a dead
 * generation that can never be removed, with no other surface in the product that offers them.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RouterWorkspacePanel } from '../src/client/router-panel.tsx'
import { en, zh } from '../src/client/locales.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import type { T } from '../src/client/text.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t: T = key => zh[key] ?? key
const roots: Root[] = []

/** One host answer per endpoint, with a revisioned Executor block for notification controls. */
function serve(answers: { sessions?: unknown[]; managed?: unknown[]; executor?: Partial<Settings['executor']>; revision?: number }) {
  const state = { executor: { ...SettingsSchema.parse({}).executor, ...answers.executor }, revision: answers.revision ?? 0,
    readFailure: false, saveFailure: false }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    if (path === 'router-sessions') return Response.json({ masterId: 'session-live', items: answers.sessions ?? [] })
    if (path === 'state') return Response.json({ router: { paused: false }, masterId: 'session-live' })
    if (path === 'settings') return state.readFailure ? Response.json({ error: 'settings unavailable' }, { status: 503 })
      : Response.json({ blocks: { executor: { revision: state.revision, value: state.executor } } })
    if (path === 'settings/executor' && init?.method === 'PUT') {
      if (state.saveFailure) return Response.json({ error: 'disk full' }, { status: 500 })
      const body = JSON.parse(String(init.body)) as { revision: number; value: Settings['executor'] }
      if (body.revision !== state.revision) return Response.json({ error: 'Settings changed' }, { status: 409 })
      state.executor = body.value
      return Response.json({ revision: ++state.revision, restarting: false })
    }
    if (path === 'managed-routers') {
      // The endpoint wraps each row in `identity`, and the client unwraps it; a bare row here would exercise a shape
      // the host never sends.
      const rows = (answers.managed ?? []).map(identity => ({ identity }))
      return Response.json({ items: rows, total: rows.length })
    }
    return Response.json({ error: 'unavailable' }, { status: 503 })
  })
  vi.stubGlobal('fetch', fetch)
  return { state, fetch }
}

/** Render the page and let its first poll settle. */
async function render(translate: T = t): Promise<HTMLElement> {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container); roots.push(root)
  await act(async () => { root.render(<RouterWorkspacePanel t={translate} close={() => {}} openSession={() => {}} openPanel={() => {}} />) })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return container
}

const button = (container: HTMLElement, label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll('button')].find(item => (item.textContent ?? '').trim() === label) as HTMLButtonElement | undefined

afterEach(() => {
  act(() => { roots.splice(0).forEach(root => root.unmount()) })
  vi.unstubAllGlobals(); document.body.innerHTML = ''
})

describe('worker completion reply settings', () => {
  const toggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[role="switch"]')!
  const writes = (fetch: ReturnType<typeof serve>['fetch']) => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')

  it('loads enabled and saves off/on with the current revision and the other Executor fields intact', async () => {
    const h = serve({ executor: { maxWorkers: 7, prepare: 'prepare-project', blockedCommands: ['curl'] }, revision: 4 })
    const before = { ...h.state.executor }
    const container = await render()
    expect(toggle(container).getAttribute('aria-label')).toBe(zh.notifyRouterOnWorkerDone)
    expect(toggle(container).getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle(container).click() })
    expect(h.state.executor).toEqual({ ...before, notifyRouterOnWorkerDone: false })
    expect(toggle(container).getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.saved)
    await act(async () => { toggle(container).click() })
    expect(h.state.executor).toEqual(before)
    expect(toggle(container).getAttribute('aria-checked')).toBe('true')
    expect(writes(h.fetch).map(([, init]) => JSON.parse(String(init?.body)).revision)).toEqual([4, 5])
    expect(writes(h.fetch)[0]).toEqual(['/orchestrator/api/settings/executor', expect.objectContaining({
      method: 'PUT', credentials: 'omit', headers: { 'x-orchestrator-request': '1', 'content-type': 'application/json' },
    })])
  })

  it('shows the stored disabled value and English labels', async () => {
    serve({ executor: { notifyRouterOnWorkerDone: false } })
    const english: T = key => en[key] ?? key
    const container = await render(english)
    expect(toggle(container).getAttribute('aria-label')).toBe(en.notifyRouterOnWorkerDone)
    expect(toggle(container).getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain(en.workerDoneHint)
  })

  it('reloads a stale block without overwriting a concurrent Executor edit, then saves against the new revision', async () => {
    const h = serve({ revision: 2 })
    const container = await render()
    h.state.executor.maxWorkers = 8
    h.state.revision = 3
    await act(async () => { toggle(container).click() })
    expect(h.state.executor.notifyRouterOnWorkerDone).toBe(true)
    expect(toggle(container).getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(zh.workerDoneConflict)
    expect(writes(h.fetch)).toHaveLength(1)
    await act(async () => { toggle(container).click() })
    expect(h.state.executor).toMatchObject({ maxWorkers: 8, notifyRouterOnWorkerDone: false })
    expect(writes(h.fetch).map(([, init]) => JSON.parse(String(init?.body)).revision)).toEqual([2, 3])
  })

  it('leaves the saved value visible when saving fails and shows the failure', async () => {
    const h = serve({})
    const container = await render()
    h.state.saveFailure = true
    await act(async () => { toggle(container).click() })
    expect(toggle(container).getAttribute('aria-checked')).toBe('true')
    expect(h.state.revision).toBe(0)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(`${zh.workerDoneSaveFailed}: disk full`)
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it('disables an unread setting, reports its read failure and allows a fresh read', async () => {
    const h = serve({})
    h.state.readFailure = true
    const container = await render()
    expect(toggle(container).matches(':disabled')).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(zh.workerDoneUnavailable)
    expect(writes(h.fetch)).toEqual([])
    h.state.readFailure = false
    await act(async () => { button(container, zh.retry)!.click() })
    expect(toggle(container).matches(':disabled')).toBe(false)
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('the Router page controls', () => {
  /**
   * Archive-and-refresh is the only way a bound project Router is ever replaced. A managed Router page that does not
   * offer it leaves every project on its first generation forever.
   */
  it('offers archive-and-refresh for the live generation of a bound project Router', async () => {
    serve({ sessions: [{ sessionId: 'session-live', title: 'Router', updatedAt: 1_000, running: false, agentAvailable: true, atHome: true }],
      managed: [{ routerId: 'router-primary', projectId: 'project-1', sessionId: 'session-live', generation: 6 }] })
    const container = await render()
    expect(button(container, zh.routerRefresh)).toBeDefined()
  })

  /**
   * The live generation cannot delete itself: the host refuses, and offering the button would invite a person to try.
   * Any other Router conversation is deletable, which is how a replaced generation is cleaned up.
   */
  it('offers delete for a replaced Router, and not for the live generation', async () => {
    serve({ sessions: [
      { sessionId: 'session-live', title: 'Router', updatedAt: 2_000, running: false, agentAvailable: true, atHome: false },
      { sessionId: 'session-old', title: 'Router (old)', updatedAt: 1_000, running: false, agentAvailable: false, atHome: false },
    ] })
    const container = await render()
    // One delete button, on the non-live row: the live generation offers none.
    expect([...container.querySelectorAll('button.dsr-page-delete')]).toHaveLength(1)
    expect(button(container, zh.routerDelete)).toBeDefined()
  })

  /** A conversation on the page still opens: the page is a second door to the same Sessions. */
  it('opens a listed conversation', async () => {
    const openSession = vi.fn()
    serve({ sessions: [{ sessionId: 'session-abc', title: 'Router', updatedAt: 1_000, running: false, agentAvailable: true, atHome: true }] })
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container); roots.push(root)
    await act(async () => { root.render(<RouterWorkspacePanel t={t} close={() => {}} openSession={openSession} openPanel={() => {}} />) })
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dsr-row-open')!.click() })
    expect(openSession).toHaveBeenCalledWith('session-abc')
  })

  /**
   * The page used to carry the switch that hid a duplicate native row, because the Router was listed both in the
   * virtual group and in the project Workspace. The Router has its own Workspace now, so there is no duplicate to hide
   * and no switch to offer: a leftover checkbox would be a control with nothing behind it.
   */
  it('no longer offers a visibility switch for a duplicate row', async () => {
    serve({})
    const container = await render()
    expect(container.querySelector('input[type="checkbox"]')).toBeNull()
  })
})
