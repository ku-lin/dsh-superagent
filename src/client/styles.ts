/**
 * The panel stylesheet, mounted once in `document.head`.
 *
 * It used to be rendered as `<style>{STYLES}</style>` inside `PanelProvider`, which put the rules under whichever React
 * subtree happened to be inside that provider. Every panel view is inside it, but a slot that renders elsewhere in the
 * host tree — the sidebar's `sidebar.footer.action` among them — is not: its elements were emitted with none of these
 * rules applied, so a `class="dt-footer-router"` button fell back to the user-agent button (grey 240 fill, 1.6px outset
 * border, `display: block`), the icon reflowed above the label and the label wrapped to two lines.
 *
 * One `<style>` in `document.head` reaches every slot the plugin can render into, and the `data-plugin-css` /
 * `data-plugin` attributes are the same convention the host's own plugin stylesheets use, so a duplicate mount is
 * recognised and skipped rather than appended twice.
 */
import STYLES from './client.css?raw'

/** Attribute pairing used by the host for plugin stylesheets; also identifies this plugin's tag on re-inject. */
const CSS_TAG_ID = 'dsh-superagent/client.css'
const PLUGIN_ID = 'dsh-superagent'

/** Mount the stylesheet once. Safe to call from more than one entry (panel, footer action) in any order. */
export function mountStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[data-plugin-css="${CSS_TAG_ID}"]`)) return
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = CSS_TAG_ID
  tag.textContent = STYLES
  document.head.appendChild(tag)
}
