// @vitest-environment jsdom
import { act, StrictMode, type ComponentType, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { RouterRefreshAction } from '../src/client/router-refresh.tsx'
import { loadManagedRouters, refreshRouter, type ManagedRouterRow } from '../src/client/router-control.ts'
import type { T } from '../src/client/text.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t: T = key => zh[key] ?? key
const old = { routerId: 'router-main', projectId: 'project-main', sessionId: 'session-old', generation: 6 }
const next = { ...old, sessionId: 'session-next', generation: 7 }
const outcome = { identity: next, archived: 1, sourceId: 'flushed-prefix' }
const roots: Root[] = []
const stops: (() => void)[] = []
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const rows = (...items: ManagedRouterRow[]) => Response.json({ items: items.map(identity => ({ identity })), total: items.length })
function serve(read: () => Response | Promise<Response>, write: () => Response | Promise<Response> = () => Response.json(outcome)) {
  const get = vi.fn(read)
  const post = vi.fn(write)
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://fixture.test').pathname.replace('/orchestrator/api/', '')
    if (path === 'managed-routers' && init?.method === 'GET') return Promise.resolve(get())
    if (path === 'managed-routers/router-main/refresh' && init?.method === 'POST') return Promise.resolve(post())
    return Promise.resolve(Response.json({ error: `Unexpected route ${path}` }, { status: 503 }))
  })
  vi.stubGlobal('fetch', fetch)
  return { get, post, fetch }
}
async function settle() {
  await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })
}
async function mount(element: ReactNode) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container); roots.push(root)
  const render = async (value: ReactNode) => {
    await act(async () => { root.render(value) })
    await settle()
  }
  await render(element)
  return { container, render }
}
const button = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button.dsr-header-refresh-btn')
async function click(container: HTMLElement) {
  const target = button(container)
  expect(target).not.toBeNull()
  await act(async () => { target!.click() })
  await settle()
}
function registeredHeader(listed: string[] = []) {
  const entries: { options: { name: string }; component: ComponentType<{ t: T; sessionId?: string }> }[] = []
  const ctx = {
    slots: { inject: (_name: string, register: () => void) => register(), register: (options: { name: string }, component: ComponentType<{ t: T; sessionId?: string }>) => {
      entries.push({ options, component }); return () => {}
    } },
    locale: { register: () => () => {}, bind: () => t },
    effect: (effect: () => unknown) => { const stop = effect(); if (typeof stop === 'function') stops.push(stop as () => void) },
    layout: { selectPanel: vi.fn() },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: Object.fromEntries(listed.map(id => [id, {}])) }) }, refresh: vi.fn(async () => {}) },
    uiWorkspace: { openSession: vi.fn() },
    get: () => undefined,
  }
  apply(ctx as never)
  const header = entries.find(entry => entry.options.name === 'conversation.session.header.actions')
  expect(header).toBeDefined()
  expect(entries.some(entry => entry.options.name === 'sidebar.footer.action')).toBe(true)
  return { ctx, entries, Header: header!.component }
}
afterEach(() => {
  act(() => { roots.splice(0).forEach(root => root.unmount()) })
  stops.splice(0).forEach(stop => stop())
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers()
  document.body.replaceChildren(); window.localStorage.clear()
})

