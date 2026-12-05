/**
 * The list: the cells the map draws, one row each, grouped by what each cell is doing.
 *
 * The five sections are the reading's own state-first split, and the scope arrives as a prop — the
 * same answer the map is given, so the two drawings are two projections of one set of cells rather
 * than two readings that could disagree. A row carries the cell's readings (its mark, its title,
 * the moment it speaks of, the lines it belongs to, its gate, what it still owes) and the two
 * presses it can answer: the session the cell was born in, and a fresh session for a cell that may
 * start.
 *
 * Nothing here computes a reading, and nothing here decides which line a session opens under: the
 * pane hands the row the line, and the row hands it back with the cell.
 */
import * as React from 'react'
import type { CycleReading, DetailGroupKey, GateReading, NodeBucket, NodeReading, ProjectReading } from './reading.ts'
import { dispatchCycleOf, nodesOf, ownersOf } from './reading.ts'
import { useT } from './locale.tsx'
import type { WordKey } from './keys.ts'
import { gateTitle, gateWord, NODE_WORDS, timeOf, unit } from './words.ts'
import { nodeName, nodeHover } from './names.ts'
import { FoldSection } from './fold.tsx'
import { DepsChip, StateMark } from './marks.tsx'
import type { NodeGo } from './map.tsx'

/**
 * The five sections, in the order readers meet them.
 *
 * `silences` names the gate kinds this section already says in its own head: the shelves section is
 * headed by the wait for a person, so a cell parked there wears no second badge. It is stated as a
 * mapping rather than as a comparison against the section's key, which is another vocabulary
 * (`shelved` / `run` / `ready` / `wait` / `done`) that happens to share one word with the gate kinds
 * (`shelved` / `manual` / `checkpoint`) — sharing a word is not sharing a fact.
 */
interface Group {
  readonly key: DetailGroupKey
  /** Which word heads this section, looked up when the header is drawn so the table knows no language. */
  readonly word: WordKey
  readonly cls: string
  /** The bucket this section collects, which is the mark its cells wear — and the mark its count wears in the band. */
  readonly bucket: NodeBucket
  readonly deps: boolean
  /** The gate kinds this section's own head already states; a cell gated that way adds no badge. */
  readonly silences: readonly GateReading['kind'][]
  /** Whether this section is work in hand: the band counts these three and says nothing of the two at rest. */
  readonly held: boolean
}

/* The five sections always start expanded: the rows are what the reader came to see, and the folding
 * move survives, triggered by the reader. The three sections that head a node state take their word
 * from the vocabulary layer's own table (`NODE_WORDS`); `run` and `ready` head line-level judgments,
 * which that table does not hold. */
const GROUPS: readonly Group[] = [
  { key: 'shelved', word: NODE_WORDS.shelved, cls: 'is-shelved', bucket: 'shelved', deps: false, silences: ['shelved'], held: true },
  { key: 'run', word: 'state.running', cls: 'is-running', bucket: 'run', deps: false, silences: [], held: true },
  { key: 'ready', word: 'state.ready', cls: 'is-todo', bucket: 'todo', deps: false, silences: [], held: true },
  { key: 'wait', word: NODE_WORDS.todo, cls: 'is-todo', bucket: 'todo', deps: true, silences: [], held: false },
  { key: 'done', word: NODE_WORDS.completed, cls: 'is-done', bucket: 'done', deps: false, silences: [], held: false },
]

/**
 * The sections whose cells are in hand — waiting for a person, on a line, or ready to start — and so
 * the three the board's band counts.
 *
 * The two sections at rest are the list's own business: how much was delivered and how much nobody
 * is on yet are not numbers a reader deciding where to look needs at the top of the page, and a count
 * of them would grow with the ledger instead of saying what is moving.
 */
export const HELD_GROUPS: readonly Group[] = GROUPS.filter((group) => group.held)

/**
 * The list itself, without the frame it stands in: the pane shell, the band and the switch between
 * the two drawings are the pane's (`board.tsx`).
 * @param props - The reading, whether this drawing is the one on screen, the scope the rows are
 *   filtered to, where a row's press goes, the stranded claims, the annotation of a row whose
 *   open-session write is in flight, and where that write goes.
 */
