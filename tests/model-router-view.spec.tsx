// @vitest-environment jsdom
/** Synthetic acceptance fixture: scores demonstrate behavior, not measured production capability. */
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { ModelRouterConfigSchema, type ModelRouterConfig } from '../src/model-router.ts'
import { selectModel, type ModelCatalog } from '../src/core/model-router.ts'
import { ModelRouterView } from '../src/client/model-router-view.tsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const config = () => ModelRouterConfigSchema.parse({ enabled: true, balance: 50, profiles: [
  { provider: 'magpie', model: 'fixture-economy', modalities: { input: ['text'], output: ['text'] }, contextWindow: 131072,
    reasoningDepth: 2, multistep: true, structured: true, p50Ms: 0, priceMultiplier: 0, successRate: 0.9 },
  { provider: 'magpie', model: 'fixture-reasoner', modalities: { input: ['text'], output: ['text'] }, contextWindow: 131072,
    reasoningDepth: 2, multistep: true, structured: true, p50Ms: 1500 * (1 / 0.95 - 1), priceMultiplier: 1 / 0.95 - 1, successRate: 1 },
  { provider: 'magpie', model: 'fixture-vision', modalities: { input: ['text', 'image'], output: ['text'] }, contextWindow: 131072,
    reasoningDepth: 3, multistep: true, structured: true, p50Ms: 1500 * (1 / 0.78 - 1), priceMultiplier: 1 / 0.78 - 1, successRate: 1 },
  { provider: 'magpie', model: 'fixture-ctf', modalities: { input: ['text'], output: ['text'] }, contextWindow: 131072,
    reasoningDepth: 3, multistep: true, structured: true, p50Ms: 100, priceMultiplier: 10, successRate: 1 },
] })
// Optional live acceptance uses only a caller-supplied isolated loopback port.
async function isolatedSave(value: ModelRouterConfig) {
  const base = process.env.ROUTER_ACCEPT_BASE
  if (!base) return value
  if (base !== 'http://127.0.0.1:3141') throw new Error('isolated acceptance port required')
  const headers = { 'x-orchestrator-request': '1', Origin: base, 'Content-Type': 'application/json' }
  const before = await fetch(`${base}/orchestrator/api/settings`, { headers }); expect(before.status).toBe(200)
  const settings = await before.json()
  const saved = await fetch(`${base}/orchestrator/api/settings/router`, { method: 'PUT', headers,
    body: JSON.stringify({ revision: settings.blocks.router.revision, value }) })
  expect(saved.status).toBe(200)
  const after = await fetch(`${base}/orchestrator/api/settings`, { headers }); expect(after.status).toBe(200)
  const result = await after.json()
  expect(result.blocks.router.value).toEqual(value)
  return ModelRouterConfigSchema.parse(result.blocks.router.value)
}
const catalog: ModelCatalog = { groups: [{ id: 'magpie', models: config().profiles.map(p => ({ id: p.model })) }] }
let root: ReturnType<typeof createRoot> | undefined
let current: ModelRouterConfig
async function mount(initial = config()) {
  function Harness() {
    const [value, setValue] = useState(initial)
    current = value
    return <ModelRouterView config={value} catalog={catalog} onChange={setValue} />
  }
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => { root!.render(<Harness />) })
}
afterEach(() => { act(() => root?.unmount()); document.body.replaceChildren() })
async function input(selector: string, value: string) {
  const node = document.querySelector(selector) as HTMLInputElement | HTMLSelectElement
  await act(async () => {
    const proto = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value)
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
const ranks = () => [...document.querySelectorAll<HTMLElement>('[data-model-id]')].map(row => ({ id: row.dataset.modelId!, score: Number(row.dataset.score) }))
function snapshot(name: string) {
  mkdirSync('.artifacts', { recursive: true })
  const note = 'SYNTHETIC FIXTURE ACCEPTANCE DATA — not production measurements'
  writeFileSync(`.artifacts/model-router-${name}.html`, `<!doctype html><meta charset="utf-8"><title>${note}</title><p>${note}</p><main style="max-width:760px;margin:30px auto">${document.body.innerHTML}</main>`)
  writeFileSync(`.artifacts/model-router-${name}.txt`, note + '\n' + JSON.stringify(ranks(), null, 2))
}
it('reranks synchronously on actual slider input at 10/50/90 using the runtime scorer', async () => {
  await mount()
  const winners: string[] = []
  for (const balance of [10, 50, 90]) {
    await input('input[type=range]', String(balance))
    await isolatedSave(current)
    const rows = ranks()
    expect(current.balance).toBe(balance)
    expect(rows.map(r => r.score)).toEqual([...rows.map(r => r.score)].sort((a, b) => b - a))
    const expected = selectModel(current, { description: '总结这段笔记。', source: 'chat', scene: 'general' }, catalog)
    expect(rows[0]!.id).toBe(`${expected.selected!.provider}/${expected.selected!.model}`)
    expect(rows[0]!.score).toBeCloseTo(expected.candidates.find(c => c.model === expected.selected!.model)!.score, 2)
    winners.push(rows[0]!.id)
    snapshot(String(balance))
  }
  expect(new Set(winners).size).toBe(3)
})
it('changes CTF and multimodal selection without changing the slider', async () => {
  await mount()
  await input('select[aria-label="场景"]', 'ctf')
  const ctf = ranks()[0]!.id
  snapshot('ctf')
  await input('select[aria-label="场景"]', 'multimodal')
  expect(ranks()[0]!.id).not.toBe(ctf)
  expect((document.querySelector('input[type=range]') as HTMLInputElement).value).toBe('50')
  snapshot('multimodal')
})
it('stores a stage override without overwriting the global balance', async () => {
  await mount()
  await input('select[aria-label="作用域"]', 'stage')
  expect((document.querySelector('input[type=range]') as HTMLInputElement).disabled).toBe(true)
  await input('input[aria-label="阶段名称"]', 'analysis')
  await input('input[type=range]', '90')
  expect(current.stages.analysis?.balance).toBe(90)
  expect(current.balance).toBe(50)
})
it('keeps disabled state clean and displays nullable details as unknown', async () => {
  const value = config(); value.enabled = false
  value.profiles[0]!.p50Ms = null; value.profiles[0]!.priceMultiplier = null; value.profiles[0]!.successRate = null
  await isolatedSave(value)
  const html = renderToStaticMarkup(<ModelRouterView config={value} catalog={catalog} onChange={() => {}} error="must not appear" />)
  expect(html).toContain('未启用')
  expect(html).not.toContain('role="alert"')
  expect(html).not.toContain('must not appear')
  expect(html).toContain('未知')
  expect(html).toContain('供应商')
  expect(html).toContain('调用线路 / 协议')
  expect(html).not.toContain('selectModel()')
})
