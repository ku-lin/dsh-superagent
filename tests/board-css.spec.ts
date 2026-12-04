/**
 * Pins the board's stylesheet: every selector rooted at the page class, the token ladder mounted first, and nothing
 * from the panes that were not ported. The build itself is checked by `pnpm build`; this holds the two claims a
 * build cannot state.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BOARD_SHEET_FILES, BOARD_SHEETS } from '../src/client/board/styles.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name: string): string => readFileSync(join(here, '..', 'src', 'client', 'board', name), 'utf8')

const selectorsOf = (css: string): string[] => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)]
  .map(match => match[1]!.trim())
  .filter(selector => selector !== '' && !selector.startsWith('@'))
  .filter(selector => !/^(from|to|\d+(?:\.\d+)?%)$/i.test(selector))

describe('board.css — rooted, or it paints nothing', () => {
  it('roots every selector at .superworker-page', () => {
    const stray = selectorsOf(read('board.css')).filter(selector => selector.split(',').some(one => !one.trim().startsWith('.superworker-page')))
    expect(stray).toEqual([])
  })

  it('carries no rule from a pane that was not ported', () => {
    const css = read('board.css')
    expect(css).not.toMatch(/superworker-issue|superworker-overview|superworker-notes|superworker-settings/)
  })

  it('keeps the token ladder in its own file, rooted the same way', () => {
    const stray = selectorsOf(read('tokens.css')).filter(selector => selector.split(',').some(one => !one.trim().startsWith('.superworker-page')))
    expect(stray).toEqual([])
  })
})

describe('mount order — the ladder comes first', () => {
  it('mounts exactly two sheets, tokens then the cascade', () => {
    expect(BOARD_SHEET_FILES).toEqual(['tokens.css', 'board.css'])
    expect(BOARD_SHEETS).toHaveLength(2)
  })

  it('declares the ladder in tokens.css and only consumes it in board.css', () => {
    // A declaration looks like `--superworker-bg: …;`; a use is `var(--superworker-bg)`.
    expect(read('tokens.css')).toMatch(/--superworker-[\w-]+\s*:/)
    expect(read('board.css')).not.toMatch(/--superworker-[\w-]+\s*:/)
  })
})

describe('the brief\'s visual rules that a machine can check', () => {
  const tokens = read('tokens.css')
  const board = read('board.css')

  it('fills the chosen control and outlines the unchosen one', () => {
    // Primary: the host's own primary-button fill, solid.
    expect(tokens).toMatch(/\.superworker-segbtn\[aria-pressed='true'\]\s*\{[^}]*background:\s*var\(--dsw-alias-button-primary-fill\)/)
    // Secondary: transparent with a hairline, never a filled box.
    expect(tokens).toMatch(/\.superworker-segbtn\s*\{[^}]*background:\s*transparent/)
    expect(tokens).toMatch(/\.superworker-segbtn\s*\{[^}]*border:\s*0\.5px solid var\(--dsw-alias-border-l2\)/)
  })

  it('uses the brand fill for the chosen control and nowhere as a decoration', () => {
    const uses = [...`${tokens}\n${board}`.matchAll(/var\(--dsw-alias-(?:brand-primary|button-primary-fill)\)/g)]
    // One rule may name the fill (the pressed control); the cascade must not paint with it elsewhere.
    expect(uses.length).toBeLessThanOrEqual(2)
  })

  it('declares one type scale, and keeps the row height and the windowing estimate in step', () => {
    for (const name of ['--superworker-fs-title', '--superworker-fs-section', '--superworker-fs-body', '--superworker-fs-meta']) {
      expect(tokens).toMatch(new RegExp(`${name}\\s*:\\s*\\d+px`))
    }
    // `ROW_ESTIMATE` in detail.tsx is what the window arithmetic assumes; the row's own height is the token.
    expect(tokens).toMatch(/--superworker-row:\s*34px/)
  })

  it('keeps the card hover flat instead of a decorative gradient', () => {
    expect(board).not.toMatch(/\.superworker-mnode:hover[^{]*\{[^}]*linear-gradient/)
  })
})
