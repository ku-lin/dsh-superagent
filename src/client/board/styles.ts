/**
 * The board's stylesheet, mounted once into `document.head` — the same pattern `src/client/styles.ts` uses for the
 * panel's own sheet, with its own tag so the two never fight over one style element.
 *
 * Two files, in a load-bearing order: `tokens.css` declares the `--superworker-*` ladder on `.superworker-page`, and
 * `board.css` is the cascade that resolves against it. Mounted the other way round, every length and colour falls
 * back to nothing and the pane draws as unlabelled boxes.
 *
 * This module is not called yet: the board is mounted in R6.6, which is blocked on files another line holds. Until
 * then it exists so the build can prove the two sheets bundle, and so the mount has one obvious door.
 */
import BOARD from './board.css?raw'
import TOKENS from './tokens.css?raw'

/** Cascade order, as one array so a test can pin it: the token ladder first. */
export const BOARD_SHEETS: readonly string[] = [TOKENS, BOARD]

/** The same order by file name, so a test can assert it without depending on the bundler's `?raw` text. */
export const BOARD_SHEET_FILES = ['tokens.css', 'board.css'] as const

/** The concatenated stylesheet, tokens first. */
export const BOARD_CSS = BOARD_SHEETS.join('\n')

const CSS_TAG_ID = 'dsh-superagent/board.css'
const PLUGIN_ID = 'dsh-superagent'

/** Mount the board's stylesheet once. Safe to call from more than one entry, in any order. */
export function mountBoardStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[data-plugin-css="${CSS_TAG_ID}"]`)) return
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = CSS_TAG_ID
  tag.textContent = BOARD_CSS
  document.head.appendChild(tag)
}
