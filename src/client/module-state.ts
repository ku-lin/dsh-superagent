/**
 * Reading the module layer's state, without owning it.
 *
 * dsh-module-layer exposes HTTP routes and no service, so the panel reads them the same way it reads its own API: from
 * the browser. Two facts decide whether a task may be shown or started:
 *
 * - a `scope` module is loaded when `state === 'running'`; `loading` and `degraded` are not loaded, and say so with their
 *   own word rather than being flattened into "not loaded";
 * - a `process` module is never `running` — it is loaded when its port answers (`listening === true`).
 *
 * When the module layer cannot be reached, nothing is hidden and nothing is blocked (`unknown`): one broken plugin must
 * not stop the whole workbench. The banner says the state is unknown.
 * @module dsh-superagent/src/client/module-state
 */

export type ModuleState = 'running' | 'loading' | 'degraded' | 'not-loaded' | 'failed' | 'unknown'

/** One module as `/module-layer/state` lists it. */
export interface ModuleRow {
  readonly id: string
  readonly name?: string
  readonly isolation?: 'scope' | 'process' | 'invalid'
  readonly state?: string
  readonly listening?: boolean
}

/** What the task view needs: per module, whether it is loaded and what to call its state. */
export interface ModuleView {
  readonly id: string
  readonly name: string
  readonly state: ModuleState
  readonly loaded: boolean
}

/** The one judgement, written once. `unknown` is not "not loaded": it is "nobody could say". */
export function moduleStateOf(row: ModuleRow | undefined): { state: ModuleState; loaded: boolean } {
  if (row === undefined) return { state: 'unknown', loaded: true }
  if (row.isolation === 'process') return row.listening === true ? { state: 'running', loaded: true } : { state: 'not-loaded', loaded: false }
  // Any other isolation is not a container this panel can judge: say unknown rather than borrowing state.
  if (row.isolation !== 'scope') return { state: 'unknown', loaded: true }
  switch (row.state) {
    case 'running': return { state: 'running', loaded: true }
    case 'loading': return { state: 'loading', loaded: false }
    case 'degraded': return { state: 'degraded', loaded: false }
    case 'failed': return { state: 'failed', loaded: false }
    case 'not-loaded': return { state: 'not-loaded', loaded: false }
    default: return { state: 'unknown', loaded: true }
  }
}

/** The module a workspace belongs to, when exactly one claims it; several claims or none are `undefined`. */
export function moduleOfWorkspace(modules: readonly string[] | undefined): string | undefined {
  return modules !== undefined && modules.length === 1 ? modules[0] : undefined
}

/** The snapshot the panel uses: modules by id, and workspace id / path → module ids. */
export interface ModuleSnapshot {
  readonly modules: ReadonlyMap<string, ModuleView>
  readonly workspaces: ReadonlyMap<string, readonly string[]>
  /** Normalised workspace path → module ids: a session carries a cwd, not a workspace id. */
  readonly paths: ReadonlyMap<string, readonly string[]>
}

/** Fetch both module-layer routes and reduce them. Throws when either is unreadable; the caller decides what that means. */
export async function readModules(signal?: AbortSignal): Promise<ModuleSnapshot> {
  const [stateResponse, workspacesResponse] = await Promise.all([
    fetch('/module-layer/state', { credentials: 'omit', signal }),
    fetch('/module-layer/workspaces', { credentials: 'omit', signal }),
  ])
  // Read both bodies before judging: an unconsumed body leaves the caller's request accounting hanging.
  const [stateText, workspacesText] = await Promise.all([stateResponse.text(), workspacesResponse.text()])
  if (!stateResponse.ok || !workspacesResponse.ok) throw new Error('module layer did not answer')
  const state = JSON.parse(stateText) as {
    modules?: ModuleRow[]
    workspaces?: { id?: string; workspaceId?: string; path?: string; modules?: string[] }[]
  }
  const workspaces = JSON.parse(workspacesText) as { forCurrent?: { workspaceId: string; modules?: string[] }[] }
  const modules = new Map<string, ModuleView>()
  for (const row of state.modules ?? []) {
    const judged = moduleStateOf(row)
    modules.set(row.id, { id: row.id, name: row.name ?? row.id, ...judged })
  }
  // `/workspaces` only carries the workspaces the CURRENT module owns, which is empty when no module is current; the
  // state route lists every workspace with its owners, so both mappings are built from it and the filtered route is a
  // fallback. Reading only `forCurrent` is how a not-loaded bigdata module could leave its rows visible.
  const byWorkspace = new Map<string, readonly string[]>()
  const byPath = new Map<string, readonly string[]>()
  const normalise = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  for (const workspace of state.workspaces ?? []) {
    const id = workspace.workspaceId ?? workspace.id
    if (id !== undefined) byWorkspace.set(id, workspace.modules ?? [])
    if (workspace.path !== undefined) byPath.set(normalise(workspace.path), workspace.modules ?? [])
  }
  for (const workspace of workspaces.forCurrent ?? []) if (!byWorkspace.has(workspace.workspaceId)) byWorkspace.set(workspace.workspaceId, workspace.modules ?? [])
  return { modules, workspaces: byWorkspace, paths: byPath }
}

/** The module owning a cwd, by the same rule as workspaces: exactly one owner, or none. */
export function moduleOfPath(snapshot: ModuleSnapshot | undefined, cwd: string | undefined): string | undefined {
  if (snapshot === undefined || cwd === undefined) return undefined
  return moduleOfWorkspace(snapshot.paths.get(cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()))
}

/** A session's workspace, from the host's own session list. */
export async function readSessionWorkspaces(load: () => Promise<{ items: readonly { id?: string; sessionId?: string; workspaceId?: string }[] }>): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    const view = await load()
    for (const item of view.items) {
      const id = item.sessionId ?? item.id
      if (id !== undefined && item.workspaceId !== undefined) map.set(id, item.workspaceId)
    }
  } catch { /* no session list: every row stays unknown, which is honest. */ }
  return map
}