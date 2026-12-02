/**
 * The board as pixels-ready HTML, for reviewing its geometry by eye.
 *
 * The repository has no layout engine in tests — jsdom measures nothing — so the only way to check what a 232 px right
 * pane does to a 178 px card, a column caption and a gate is to render the real markup with the real stylesheet and
 * look at it in a browser. This case writes two documents into `.artifacts/`: the pane at its real 232 px, and the same
 * board at a comfortable 420 px. They are evidence for a human, not assertions; the geometry rules themselves are
 * pinned in `workboard.spec.ts`.
 *
 * The theme's alias tokens are stood in for here, because they belong to the host and not to this package: colours are
 * therefore approximate in the artifact while every length, gap, wrap and clip is the real one.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import type { RailResult, RailTask } from '../src/client/task-rail-data.ts'
import type { T } from '../src/client/text.ts'
import { Workboard } from '../src/client/workboard.tsx'

/** The real stylesheet, read as text: ?raw is not resolved by this runner, and the point is the real rules. */
const css = readFileSync(join(process.cwd(), 'src/client/client.css'), 'utf8')

const t = ((key: string, values?: Record<string, unknown>): string => {
  const pattern = (zh as Record<string, string>)[key] ?? key
  return values === undefined ? pattern
    : pattern.replace(/\{(\w+)\}/g, (_whole, name: string) => String(values[name] ?? `{${name}}`))
}) as unknown as T

/** A read with three rounds, all five states, one real edge, and one row the run never named. */
const read: RailResult = {
  hasEdges: true,
  edgeSource: 'rounds',
  sequence: ['r-1', 'r-2', 'r-3'],
  tasks: [
    { id: 'a', identifier: 'T-1A', title: '接上真实依赖轴：发布 sequence', status: 'in_progress', blocksIds: [], blockedByIds: [], sequenceIndex: 0 },
    { id: 'b', identifier: 'T-1B', title: '把列画成轮次，门画在列之间', status: 'todo', blocksIds: [], blockedByIds: [], sequenceIndex: 0 },
    { id: 'c', identifier: 'T-2A', title: '等一个人拍板的验收标准', status: 'in_review', blocksIds: [], blockedByIds: [], sequenceIndex: 1 },
    { id: 'd', identifier: 'T-2B', title: '两源并存而不互相冒充的一条真边', status: 'todo', blocksIds: [], blockedByIds: ['a'], sequenceIndex: 1 },
    { id: 'e', identifier: 'T-3A', title: '被外部条件卡住的一行', status: 'blocked', blocksIds: [], blockedByIds: [], sequenceIndex: 2 },
    { id: 'g', identifier: 'T-3B', title: '已交付的一行', status: 'done', blocksIds: [], blockedByIds: [], sequenceIndex: 2 },
    { id: 'f', identifier: 'T-XA', title: '这一行运行里没有它的轮次', status: 'todo', blocksIds: [], blockedByIds: [] },
  ] satisfies readonly RailTask[],
}

/** The host's theme tokens, stood in for: lengths are real, colours are approximate. */
const tokens = `:root{--dsw-alias-bg-layer-1:#ffffff;--dsw-alias-bg-layer-2:#f5f6f8;--dsw-alias-border-l2:#e5e7eb;
  --dsw-alias-border-l3:#d1d5db;--dsw-alias-label-primary:#111827;--dsw-alias-label-secondary:#4b5563;
  --dsw-alias-label-tertiary:#9ca3af;--dsw-alias-interactive-bg-hover:#eef2f7;
  --ds-font-family-code:ui-monospace,SFMono-Regular,Menlo,monospace}`

it('renders the board at the right pane width and at a comfortable one, for review by eye', () => {
  const markup = (mode: 'map' | 'list'): string =>
    renderToStaticMarkup(createElement(Workboard, { result: read, t, mode, onMode: () => {} }))
  const document = (width: number): string => `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>workboard ${width}px</title><style>${tokens}</style><style>${css}</style>
<style>body{margin:0;padding:0;background:#dfe3e8;font-family:system-ui,sans-serif}
.pane{width:${width}px;background:var(--dsw-alias-bg-layer-2);border-right:1px solid #b9bec5}
.row{display:flex;align-items:flex-start;gap:12px;padding:12px}</style></head><body><div class="row">
<div class="pane" id="map">${markup('map')}</div></div>
<div class="row"><div class="pane" id="list" style="width:${Math.max(width, 232)}px">${markup('list')}</div></div>
</body></html>`
  const dir = join(process.cwd(), '.artifacts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'workboard-232.html'), document(232))
  writeFileSync(join(dir, 'workboard-420.html'), document(420))
  // The artifact is the point; this keeps the case honest when the markup goes empty.
  expect(markup('map')).toContain('sa-board-gate')
})