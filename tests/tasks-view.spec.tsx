// @vitest-environment jsdom
/**
 * The task view: its own page, the columns a decision needs, and a drawer that says what is not recorded instead of
 * leaving it blank. The keyboard contract is held here too: a row is a button (Enter opens), Escape closes the drawer and
 * focus goes back to the row that opened it.
 */
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkspaceAction } from '../src/client/workspace-action.tsx'
import { expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { en as boardEn, zh as boardZh } from '../src/client/board/keys.ts'
import { all, click, mount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const openTasks = async (language?: typeof en): Promise<void> => {
  await mount(language)
  const tab = all('[role="tab"]').find(item => (item.textContent ?? '').trim() === (language ?? zh)['tab.tasks'])
  expect(tab).toBeDefined()
  await click(tab as HTMLElement)
  await settle()
}

it('lists the work with the columns a decision needs', async () => {
  await openTasks()
  const headers = all('.tv-thead [role="columnheader"]').map(header => header.textContent?.trim())
  expect(headers).toEqual([zh.tasksColStatus, zh.tasksColTitle, zh.tasksColProject, zh.tasksColSession,
    zh.tasksColWorker, zh.tasksColCreated, zh.tasksColUpdated])
  // Done work is hidden until asked, exactly as the aside's switch does.
  expect(all('.tv-row')).toHaveLength(2)
  expect(text()).toContain('正在做的那件')
  expect(text()).not.toContain('已做完的那件')
  const toggle = document.querySelector('.tv-switch input') as HTMLInputElement
  await click(toggle.closest('label') as HTMLElement)
  await settle()
  expect(all('.tv-row')).toHaveLength(3)
})

it('opens a drawer that says "not recorded" rather than pretending, and closes on Escape', async () => {
  await openTasks()
  const rows = all('.tv-row')
  rows[0]!.focus()
  await click(rows[0]!)
  await settle()
  const drawer = document.querySelector('.tv-drawer')
  expect(drawer).not.toBeNull()
  // A worker row has no stored assignment and no report: both say so, in words.
  const blocks = all('.tv-block .tv-pre').map(block => block.textContent?.trim())
  expect(blocks).toContain(zh.tasksNotRecorded)
  // No stop button for a row without a ticket — a disabled control that does nothing would be a lie.
  expect(all('.tv-actions button').some(button => (button.textContent ?? '').includes(zh.tasksStop))).toBe(false)
  // Dependencies are not wired yet and say so, with the reason on the header.
  expect(drawer?.textContent).toContain(zh.tasksBlockerUnknown)
  expect(document.querySelector('.tv-block-title[title]')?.getAttribute('title')).toBe(zh.tasksBlockerHint)
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  await settle()
  expect(document.querySelector('.tv-drawer')).toBeNull()
  expect(document.activeElement).toBe(rows[0])
})

it('says 状态未知 for a row the host could not verify', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'UNK', name: '未知项目', tasks: [
      { identifier: 'U-1', title: '读不到会话的一行', status: 'todo', priority: 'none', updatedAt: '2026-09-21T00:00:00Z', stateUnknown: true },
    ] },
  ] }
  await openTasks()
  expect(document.querySelector('.tv-status.is-unknown')?.textContent).toBe(boardZh['state.unknown'])
})

it('offers stop only where a ticket or a conversation exists, and asks the task route', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'RUN', name: '在跑的项目', tasks: [
      { identifier: 'R-1', title: '有会话的一行', status: 'in_progress', priority: 'high', updatedAt: '2026-09-21T00:00:00Z', sessionId: 's-live' },
    ] },
  ] }
  await openTasks()
  await click(all('.tv-row')[0]!)
  await settle()
  const stop = all('.tv-actions button').find(button => (button.textContent ?? '').includes(zh.tasksStop))
  expect(stop).toBeDefined()
  const before = server.requests.length
  await click(stop!)
  await settle()
  const sent = server.requests.slice(before).map(request => `${request.method} ${request.path}`)
  expect(sent).toContain('POST tasks/R-1/stop')
})

it('peeks without a write, sends explicit delivery modes and requires confirmation for deletion', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'RUN', name: '运行中', tasks: [
      { identifier: 'R-2', title: '对话测试', status: 'in_progress', priority: 'high', updatedAt: '2026-09-21T00:00:00Z', sessionId: 'worker-demo' },
    ] },
  ] }
  await openTasks()
  await click(all('.tv-row')[0]!)
  await settle()
  const before = server.requests.length
  await click(zh.tasksPeek)
  await settle()
  expect(server.requests.slice(before).map(r => `${r.method} ${r.path}`)).toEqual(['GET workers/worker-demo/progress'])
  expect(text()).toContain('第 7 步')
  for (const [button, mode] of [[zh.tasksSend, 'queue'], [zh.tasksSteer, 'steer'], [zh.tasksRedirect, 'interrupt']] as const) {
    await type(document.querySelector('.tv-message textarea')!, '新指令')
    await click(button)
    await settle()
    expect(server.requests.filter(r => r.path === 'tasks/R-2/message').at(-1)?.body).toEqual({ text: '新指令', mode, sessionId: 'worker-demo' })
  }
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  try {
    await click(zh.tasksDelete)
    expect(server.deleted).toEqual([])
    await click(zh.tasksDelete)
    await settle()
    expect(server.deleted).toEqual(['worker-demo'])
    expect(document.querySelector('.tv-drawer')).toBeNull()
  } finally { confirm.mockRestore() }
})

