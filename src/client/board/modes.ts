/**
 * The board's two drawings, as a type: which one stands in front.
 *
 * dsh-superworker kept this in `prefs.ts` next to its settings store; the port needs the type and the list,
 * nothing else, so it lives here rather than dragging that file's 12 KB of preference plumbing along.
 */
export type NodeMode = 'map' | 'detail'

/** The picker's order: the map first. */
export const NODE_MODES: readonly NodeMode[] = ['map', 'detail']
