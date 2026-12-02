/**
 * The workboard: the task pane redrawn as a node board, after dsh-superworker's `nodes` page.
 *
 * The rail used to answer "what step is this on" with one vertical spine. A spine is a good answer for one line, and a
 * bad one for a board: several chains run at once, they fork and rejoin through real `blocks` edges, and the person
 * needs to see which chain is moving and which is waiting for them. So the pane keeps the same data
 * (`RailTask` rows with their `blockedByIds`) and draws it twice, from two sides:
 *
 * - **map** — every open row as a card on a dependency grid, columns by depth, lines for the real edges, state carried
 *   by the mark's shape and colour (blue runs, amber waits for a person, red is broken, green is delivered);
 * - **list** — the same rows grouped by that state, waiting-on-a-person first, so nothing has to be found on the map.
 *
 * Both drawings are given one answer (`bucketOf`), so the counts in the band can never disagree with either. Nothing
 * here invents work: an empty board draws nothing, and an unreadable board says so rather than drawing an empty map,
 * which would read as "nothing is open".
 * @module dsh-superagent/src/client/workboard
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { RailResult, RailTask } from './task-rail-data.ts'
import type { DshSuperagentKey } from './locales.ts'
import type { T } from './text.ts'

/** The five states a row can stand in, as the panel draws them. */
type Bucket = 'run' | 'gate' | 'fault' | 'todo' | 'done'

/** The board's statuses, read as those states. An unknown status reads as not started, which is the safe claim. */
const BUCKET_OF: Readonly<Record<string, Bucket>> = {
  in_progress: 'run', in_review: 'gate', blocked: 'fault', todo: 'todo', backlog: 'todo', done: 'done', canceled: 'done',
}

/** Which state a status stands in. */
const bucketOf = (status: string): Bucket => BUCKET_OF[status] ?? 'todo'

/** The order a reader meets them: what waits for them first, then what moves, then what is stuck, then the rest. */
const BUCKET_ORDER: readonly Bucket[] = ['gate', 'run', 'fault', 'todo', 'done']

/** Each state's own word, spelled by the locale the pane was given. */
const BUCKET_WORD: Readonly<Record<Bucket, DshSuperagentKey>> = {
  run: 'workboardBucketRun', gate: 'workboardBucketGate', fault: 'workboardBucketFault',
  todo: 'workboardBucketTodo', done: 'workboardBucketDone',
}

/** How the map is laid out: one column per depth, cards of one size so the lines can be computed without measuring. */
const CARD_W = 178
const CARD_H = 58
const GAP_X = 30
const GAP_Y = 26
const PAD = 18
/** Room over the grid for the columns' own captions, which is where "which round" is answered. */
const HEAD_H = 20

/** A row's identity on the board: its stable id, falling back to the identifier the person sees. */
const keyOf = (task: RailTask): string => task.id ?? task.identifier

/** Whether the row is finished work, which the map folds away and the list keeps at the end. */
const isFinished = (task: RailTask): boolean => task.status === 'done' || task.status === 'canceled'

/** The status's own word; a status the dictionary does not have is shown verbatim rather than as a key. */
function statusName(status: string, t: T): string {
  const text = t(`taskStatus.${status}` as DshSuperagentKey)
  return text === `taskStatus.${status}` ? status : text
}

/**
 * The dependency grid: how deep each open row sits behind its blockers.
 *
 * A row's depth is one more than the deepest row that blocks it, so the columns read left-to-right as "before" and
 * "after". A cycle would recurse forever, so a back edge is cut and treated as no prerequisite — the board is then
 * drawn in some order rather than not drawn at all, and the list still shows the row.
 * @param tasks - the open rows.
 * @returns the depth of every row by key, and the deepest one.
 */