it('fails open when the module layer does not answer: a banner, and every row stays', async () => {
  await openTasks()
  expect(document.querySelector('.tv-note')?.textContent).toContain(zh.tasksModuleUnknown)
  expect(all('.tv-row')).toHaveLength(2)
})

it('hides the rows of a module that is known not to be loaded, and counts them', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'M', name: '模块项目', tasks: [
      { identifier: 'H-1', title: '被隐藏的一行', status: 'todo', priority: 'none', updatedAt: '2026-09-21T00:00:00Z', sessionId: 's-1' },
    ] },
  ] }
  server.workerSessions = [{ sessionId: 's-1', cwd: '/fixture/module-workspace', updatedAt: 1796300000000, running: false,
    blank: false, projections: { values: { title: 'conversation' } }, borrowable: true }] as never
  const original = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/module-layer/state')) return new Response(JSON.stringify({
      modules: [{ id: 'm-1', name: '模块一', isolation: 'scope', state: 'not-loaded' }],
      workspaces: [{ id: 'w-1', path: '/fixture/module-workspace', modules: ['m-1'] }] }), { status: 200 })
    if (url.startsWith('/module-layer/workspaces')) return new Response(JSON.stringify({ forCurrent: [
      { workspaceId: 'w-1', modules: ['m-1'] }] }), { status: 200 })
    return (original as typeof fetch)(url, init)
  }))
  await openTasks()
  expect(all('.tv-row')).toHaveLength(0)
  expect(document.querySelector('.tv-note-toggle')?.textContent).toContain('1')
  await click(document.querySelector('.tv-note-toggle') as HTMLElement)
  await settle()
  expect(document.querySelector('.tv-hidden-list')?.textContent).toContain('H-1')
  expect(document.querySelector('.tv-hidden-list')?.textContent).toContain('not-loaded')
})

it('puts a row-level way into the worker conversation only on rows that have one', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'J', name: '带会话的项目', tasks: [
      { identifier: 'J-1', title: '能跳的一行', status: 'in_progress', priority: 'high', updatedAt: '2026-09-21T00:00:00Z', sessionId: 's-jump' },
      { identifier: 'J-2', title: '没有会话的一行', status: 'todo', priority: 'none', updatedAt: '2026-09-20T00:00:00Z' },
    ] },
  ] }
  await openTasks()
  const jumps = all('.tv-jump')
  expect(jumps).toHaveLength(1)
  await click(jumps[0]!)
  await settle()
  expect(server.opened).toContain('s-jump')
})

it('words the page in English when the panel is English', async () => {
  await openTasks(en)
  expect(all('.tv-thead [role="columnheader"]')[0]?.textContent?.trim()).toBe(en.tasksColStatus)
  expect(boardEn['tasks.emptyShowDone']).toBe('Show finished')
})
it('puts one labelled entry on a sidebar Session row', () => {
  const t = ((key: string) => (zh as unknown as Record<string, string>)[key]) as never
  const html = renderToStaticMarkup(<WorkspaceAction t={t} openPanel={() => {}} />)
  expect(html).toContain('sa-workspace-action')
  expect(html).toContain(zh['tasksViewOpen'])
  expect(html).toContain('aria-label')
})
it('gives a row with no conversation no jump entry and counts it as not running', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'ARK', name: 'ARK', tasks: [
      { identifier: 'R20', title: '完整一局（T1 达成）', status: 'in_progress', priority: 'none', updatedAt: '2026-11-20T00:00:00Z' },
    ] },
  ] }
  await openTasks()
  expect(all('.tv-jump')).toHaveLength(0)
  expect(document.body.textContent).toContain('进行中 0')
  // A row with no conversation cannot be running: its stored in_progress is shown as unknown, never as 进行中.
  expect(document.querySelector('.tv-row .tv-status')?.textContent).toBe(boardZh['state.unknown'])
})

it('lists conversations opened by hand without routing them through the Router', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p', key: 'CTF', name: '示例', tasks: [
      { identifier: 'R-1', title: 'Router 的一行', status: 'todo', priority: 'none', updatedAt: '2026-09-21T00:00:00Z', sessionId: 's-router' },
    ] },
  ] }
  server.workerSessions = [
    { sessionId: 's-router', cwd: '/fixture/manual-workspace', updatedAt: 1796300000000, running: false, blank: false,
      projections: { values: { title: 'Router 派发的 worker' } }, borrowable: true },
    { sessionId: 's-manual', cwd: '/fixture/manual-workspace', updatedAt: 1796300000000, running: true, blank: false,
      projections: { values: { title: '手动开的示例会话' } }, borrowable: true },
    { sessionId: 's-routerlevel', cwd: '/fixture/manual-workspace', updatedAt: 1796300000000, running: false, blank: false,
      projections: { values: { title: 'Router 级会话' } }, borrowable: true },
  ] as never
  server.routerSessions = { masterId: 's-master', items: [{ sessionId: 's-routerlevel' }] } as never
  await openTasks()
  expect(document.querySelector('.tv-manual-title')?.textContent).toBe(zh['tasksManualTitle'])
  expect(document.body.textContent).toContain('手动开的示例会话')
  // A router-level conversation is not a hand-opened one, even when no task row references it.
  expect(all('.tv-manual-row')).toHaveLength(1)
  expect(document.querySelector('.tv-manual-badge')?.textContent).toBe(zh['tasksManualBadge'])

  await click(all('.tv-manual-row')[0]!)
  await settle()
  expect(server.opened).toContain('s-manual')
  // Zero Router communication: no message was sent for that row, and no task was created from it.
  const writes = server.requests.filter(request => request.method === 'POST' && request.path.startsWith('tasks'))
  expect(writes).toEqual([])
})
