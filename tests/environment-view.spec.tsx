// @vitest-environment jsdom
/** The environment page: six statuses rendered distinctly, a refresh that asks again, and nothing else to click. */
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { all, click, mount, settle, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const items = [
  { id: 'dsh', status: 'ready', reason: { code: 'dsh.listening', params: { port: 3080 } }, detail: { version: '1.2.7', port: 3080 } },
  { id: 'runtime', status: 'partial', reason: { code: 'runtime.missing-packages', params: { packages: 'paramiko' } }, fix: { code: 'runtime.pip-install' } },
  { id: 'kali', status: 'unconfigured', reason: { code: 'kali.no-config' }, fix: { code: 'kali.configure' } },
  { id: 'lovelymem', status: 'undeployed', reason: { code: 'mcp.not-listening', params: { port: 17621 } }, fix: { code: 'mcp.start' } },
  { id: 'jadx', status: 'failed', reason: { code: 'probe.timeout' }, fix: { code: 'mcp.check' } },
  { id: 'module-layer', status: 'unknown', reason: { code: 'module-layer.service-absent' }, fix: { code: 'module-layer.enable' } },
] as never

it('renders each state with its own word, and refreshes on request', async () => {
  server.environment = items
  await mount()
  const tab = all('[role="tab"]').find(item => (item.textContent ?? '').trim() === zh['tab.environment'])
  expect(tab).toBeDefined()
  await click(tab as HTMLElement)
  await settle()

  const statuses = all('.ev-status').map(node => node.textContent?.trim())
  expect(statuses).toEqual([zh['env.status.ready'], zh['env.status.partial'], zh['env.status.unconfigured'],
    zh['env.status.undeployed'], zh['env.status.failed'], zh['env.status.unknown']])
  // Unconfigured and failed are different words, and the fix sentence is present for each.
  expect(text()).toContain(zh['env.fix.kali.configure'])
  expect(text()).toContain(zh['env.fix.mcp.check'])
  expect(text()).toContain(zh['env.note'])

  const refresh = document.querySelector('.ev-refresh') as HTMLButtonElement
  const before = server.requests.filter(request => request.path === 'environment').length
  await click(refresh)
  await settle()
  expect(server.requests.filter(request => request.path === 'environment').length).toBe(before + 1)
})