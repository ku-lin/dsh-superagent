// @vitest-environment jsdom
// The Router's task list: what it shows, what it hides, and how it degrades.
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { en as boardEn, zh as boardZh } from '../src/client/board/keys.ts'
import { mount, remount, settle, all, click, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const rail = () => document.querySelector('.dt-tasks')
const rows = () => all('.superworker-row')
const sections = () => all('.superworker-rowhead-key').map(node => node.textContent?.trim())
const ids = () => rows().map(row => row.querySelector('.superworker-rowtitle')?.textContent)
const setValue = async (select: HTMLSelectElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await settle()
}

it('shows every project\'s unfinished work on the board, and hides finished rows until asked', async () => {
  await mount()
  expect(rail()).not.toBeNull()
  expect(document.querySelector('.superworker-page')).not.toBeNull()
  // The board groups by reading, not by project: in-progress work first, then what is not started.
  expect(sections()).toEqual([boardZh['state.running'], boardZh['state.todo']])
  expect(rows()).toHaveLength(2)
  expect(all('.superworker-state.is-run').length).toBeGreaterThanOrEqual(1)
  // The band counts the states a person acts on: running has a row here, and the count says so.
  expect(all('.superworker-pill').some(pill => pill.textContent?.includes(boardZh['state.running']))).toBe(true)
  const toggle = document.querySelector('.dt-tasks-switch input') as HTMLInputElement
  await click(toggle.closest('label') as HTMLElement)
  expect(rows()).toHaveLength(3)
  expect(sections()).toContain(boardZh['state.done'])
})

it('filters to one project and copies an identifier when a row is clicked', async () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  await mount()
  const select = document.querySelector('.dt-tasks-project') as HTMLSelectElement
  await setValue(select, 'OTHER')
  expect(rail()?.textContent).toContain(zh.tasksEmpty)
  expect(rows()).toEqual([])
  await setValue(select, '')
  expect(rows()).toHaveLength(2)
  await click(rows()[0]!)
  expect(writeText).toHaveBeenCalledWith('FIXTURE-1')
  expect(text()).toContain(zh.tasksCopied.replace('{identifier}', 'FIXTURE-1'))
})

it('collapses to a tab that keeps the count, and stays collapsed across a remount', async () => {
  await mount()
  const open = rows().length
  await click(all('button').find(button => button.getAttribute('aria-label') === zh.tasksCollapse)!)
  expect(rail()?.className).toContain('dt-tasks-collapsed')
  expect(all('.dt-tasks-toggle')).toHaveLength(1)
  expect(document.querySelector('.dt-tasks-toggle .dt-count')?.textContent).toBe(String(open))
  await remount()
  expect(rail()?.className).toContain('dt-tasks-collapsed')
  await click(document.querySelector('.dt-tasks-toggle') as HTMLElement)
  expect(rail()?.className).not.toContain('dt-tasks-collapsed')
})

it('says the board is unavailable instead of failing, and keeps the rest of the panel usable', async () => {
  server.tasks = { available: false, detail: 'no Taskboard database at /nowhere/taskboard.sqlite', at: '2026-09-23T00:00:00Z',
    projects: [] }
  await mount()
  expect(text()).toContain(zh.tasksUnavailable.replace('{detail}', 'no Taskboard database at /nowhere/taskboard.sqlite'))
  expect(rows()).toEqual([])
  // The Router's own views still render: the rail is a fixture of the panel, not a gate in front of it.
  expect(all('[role="tab"]').length).toBeGreaterThan(0)
})

it('says the list could not be read when the route itself fails, without an error toast', async () => {
  server.down = true
  await mount()
  expect(rail()?.textContent).toContain(zh.tasksLoadFailed)
  // The page's own failure is still reported by the header, separately from the rail's sentence.
  expect(text()).toContain(zh.hostNotRunning)
})

it('words the board sections in the interface language', async () => {
  await mount(en)
  expect(sections()).toEqual([boardEn['state.running'], boardEn['state.todo']])
  expect(all('.superworker-pill').some(pill => pill.textContent?.includes(boardEn['state.running']))).toBe(true)
})

it('offers a solid "show finished" button when finished rows are the only thing hidden', async () => {
  server.tasks = { available: true, detail: '', at: '2026-09-23T00:00:00Z', projects: [
    { id: 'p-done', key: 'DONEONLY', name: '只有已完成', tasks: [
      { identifier: 'FIXTURE-4', title: '早就做完的那件', status: 'done', priority: 'low', updatedAt: '2026-09-20T00:00:00Z' },
    ] },
  ] }
  await mount()
  expect(rows()).toHaveLength(0)
  const button = document.querySelector('.dt-empty-primary') as HTMLButtonElement | null
  expect(button).not.toBeNull()
  expect(button!.textContent).toBe(boardZh['tasks.emptyShowDone'])
  expect(rail()?.textContent).toContain(boardZh['tasks.emptyDoneHint'])
  // The one primary action on this screen, and pressing it shows the hidden row at once.
  await click(button!)
  await settle()
  expect(rows()).toHaveLength(1)
  expect(document.querySelector('.dt-empty-primary')).toBeNull()
})

it('points at the project filter, with no button, when "finished" cannot explain the emptiness', async () => {
  await mount()
  const select = document.querySelector('.dt-tasks-project') as HTMLSelectElement
  await setValue(select, 'OTHER')
  expect(rows()).toHaveLength(0)
  expect(document.querySelector('.dt-empty-primary')).toBeNull()
  expect(rail()?.textContent).toContain(boardZh['tasks.emptyFiltered'])
  expect(rail()?.textContent).not.toContain(boardZh['tasks.emptyDoneHint'])
})