export function DetailBody(props: {
  readonly project: ProjectReading | null
  /** Whether this drawing is the one on screen; the other one is still mounted, and hidden. */
  readonly hidden: boolean
  /** The cells in scope: the line they belong to, or `null` for the whole workspace. */
  readonly cycle: CycleReading | null
  readonly go: NodeGo | null
  /** The stranded dispatches, by node id: the line each cell's claim belongs to. */
  readonly stranded: Readonly<Record<string, string>>
  /** The cell whose open-session write is in flight; its own action stands disabled meanwhile. */
  readonly openingNode: string | null
  readonly onOpenNode: (nodeId: string, cycle: string) => void
}): React.ReactElement {
  const t = useT()
  const { project, cycle } = props
  /* Folding is held here rather than inside each section because the window below needs to know how many rows a
   * section actually draws: a folded section contributes its head and nothing else. */
  const [folded, setFolded] = React.useState<Readonly<Record<string, boolean>>>({})
  const scroll = React.useRef<HTMLDivElement>(null)
  const [view, setView] = React.useState<{ top: number; height: number }>({ top: 0, height: 0 })

  const sections = project === null ? [] : GROUPS.flatMap(group => {
    const nodes = nodesOf(group.key, cycle, project)
    return nodes.length === 0 ? [] : [{ group, nodes }]
  })
  const rows = sections.reduce((sum, section) => sum + (folded[section.group.key] === true ? 0 : section.nodes.length), 0)
  /* Below the gate every row is rendered: virtualising a handful of rows costs measurement and can blank the first
   * frame (ui-notes 011). Above it, only the rows the scroller can see — plus an overscan — are mounted. */
  const virtual = rows >= VIRTUAL_MIN

  React.useEffect(() => {
    if (!virtual) return
    const element = scroll.current
    if (element === null) return
    const update = (): void => { setView({ top: element.scrollTop, height: element.clientHeight }) }
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update)
    observer?.observe(element)
    return () => { element.removeEventListener('scroll', update); observer?.disconnect() }
  }, [virtual, rows])

  /* Section offsets are estimates: the head is one fixed height and a row is one line of the same scale, so a window
   * that is a little generous costs nothing and keeps the first frame from flickering. */
  let offset = 0
  return (
    <div ref={scroll} className="superworker-scroll" role="region" aria-label={t('view.nodes')} tabIndex={0} hidden={props.hidden}>
      {sections.map(({ group, nodes }) => {
        const start = offset
        const isFolded = folded[group.key] === true
        offset = start + SECTION_HEAD + (isFolded ? 0 : nodes.length * ROW_ESTIMATE)
        return (
          <DetailGroup
            key={group.key}
            group={group}
            nodes={nodes}
            at={project!.at}
            cycle={cycle}
            go={props.go}
            stranded={props.stranded}
            openingNode={props.openingNode}
            onOpenNode={props.onOpenNode}
            folded={isFolded}
            onToggle={() => setFolded(current => ({ ...current, [group.key]: current[group.key] !== true }))}
            slice={virtual && !isFolded ? windowOf(start + SECTION_HEAD, nodes.length, view) : undefined}
          />
        )
      })}
    </div>
  )
}

/** How many rows a section renders, and what stands above and below the slice to keep the scroll height honest. */
interface Slice {
  readonly first: number
  readonly last: number
  readonly padTop: number
  readonly padBottom: number
}

const SECTION_HEAD = 40
const ROW_ESTIMATE = 34
const OVERSCAN = 12
/** Below this many rows nothing is virtualised (ui-notes 011: a small list is safer fully mounted). */
export const VIRTUAL_MIN = 200

/** The rows of one section a scroller of `view.height` at `view.top` can see, plus the overscan. */
function windowOf(start: number, count: number, view: { top: number; height: number }): Slice {
  if (view.height === 0) return { first: 0, last: Math.min(count, OVERSCAN), padTop: 0, padBottom: Math.max(0, (count - OVERSCAN) * ROW_ESTIMATE) }
  const top = view.top - OVERSCAN * ROW_ESTIMATE
  const bottom = view.top + view.height + OVERSCAN * ROW_ESTIMATE
  const first = Math.max(0, Math.min(count, Math.floor((top - start) / ROW_ESTIMATE)))
  const last = Math.max(first, Math.min(count, Math.ceil((bottom - start) / ROW_ESTIMATE)))
  return { first, last, padTop: first * ROW_ESTIMATE, padBottom: Math.max(0, (count - last) * ROW_ESTIMATE) }
}

