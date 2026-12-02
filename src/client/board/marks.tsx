/**
 * Reading widgets shared by the list's rows and the map's cards: a state mark and a dependency line.
 *
 * Lifted from dsh-superworker's `marks.tsx`. Two deliberate differences, both recorded in the R6 contract:
 *
 * 1. a `fault` bucket exists (red ring), because this board carries `blocked` rows and the original has no
 *    failed mark in its map at all — without it the port would show less than the pane it replaced;
 * 2. `StrandedMark` keeps the amber ring but prints no hover sentence: the original's sentence carries a
 *    `cycle retry … --drop` command this repository does not have, and an unrunnable remedy is worse than
 *    silence. The adapter never yields a stranded claim today, so nothing is lost by it.
 */
import * as React from 'react'
import type { NodeBucket, NodeReading } from './reading.ts'
import { bucketOf, readDeps } from './reading.ts'
import type { Translate } from './locale.tsx'
import { useT } from './locale.tsx'
import { depsSentence, elapsedOf, gateTitle } from './words.ts'

/** What the running ring says: how long this step has been open, or just "in hand". */
export function runningTitle(t: Translate, node: NodeReading): string {
  return node.elapsedSeconds === null ? t('state.running') : t('marks.running.elapsed', { elapsed: elapsedOf(t, node.elapsedSeconds) })
}

/** The check for work handed in. */
export function CheckGlyph(props: { readonly stroke: number; readonly size?: number | undefined }): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width={props.size} height={props.size} aria-hidden="true">
      <path d="M2.5 6.5l2.4 2.4 4.6-5.4" fill="none" stroke="currentColor" strokeWidth={props.stroke} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The pause: two bars, not a circle — the turning ring already means "still moving". */
export function PauseGlyph(props: { readonly stroke: number; readonly size?: number | undefined }): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width={props.size} height={props.size} aria-hidden="true">
      <path d="M4.6 2.6v6.8M7.4 2.6v6.8" fill="none" stroke="currentColor" strokeWidth={props.stroke} strokeLinecap="round" />
    </svg>
  )
}

/** The failed circle: the drawing a failed row wears, and the one a blocked card stands up. */
export function FaultGlyph(props: { readonly stroke: number; readonly size?: number | undefined }): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width={props.size} height={props.size} aria-hidden="true">
      <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth={props.stroke} />
      <path d="M6 3.8v2.8" fill="none" stroke="currentColor" strokeWidth={props.stroke} strokeLinecap="round" />
      <circle cx="6" cy="8.2" r="0.9" fill="currentColor" />
    </svg>
  )
}

/** The class each bucket's mark wears. `fault` is the port's addition (see the module note). */
const BUCKET_CLASSES: Readonly<Record<NodeBucket, string>> = {
  gate: 'is-gate',
  shelved: 'is-gate',
  run: 'is-run',
  todo: 'is-next',
  fault: 'is-fault',
  done: 'is-done',
}

/** One bucket's mark, drawn without a cell: pause, ring, dashed circle, failed ring, check. */
export function BucketMark(props: { readonly bucket: NodeBucket; readonly title?: string | undefined }): React.ReactElement {
  return (
    <span className={`superworker-state ${BUCKET_CLASSES[props.bucket]}`} title={props.title}>
      {props.bucket === 'gate' || props.bucket === 'shelved' ? <PauseGlyph stroke={1.7} size={12} /> : null}
      {props.bucket === 'fault' ? <FaultGlyph stroke={1.7} size={12} /> : null}
      {props.bucket === 'done' ? <CheckGlyph stroke={1.6} size={12} /> : null}
    </span>
  )
}

/**
 * State mark: the model's one bucket, drawn. A stranded dispatch outranks the bucket — the round is out and
 * nothing is moving it, which is a wait no other reading can say.
 */
export function StateMark(props: { readonly node: NodeReading; readonly at: Date; readonly dead?: string | null }): React.ReactElement {
  const t = useT()
  const { node } = props
  if (props.dead !== undefined && props.dead !== null && props.dead.length > 0) {
    return <StrandedMark cycleId={props.dead} nodeId={node.id} />
  }
  const bucket = bucketOf(node)
  if (bucket === 'gate' || bucket === 'shelved') return <BucketMark bucket={bucket} title={gateTitle(t, node, props.at)} />
  if (bucket === 'run') return <BucketMark bucket={bucket} title={runningTitle(t, node)} />
  if (bucket === 'fault') return <BucketMark bucket={bucket} title={t('state.next')} />
  if (bucket === 'todo') return <BucketMark bucket={bucket} title={t('state.next')} />
  return <BucketMark bucket={bucket} title={t('state.done')} />
}

/** The stranded dispatch's mark: the amber ring, without the unrunnable remedy sentence (see module note). */
export function StrandedMark(props: { readonly cycleId: string; readonly nodeId: string }): React.ReactElement {
  void props
  return <span className="superworker-state is-dead" />
}

/**
 * The dependency line, wearing the same face in every view: ready to start, or N prerequisite nodes.
 *
 * Whether a cell owes an answer at all is the reading's decision (`readDeps`); how it is worded is
 * `depsSentence`. The sentence arrives split around its number so the number can be styled without cutting
 * a finished sentence in two.
 */
export function DepsChip(props: { readonly node: NodeReading }): React.ReactElement | null {
  const t = useT()
  const deps = readDeps(props.node)
  if (deps === null) return null
  const said = depsSentence(t, deps)
  return (
    <span className={`superworker-deps${deps.ready ? ' is-ready' : ''}`}>
      {said.head}
      {said.count === null ? null : <b className="superworker-num">{String(said.count)}</b>}
      {said.tail}
    </span>
  )
}
