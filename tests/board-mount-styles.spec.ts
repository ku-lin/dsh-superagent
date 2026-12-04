// @vitest-environment jsdom
/**
 * The two "whole layer missing" guards from the 2026-12-04 review.
 *
 * B1: `mountBoardStyles()` existed and nothing called it, so the board's sheets never reached `document.head` — the
 * component shipped, the skin did not, and no test noticed because every other test renders markup without CSS.
 *
 * B2: four `--superworker-*` lengths were used but defined nowhere (upstream `main.css:6-9` had them). With B1 fixed
 * and B2 not, every row loses its fixed height and the detail list loses its insets.
 *
 * The sheet *text* is read from disk rather than from `styles.ts`: vitest hands `?raw` CSS back empty (the bundler
 * plugin that fills it is tsdown's, not Vite's), so a content assertion through the module would test the test runner
 * rather than the shipped sheet. The build itself is what proves the inlining — `pnpm build` plus the artifact grep.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { mountBoardStyles, BOARD_SHEET_FILES } from '../src/client/board/styles.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (path: string): string => readFileSync(join(here, '..', path), 'utf8')
const TOKENS = read('src/client/board/tokens.css')
const BOARD = read('src/client/board/board.css')
const CSS = `${TOKENS}\n${BOARD}`

describe('B1 — the board sheets reach the document', () => {
  it('mounts one style tag of its own', () => {
    document.head.innerHTML = ''
    mountBoardStyles()
    expect(document.head.querySelectorAll('style[data-plugin-css="dsh-superagent/board.css"]')).toHaveLength(1)
  })

  it('is idempotent, so two entries cannot stack two sheets', () => {
    document.head.innerHTML = ''
    mountBoardStyles()
    mountBoardStyles()
    expect(document.head.querySelectorAll('style[data-plugin-css="dsh-superagent/board.css"]')).toHaveLength(1)
  })

  it('is actually called by the client entry, after the panel sheet', () => {
    const entry = read('src/client/index.tsx')
    expect(entry).toMatch(/mountBoardStyles\(\)/)
    expect(entry.indexOf('mountStyles()')).toBeLessThan(entry.indexOf('mountBoardStyles()'))
  })

  it('inlines both sheets through the bundler, ladder first', () => {
    const styles = read('src/client/board/styles.ts')
    expect(styles).toContain("from './tokens.css?raw'")
    expect(styles).toContain("from './board.css?raw'")
    // Mount order is the array's, not the import lines': tokens must be concatenated first.
    expect(BOARD_SHEET_FILES).toEqual(['tokens.css', 'board.css'])
  })
})

describe('B2 — every custom property the sheets read is defined by them', () => {
  it('defines each --superworker-* it uses', () => {
    const used = new Set([...CSS.matchAll(/var\((--superworker-[\w-]+)/g)].map(match => match[1]!))
    const defined = new Set([...CSS.matchAll(/(--superworker-[\w-]+)\s*:/g)].map(match => match[1]!))
    expect(used.size).toBeGreaterThan(0)
    expect([...used].filter(name => !defined.has(name))).toEqual([])
  })

  it('defines the four lengths the row and list layout read, with the upstream values', () => {
    for (const [name, value] of [['--superworker-row', '34px'], ['--superworker-mark', '14px'],
      ['--superworker-detail-top', '12px'], ['--superworker-detail-foot', '20px']] as const) {
      expect(CSS).toMatch(new RegExp(`${name}\\s*:\\s*${value}`))
    }
  })
})