export function depthsOf(tasks: readonly RailTask[]): { readonly depth: ReadonlyMap<string, number>; readonly max: number } {
  const byKey = new Map(tasks.map(task => [keyOf(task), task]))
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const walk = (task: RailTask): number => {
    const key = keyOf(task)
    const known = depth.get(key)
    if (known !== undefined) return known
    if (visiting.has(key)) return 0
    visiting.add(key)
    let value = 0
    for (const blocker of task.blockedByIds) {
      const other = byKey.get(blocker)
      if (other === undefined) continue
      // A blocker already on the stack is the edge that closes the cycle: it is cut, not followed. Following it would
      // push the whole ring one column further out for a reason no reader could see.
      if (visiting.has(blocker)) continue
      value = Math.max(value, walk(other) + 1)
    }
    visiting.delete(key)
    depth.set(key, value)
    return value
  }
  let max = 0
  for (const task of tasks) max = Math.max(max, walk(task))
  return { depth, max }
}

/** One card's position in the map's own coordinate space. */
interface Placed {
  readonly task: RailTask
  readonly x: number
  readonly y: number
  readonly column: number
  readonly row: number
}

/** The drawn board: its cards, its canvas, the card-to-card edges, and the gates between columns. */
export interface Board {
  readonly placed: readonly Placed[]
  readonly width: number
  readonly height: number
  /** Real task-to-task edges, only where a board published `blocks` relations. */
  readonly edges: readonly { readonly from: Placed; readonly to: Placed }[]
  /** The columns, left to right: the x each starts at, and the index the authority gave it. */
  readonly columns: readonly { readonly x: number; readonly index: number }[]
}

/**
 * Place every open row on the grid.
 *
 * Two grids, and which one is used is a reading, not a preference. When the authority published a sequence, its ordinals
 * *are* the columns: a row's column is where the authority put it, and a row it never named stands in a last, unnamed
 * column rather than being given a place. Without a sequence the columns fall back to dependency depth — which is real
 * only when a board published `blocks` edges, and collapses to one column when nothing did.
 *
 * @param tasks - the open rows, already ordered.
 * @param sequence - how many ordinals the authority named, when it named any.
 * @returns the placements, the canvas they need, the real edges, and the column starts.
 */
export function placeOf(tasks: readonly RailTask[], sequence?: number): Board {
  const ordinals = sequence !== undefined && sequence > 0 ? sequence : undefined
  const depth = ordinals === undefined ? depthsOf(tasks) : undefined
  const used = new Map<number, number>()
  const placed: Placed[] = []
  for (const task of tasks) {
    // A row the authority never named goes to the unnamed column (`ordinals`), never to column 0: putting it first
    // would claim it is the earliest work on the board.
    const column = ordinals === undefined
      ? depth?.depth.get(keyOf(task)) ?? 0
      : Math.min(task.sequenceIndex ?? ordinals, ordinals)
    const row = used.get(column) ?? 0
    used.set(column, row + 1)
    placed.push({ task, x: PAD + column * (CARD_W + GAP_X), y: PAD + HEAD_H + row * (CARD_H + GAP_Y), column, row })
  }
  const rows = Math.max(1, ...used.values())
  const columns = [...used.keys()].sort((left, right) => left - right)
    .map(index => ({ x: PAD + index * (CARD_W + GAP_X), index }))
  const edges: { from: Placed; to: Placed }[] = []
  const at = new Map(placed.map(one => [keyOf(one.task), one]))
  for (const to of placed) {
    for (const blocker of to.task.blockedByIds) {
      const from = at.get(blocker)
      // An edge to work that is already done is not drawn: the map says "what is still ahead", not history.
      if (from !== undefined) edges.push({ from, to })
    }
  }
  const rightmost = columns.at(-1)?.index ?? 0
  return { placed, width: PAD * 2 + rightmost * (CARD_W + GAP_X) + CARD_W,
    height: PAD * 2 + HEAD_H + rows * (CARD_H + GAP_Y) - GAP_Y, edges, columns }
}

/** The running ring: the one mark that means "something is moving", drawn as a shape rather than as a colour. */
function Ring(): ReactElement {
  return <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" className="sa-board-spin">
    <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.7" opacity="0.25" />
    <path d="M6 1.8a4.2 4.2 0 0 1 4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
}

