/** Browser defaults. Existing saved choices always win. */
const PROCESS_TREE_KEY = 'dsh.process-tree.v1'
const CONVERSATION_KEY = 'dsh.conversation'
export const QUIET_TREE_STYLE = 'quiet'
export const TRAJECTORY_VIEW = 'trajectory'

function readObject(key: string): Record<string, unknown> | undefined {
  const raw = window.localStorage.getItem(key)
  if (raw === null) return undefined
  const value: unknown = JSON.parse(raw)
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

/** Fill the process-tree style only when no style has been saved. */
export function defaultTreeStyle(): boolean {
  try {
    const stored = readObject(PROCESS_TREE_KEY)
    if (stored !== undefined && 'treeStyle' in stored) return false
    window.localStorage.setItem(PROCESS_TREE_KEY, JSON.stringify({ ...stored, treeStyle: QUIET_TREE_STYLE }))
    return true
  } catch { return false }
}

/** Fill an absent per-session view; never replace an existing string preference. */
export function defaultConversationView(sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false
  try {
    const key = `${CONVERSATION_KEY}.${sessionId}`
    const stored = readObject(key)
    if (stored !== undefined && typeof stored.view === 'string') return false
    window.localStorage.setItem(key, JSON.stringify({ ...stored, view: TRAJECTORY_VIEW }))
    return true
  } catch { return false }
}

/** Compatibility wrapper used by the Router entry action. */
export function preferTrajectory(sessionId: string | undefined): void {
  defaultConversationView(sessionId)
}