/** A section's header and the rows under it. */
function DetailGroup(props: {
  readonly group: Group
  readonly nodes: readonly NodeReading[]
  readonly at: Date
  readonly cycle: CycleReading | null
  readonly go: NodeGo | null
  readonly stranded: Readonly<Record<string, string>>
  readonly openingNode: string | null
  readonly onOpenNode: (nodeId: string, cycle: string) => void
  readonly folded: boolean
  readonly onToggle: () => void
  /** The rows a long list actually mounts; `undefined` means all of them. */
  readonly slice?: Slice | undefined
}): React.ReactElement {
  const { group, slice } = props
  const t = useT()
  const folded = props.folded
  const shown = slice === undefined ? props.nodes : props.nodes.slice(slice.first, slice.last)
  return (
    <FoldSection
      folded={folded}
      onToggle={props.onToggle}
      title={t(group.word)}
      figs={folded ? (
        <React.Fragment>
          <b className="superworker-num">{props.nodes.length}</b>
          {unit(t, 'detail.folded.cells.one', 'detail.folded.cells.other', props.nodes.length)}
        </React.Fragment>
      ) : null}
      figsClass="superworker-rowcount"
    >
      {slice === undefined ? null : slice.padTop > 0 ? <div style={{ height: slice.padTop }} aria-hidden="true" /> : null}
      {shown.map((node) => (
        <Row
          key={node.id}
          node={node}
          group={group}
          at={props.at}
          cycle={props.cycle}
          go={props.go}
          stranded={props.stranded}
          openingNode={props.openingNode}
          onOpenNode={props.onOpenNode}
        />
      ))}
      {slice === undefined ? null : slice.padBottom > 0 ? <div style={{ height: slice.padBottom }} aria-hidden="true" /> : null}
    </FoldSection>
  )
}

/**
 * One row: what the cell is doing, what it is called, and — at the row's right end — the moment and
 * every reading that qualifies it.
 *
 * The row is also the way into the cell's own conversation. A row whose cell has no session this
 * machine holds is not pressable and does not pretend to be: it takes no pointer cursor, no focus
 * and no role.
 */
function Row(props: {
  readonly node: NodeReading
  readonly group: Group
  readonly at: Date
  readonly cycle: CycleReading | null
  readonly go: NodeGo | null
  readonly stranded: Readonly<Record<string, string>>
  readonly openingNode: string | null
  readonly onOpenNode: (nodeId: string, cycle: string) => void
}): React.ReactElement {
  const t = useT()
  const { node, group, at } = props
  const target = props.go === null ? null : props.go.targetOf(node)
  /* The line a fresh round opens under. Under one scope it is that line — every row on the page
   * belongs to it, the scope being a filter; over the whole workspace it is the last line that
   * walked the cell, and a cell no line has touched has none, so its row offers no action. */
  const cycle = props.cycle?.id ?? dispatchCycleOf(node)
  const owners = ownersOf(node)
  const moment = node.stampAt
  /* A gate this section's head already says adds no second word; every other one stands here. */
  const gate = node.gate !== null && !group.silences.includes(node.gate.kind) ? gateWord(t, node.gate) : null
  const hover = [gateTitle(t, node, at), target === null ? '' : t('board.row.go')].filter((one) => one.length > 0).join(' · ')
  const goTo = (): void => {
    if (target !== null) props.go?.open(target)
  }
  return (
    <div
      className={`superworker-row ${group.cls}`}
      data-id={node.id}
      role={target === null ? undefined : 'button'}
      tabIndex={target === null ? undefined : 0}
      title={hover.length === 0 ? undefined : hover}
      onClick={target === null ? undefined : goTo}
      onKeyDown={target === null ? undefined : (event) => {
        /* Only the row's own keys: a press on the action inside it is the action's. */
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        goTo()
      }}
    >
      <StateMark node={node} at={at} dead={props.stranded[node.id] ?? null} />
      <span className="superworker-rowtitle" title={nodeHover(node)}>{nodeName(node)}</span>
      <span className="superworker-rowfigs">
        {/* A row bound to a conversation this host could not read says so: its stored status is not a reading. */}
        {props.node.recordStatus === 'unknown' ? <span className="superworker-rownote">{t('state.unknown')}</span> : null}
        {moment === null ? null : <span className="superworker-rowtime superworker-num">{timeOf(t, moment, at)}</span>}
        {/* Which lines the cell belongs to is printed only over the whole workspace: under one scope
            every row on the page would wear the same word. */}
        {props.cycle !== null || owners.length === 0 ? null : <span className="superworker-mtag">{owners.join('·')}</span>}
        {gate === null ? null : <span className={`superworker-gate${node.state === 'todo' ? ' is-quiet' : ''}`}>{gate}</span>}
        {group.deps ? <DepsChip node={node} /> : null}
        {/* The one cell a session can be opened for is a ready one: the other sections say their own
            states and carry no action. While this cell's own open is in flight the action stands
            disabled until the write settles (settling takes the model minutes, and a second click
            would open a second session on the same cell). */}
        {group.key === 'ready' && cycle !== null ? (
          <button
            type="button"
            className="superworker-mini"
            disabled={props.openingNode === node.id}
            onClick={(event) => {
              event.stopPropagation()
              props.onOpenNode(node.id, cycle)
            }}
          >
            {t('node.open')}
          </button>
        ) : null}
      </span>
    </div>
  )
}