/** The check: work handed in. */
function Check(): ReactElement {
  return <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
    <path d="M2.5 6.5l2.4 2.4 4.6-5.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

/** The pause: a person has to move this. Two bars, so it is told apart from the ring by shape alone. */
function Pause(): ReactElement {
  return <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
    <path d="M4.5 2.7v6.6M7.5 2.7v6.6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
}

/** The break: a row that cannot proceed, and whose reason is not a person's decision. */
function Fault(): ReactElement {
  return <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
    <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth="1.6" />
    <path d="M6 3.8v2.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    <circle cx="6" cy="8.2" r="0.9" fill="currentColor" />
  </svg>
}

/** One state, drawn: the same mark on the map's card and on the list's row. */
function Mark({ bucket }: { readonly bucket: Bucket }): ReactElement {
  return <span className={`sa-board-mark is-${bucket}`} aria-hidden="true">
    {bucket === 'run' ? <Ring /> : null}
    {bucket === 'gate' ? <Pause /> : null}
    {bucket === 'fault' ? <Fault /> : null}
    {bucket === 'done' ? <Check /> : null}
  </span>
}

/**
 * The dependency reading a row owes: ready to start, or how many steps still gate it.
 *
 * "Ready" is only printed when the read carried edges at all. Without that gate, a board whose relations were never
 * published would print 「可以开始」 on every row — the one claim the pane must never make, because an absent edge and
 * an unread edge are indistinguishable from the row alone.
 */
function Deps(props: {
  readonly task: RailTask
  readonly t: T
  readonly source: 'rounds' | 'taskboard' | 'none'
  /** The column the row stands in, when the authority named one. */
  readonly column?: number
}): ReactElement | null {
  const { task, t } = props
  if (isFinished(task)) return null
  // A published `blocks` relation is the strongest reading there is, and the only one that counts per row.
  if (task.blockedByIds.length > 0) {
    return <span className="sa-board-deps">{t('workboardDepsWait', { count: String(task.blockedByIds.length) })}</span>
  }
  if (props.source === 'none') return null
  // Under a round sequence the gate is between columns: everything past the first waits on the rounds before it, and
  // a row the sequence never named is not first and not ready — it is unscheduled.
  if (props.source === 'rounds') {
    if (props.column === undefined) return <span className="sa-board-deps">{t('workboardUnsequenced')}</span>
    return props.column === 0
      ? <span className="sa-board-deps is-ready">{t('workboardDepsReady')}</span>
      : <span className="sa-board-deps">{t('workboardDepsRound', { count: String(props.column) })}</span>
  }
  return <span className="sa-board-deps is-ready">{t('workboardDepsReady')}</span>
}

/** The map's frame: pan by dragging the background, zoom by the wheel or the corner controls. */
function Canvas(props: {
  readonly width: number
  readonly height: number
  readonly t: T
  readonly children: ReactNode
}): ReactElement {
  const [view, setView] = useState({ s: 1, x: 0, y: 0 })
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null)
  const zoom = useCallback((factor: number, atX?: number, atY?: number): void => {
    setView(current => {
      const s = Math.min(2.2, Math.max(0.4, current.s * factor))
      if (s === current.s) return current
      // Zoom around the pointer when one was given, so the spot under the cursor stays put.
      const x = atX === undefined ? current.x : atX - (atX - current.x) * (s / current.s)
      const y = atY === undefined ? current.y : atY - (atY - current.y) * (s / current.s)
      return { s, x, y }
    })
  }, [])
  // The wheel is bound natively and non-passively: React's own `onWheel` is attached as a passive listener, so its
  // `preventDefault` is ignored and the gesture would zoom the map *and* scroll the pane behind it.
  const stage = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const node = stage.current
    if (node === null) return
    const listen = (event: WheelEvent): void => {
      event.preventDefault()
      const box = node.getBoundingClientRect()
      zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - box.left, event.clientY - box.top)
    }
    node.addEventListener('wheel', listen, { passive: false })
    return () => node.removeEventListener('wheel', listen)
  }, [zoom])
  return <div className="sa-board-canvas">
    <div className="sa-board-stage" ref={stage} role="group" aria-label={props.t('workboardMapAria')}
      onPointerDown={event => {
        if (event.button !== 0) return
        drag.current = { px: event.clientX, py: event.clientY, x: view.x, y: view.y }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={event => {
        const held = drag.current
        if (held === null) return
        setView(current => ({ ...current, x: held.x + (event.clientX - held.px), y: held.y + (event.clientY - held.py) }))
      }}
      onPointerUp={() => { drag.current = null }}
      onPointerCancel={() => { drag.current = null }}>
      <div className="sa-board-plane" style={{ width: `${props.width}px`, height: `${props.height}px`,
        transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}>
        {props.children}
      </div>
    </div>
    <div className="sa-board-zoom">
      <button type="button" aria-label={props.t('workboardZoomOut')} title={props.t('workboardZoomOut')}
        onClick={() => zoom(1 / 1.2)}>−</button>
      <button type="button" aria-label={props.t('workboardZoomIn')} title={props.t('workboardZoomIn')}
        onClick={() => zoom(1.2)}>+</button>
      <button type="button" aria-label={props.t('workboardZoomReset')} title={props.t('workboardZoomReset')}
        onClick={() => setView({ s: 1, x: 0, y: 0 })}>⤢</button>
    </div>
  </div>
}

/**
 * The board itself: the band, then the drawing the reader picked.
 *
 * The scope narrows both drawings the same way, so the count in the band always describes what is on screen.
 * @param props - the read result, the translator, and the reader's drawing preference with its writer.
 */
export function Workboard(props: {
  readonly result: RailResult
  readonly t: T
  readonly mode: 'map' | 'list'
  readonly onMode: (mode: 'map' | 'list') => void
}): ReactElement {
  const { result, t } = props
  // Which authority spoke about what precedes what. `none` is the honest default for a host that sent no word.
  const source = result.edgeSource ?? 'none'
  const [scope, setScope] = useState<string>('')
  const [picked, setPicked] = useState<string | null>(null)
  const projects = useMemo(() => [...new Set(result.tasks.map(task => task.project)
    .filter((value): value is string => Boolean(value)))].sort(), [result.tasks])
  const tasks = useMemo(() => (scope === '' ? result.tasks : result.tasks.filter(task => task.project === scope)),
    [result.tasks, scope])
  const open = useMemo(() => {
    const rank: Record<string, number> = { in_progress: 0, blocked: 1, in_review: 2, todo: 3, backlog: 4 }
    return tasks.filter(task => !isFinished(task))
      .sort((left, right) => (rank[left.status] ?? 9) - (rank[right.status] ?? 9)
        || left.identifier.localeCompare(right.identifier))
  }, [tasks])
  const counts = useMemo(() => BUCKET_ORDER.map(bucket => ({
    bucket, count: tasks.filter(task => bucketOf(task.status) === bucket).length,
  })).filter(one => one.count > 0), [tasks])
  const layout = useMemo(() => placeOf(open, result.sequence?.length), [open, result.sequence])
  const groups = useMemo(() => BUCKET_ORDER.map(bucket => ({
    bucket, rows: tasks.filter(task => bucketOf(task.status) === bucket),
  })).filter(group => group.rows.length > 0), [tasks])
  const nothing = result.error === undefined && tasks.length === 0
  return <div className="sa-board">
    <div className="sa-board-band">
      {/* The scope is the workspace selector's own object: a native list, wearing this pane's dress. */}
      <select className="sa-board-scope" aria-label={t('workboardScopeAria')} value={scope}
        onChange={event => setScope(event.target.value)}>
        <option value="">{t('workboardScopeAll')}</option>
        {projects.map(project => <option key={project} value={project}>{project}</option>)}
      </select>
      <div className="sa-board-seg" role="group" aria-label={t('workboardModeAria')}>
        {(['map', 'list'] as const).map(mode => <button key={mode} type="button" className="sa-board-segbtn"
          aria-pressed={props.mode === mode} onClick={() => props.onMode(mode)}>
          {t(mode === 'map' ? 'workboardModeMap' : 'workboardModeList')}</button>)}
      </div>
      <div className="sa-board-count">
        {counts.map(one => <span key={one.bucket} className="sa-board-pill">
          <Mark bucket={one.bucket} /><b className="sa-board-num">{one.count}</b>{t(BUCKET_WORD[one.bucket])}</span>)}
      </div>
    </div>
    {/* A second source is reported, never folded in: the board's edges are counted against its own ids, and joining
        them to these rows would invent pairings neither side stated. */}
    {result.beside === undefined || source !== 'none' ? null
      : <p className="sa-board-hint">{t('workboardBeside', { count: String(result.beside.edges) })}</p>}
    {nothing ? <p className="sa-board-hint">{t('workboardEmpty')}</p> : null}
    {props.mode === 'map'
      ? (open.length === 0
        ? (nothing ? null : <p className="sa-board-hint">{t('workboardAllDone', { count: String(tasks.length) })}</p>)
        : <Canvas width={layout.width} height={layout.height} t={t}>
          <svg className="sa-board-lines" width={layout.width} height={layout.height} aria-hidden="true">
            {/* A gate holds between whole columns, never between two cards: the authority said which round comes first,
                not which task waits on which. Drawing it across the gap keeps that claim exact. */}
            {layout.columns.slice(1).map(column => <line key={`gate-${column.index}`}
              x1={column.x - GAP_X / 2} y1={HEAD_H} x2={column.x - GAP_X / 2} y2={layout.height - PAD}
              className="sa-board-gate" />)}
            {layout.edges.map((edge, index) => {
              const x1 = edge.from.x + CARD_W / 2
              const y1 = edge.from.y + CARD_H
              const x2 = edge.to.x + CARD_W / 2
              const y2 = edge.to.y
              const mid = (y1 + y2) / 2
              return <path key={`${keyOf(edge.from.task)}-${keyOf(edge.to.task)}-${index}`}
                d={`M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`}
                className={`sa-board-line is-${bucketOf(edge.to.task.status)}`} />
            })}
          </svg>
          {/* The columns' own captions: an ordinal, never the raw round id — a round id is an identifier, not a reading. */}
          {layout.columns.map(column => <span key={`head-${column.index}`} className="sa-board-col"
            style={{ left: `${column.x}px`, top: `0px`, width: `${CARD_W}px` }}>
            {column.index < (result.sequence?.length ?? 0)
              ? t('workboardRound', { index: String(column.index + 1) })
              : t('workboardUnsequenced')}
          </span>)}
          {layout.placed.map(one => <button key={keyOf(one.task)} type="button"
            className={`sa-board-card is-${bucketOf(one.task.status)}`}
            style={{ left: `${one.x}px`, top: `${one.y}px`, width: `${CARD_W}px`, height: `${CARD_H}px` }}
            data-selected={picked === keyOf(one.task) ? 'true' : undefined}
            title={`${one.task.identifier} · ${statusName(one.task.status, t)}`}
            onClick={() => setPicked(picked === keyOf(one.task) ? null : keyOf(one.task))}>
            <span className="sa-board-card-top"><Mark bucket={bucketOf(one.task.status)} />
              <span className="sa-board-id">{one.task.identifier}</span>
              <span className="sa-board-state">{t(BUCKET_WORD[bucketOf(one.task.status)])}</span></span>
            <span className="sa-board-title">{one.task.title}</span>
            <Deps task={one.task} t={t} source={source} column={one.column} />
          </button>)}
        </Canvas>)
      : <div className="sa-board-list">
        {groups.map(group => <section key={group.bucket} className={`sa-board-group is-${group.bucket}`}>
          <h3 className="sa-board-group-head"><Mark bucket={group.bucket} />
            <span>{t(BUCKET_WORD[group.bucket])}</span><span className="sa-board-num">{group.rows.length}</span></h3>
          <ul>
            {group.rows.map(task => <li key={keyOf(task)}>
              <button type="button" className={`sa-board-row is-${bucketOf(task.status)}`}
                data-selected={picked === keyOf(task) ? 'true' : undefined}
                title={t('workboardRowHint', { identifier: task.identifier })}
                onClick={() => setPicked(picked === keyOf(task) ? null : keyOf(task))}>
                <Mark bucket={bucketOf(task.status)} />
                <span className="sa-board-id">{task.identifier}</span>
                <span className="sa-board-title">{task.title}</span>
                <Deps task={task} t={t} source={source} column={task.sequenceIndex} />
              </button>
            </li>)}
          </ul>
        </section>)}
      </div>}
  </div>
}