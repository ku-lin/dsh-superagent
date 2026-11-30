/** Fetch the host-owned Workspace used by Router conversations. */
export async function loadRouterWorkspace(): Promise<{ id: string; path: string }> {
  const response = await fetch('/orchestrator/api/router-workspace', {
    credentials: 'omit', headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`router-workspace ${response.status}`)
  return await response.json() as { id: string; path: string }
}