describe('Router header refresh', () => {
  it('opens the returned successor through workspace navigation, including when absent from the catalog', async () => {
    const api = serve(() => rows(old))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { Header, ctx, entries } = registeredHeader()
    // The refresh contribution is a normal header action; its visibility comes from the managed-router binding.
    expect(entries.some(entry => entry.options.name === 'conversation.session.header.actions')).toBe(true)
    const view = await mount(<Header t={t} sessionId={old.sessionId} />)
    await click(view.container)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(zh.routerRefreshConfirm)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.fetch).toHaveBeenCalledWith('/orchestrator/api/managed-routers/router-main/refresh', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ sessionId: old.sessionId, generation: 6 }), credentials: 'omit',
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
    }))
    expect(ctx.sessions.refresh).toHaveBeenCalledTimes(1)
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith(next.sessionId)
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe(zh.routerRefreshDone)
    expect(button(view.container)?.disabled).toBe(true)
    await view.render(<Header t={t} sessionId={next.sessionId} />)
    expect(button(view.container)).toBeNull()
    api.get.mockImplementation(() => rows(next))
    await view.render(<Header t={t} />)
    expect(view.container.textContent).toBe('')
    await view.render(<Header t={t} sessionId={next.sessionId} />)
    expect(button(view.container)?.disabled).toBe(false)
    expect(view.container.querySelector('[role="status"]')).toBeNull()
  })

  it('clears the old binding immediately during a Session change and waits for the new read', async () => {
    const pending = deferred<Response>()
    const api = serve(() => rows(old))
    const openSession = vi.fn()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    const staleButton = button(view.container)!
    api.get.mockImplementationOnce(() => pending.promise)
    await view.render(<RouterRefreshAction t={t} sessionId={next.sessionId} openSession={openSession} />)
    expect(button(view.container)).toBeNull()
    staleButton.click()
    expect(confirm).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(rows(next)) })
    await settle()
    expect(button(view.container)?.disabled).toBe(false)
    await click(view.container)
    expect(api.fetch).toHaveBeenCalledWith('/orchestrator/api/managed-routers/router-main/refresh', expect.objectContaining({
      body: JSON.stringify({ sessionId: next.sessionId, generation: 7 }),
    }))
    // Our deliberately stale answer cannot navigate back to the same Session.
    expect(openSession).not.toHaveBeenCalled()
  })

  it('ignores an old lookup that settles after another Session is selected', async () => {
    const pending = deferred<Response>()
    const api = serve(() => pending.promise)
    const openSession = vi.fn()
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    api.get.mockImplementationOnce(() => rows())
    await view.render(<RouterRefreshAction t={t} sessionId="worker-session" openSession={openSession} />)
    await act(async () => { pending.resolve(rows(old)) })
    await settle()
    expect(button(view.container)).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('does not navigate away from another header when an old refresh finishes late', async () => {
    const pending = deferred<Response>()
    const api = serve(() => rows(old), () => pending.promise)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const openSession = vi.fn()
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    await click(view.container)
    expect(button(view.container)?.disabled).toBe(true)
    await view.render(<RouterRefreshAction t={t} sessionId="worker-session" openSession={openSession} />)
    await act(async () => { pending.resolve(Response.json(outcome)) })
    await settle()
    expect(openSession).not.toHaveBeenCalled()
    expect(view.container.textContent).toBe('')
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('excludes repeated and reentrant clicks and cannot refresh a committed generation again', async () => {
    const pending = deferred<Response>()
    const api = serve(() => rows(old), () => pending.promise)
    const openSession = vi.fn()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    confirm.mockImplementation(() => { button(view.container)!.click(); return true })
    await act(async () => { button(view.container)!.click(); button(view.container)!.click() })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(button(view.container)?.disabled).toBe(true)
    await act(async () => { pending.resolve(Response.json(outcome)) })
    await settle()
    await click(view.container)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledTimes(1)
  })

  it('honors a cancelled confirmation without sending a write or disarming the control', async () => {
    const api = serve(() => rows(old))
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const openSession = vi.fn()
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    await click(view.container)
    expect(api.post).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
    expect(button(view.container)?.disabled).toBe(false)
    expect(view.container.querySelector('[role="status"]')).toBeNull()
  })

  it('reports a failed archive call and rereads before allowing a retry', async () => {
    const reread = deferred<Response>()
    const api = serve(() => rows(old), () => Response.json({ error: 'Complete export unavailable', code: 'incompleteExport' }, { status: 409 }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const openSession = vi.fn()
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    api.get.mockImplementationOnce(() => reread.promise)
    await click(view.container)
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe('Complete export unavailable')
    expect(view.container.textContent).not.toContain(zh.routerRefreshDone)
    expect(button(view.container)?.disabled).toBe(true)
    expect(openSession).not.toHaveBeenCalled()
    await click(view.container)
    expect(api.post).toHaveBeenCalledTimes(1)
    await act(async () => { reread.resolve(rows(old)) })
    await settle()
    expect(button(view.container)?.disabled).toBe(false)
    api.post.mockImplementationOnce(() => Response.json(outcome))
    await click(view.container)
    expect(openSession).toHaveBeenCalledExactlyOnceWith(next.sessionId, expect.any(AbortSignal))
  })

  it('keeps a stale-generation refusal visible and does not reuse the retired binding', async () => {
    const api = serve(() => rows(old), () => Response.json({ error: 'Router generation changed or refresh is already preparing' }, { status: 409 }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const openSession = vi.fn()
    const view = await mount(<RouterRefreshAction t={t} sessionId={old.sessionId} openSession={openSession} />)
    api.get.mockImplementation(() => rows(next))
    await click(view.container)
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Router generation changed')
    expect(button(view.container)?.disabled).toBe(true)
    await click(view.container)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(openSession).not.toHaveBeenCalled()
    await view.render(<RouterRefreshAction t={t} sessionId={next.sessionId} openSession={openSession} />)
    expect(button(view.container)?.disabled).toBe(false)
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
  })

  it('retries only navigation after commit when the catalog refresh fails', async () => {
    const api = serve(() => rows(old))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { Header, ctx } = registeredHeader()
    ctx.sessions.refresh.mockRejectedValueOnce(new Error('Session catalog unavailable'))
    const view = await mount(<Header t={t} sessionId={old.sessionId} />)
    await click(view.container)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled()
    expect(view.container.querySelector('[role="status"]')).toBeNull()
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Session catalog unavailable')
    expect(button(view.container)?.getAttribute('aria-label')).toBe(zh.openSession)
    await click(view.container)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith(next.sessionId)
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe(zh.routerRefreshDone)
  })

  it('cancels a pending catalog navigation when its header is replaced', async () => {
    serve(() => rows(old))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const pending = deferred<void>()
    const { Header, ctx } = registeredHeader()
    ctx.sessions.refresh.mockImplementationOnce(() => pending.promise)
    const view = await mount(<Header t={t} sessionId={old.sessionId} />)
    await click(view.container)
    expect(ctx.sessions.refresh).toHaveBeenCalledTimes(1)
    await view.render(<Header t={t} sessionId="worker-session" />)
    await act(async () => { pending.resolve() })
    await settle()
    expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled()
    expect(view.container.textContent).toBe('')
  })

  it('retains this Session binding after a failed periodic read and cleans up under StrictMode', async () => {
    vi.useFakeTimers()
    const api = serve(() => rows(old))
    const view = await mount(<StrictMode><RouterRefreshAction t={t} sessionId={old.sessionId} openSession={() => {}} /></StrictMode>)
    expect(button(view.container)?.disabled).toBe(false)
    api.get.mockImplementation(() => Promise.reject(new Error('offline')))
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(button(view.container)?.disabled).toBe(false)
    api.get.mockImplementation(() => rows())
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(button(view.container)).toBeNull()
    await view.render(null)
    const reads = api.get.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(api.get).toHaveBeenCalledTimes(reads)
  })

  it('uses a durable refresh deadline without extending ordinary management reads', async () => {
    serve(() => rows(old))
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    await loadManagedRouters()
    await refreshRouter(old.routerId, old.sessionId, old.generation)
    expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([15_000, 300_000])
  })
})
