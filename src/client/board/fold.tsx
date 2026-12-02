/**
 * The foldable section the detail list heads each group with.
 *
 * Lifted from dsh-superworker's `widgets.tsx`, which is a 12 KB shared shell (pane frame, splitter, modal,
 * pill); the port needs this one component, so only this one comes across rather than the whole file. The
 * props and the markup are unchanged.
 */
import * as React from 'react'

export function FoldSection(props: {
  readonly title: React.ReactNode
  /** The head's right end: the counts, already spelled by the caller; `null` stands none. */
  readonly figs?: React.ReactNode
  /** An extra class for the figures row, on top of the row's own. */
  readonly figsClass?: string | undefined
  readonly folded: boolean
  readonly onToggle: () => void
  readonly children?: React.ReactNode
}): React.ReactElement {
  return (
    <section className={`superworker-sec${props.folded ? ' is-folded' : ''}`}>
      <button type="button" className="superworker-rowhead" aria-expanded={!props.folded} onClick={props.onToggle}>
        <span className="superworker-rowhead-key">{props.title}</span>
        {props.figs === undefined || props.figs === null ? null : (
          <span className={`superworker-rowhead-figs${props.figsClass === undefined ? '' : ` ${props.figsClass}`}`}>{props.figs}</span>
        )}
      </button>
      {props.children}
    </section>
  )
}
