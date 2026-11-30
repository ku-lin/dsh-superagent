/**
 * GitHub-backed Workspace provisioning.
 *
 * The plugin already verifies one GitHub account at setup (with push access to the configured
 * repository). This module turns that account into the two directories the coordination model needs:
 * the Workspace itself, cloned once, and one git worktree per ticket inside it.
 *
 * Why it is worth having as code rather than a `prepare` shell command an operator writes: the
 * worktree is what makes two workers' writes comparable (`regions.ts` maps a write inside a worktree
 * onto the same relative path in the Workspace), so the clone and the worktree have to agree on which
 * repository they are. A hand-written command can point them at different checkouts and the guard
 * then protects nothing while still reporting that it does.
 *
 * Both operations are idempotent and are called on every launch: an existing Workspace is only
 * verified, and an existing ticket directory is left exactly as the operator's own `prepare` command
 * left it. Nothing here runs when `execution.workspace` is empty, which keeps every installation that
 * never configured one on the old per-ticket directory behaviour.
 */
import { mkdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'

/** The two commands provisioning needs, as the deployment's configured accounts run them. */
export interface ProvisionCommands {
  /** The deployment's GitHub CLI, authenticated as the agent account. */
  gh(args: string[]): Promise<string>
  git(args: string[], cwd: string): Promise<string>
}

/** The part of the DSH Workspace registry this module uses. `list` is synchronous in the host. */
export interface ProvisionRegistry {
  list(): readonly { readonly id: string; readonly path?: string }[]
  create(path: string, title?: string): Promise<{ readonly id: string; readonly path?: string }>
}

export interface ProvisionHost {
  readonly commands: ProvisionCommands
  readonly registry: ProvisionRegistry
  /** `owner/name` of the repository to clone; read at call time so a deployment still resolving answers when it is ready. */
  repository(): string
}

export interface ProvisionedWorkspace {
  readonly path: string
  readonly workspaceId: string
  /** Whether this call created the directory, as opposed to verifying one that was already there. */
  readonly created: boolean
}

export interface WorktreeRequest {
  /** The Workspace the repository is checked out in. */
  readonly workspace: string
  /** The ticket's directory; it must not exist yet for a worktree to be created. */
  readonly directory: string
  /** The branch to create for this ticket, such as `dsh/fix-plan-color-abc123`. */
  readonly branch: string
  /** What the branch starts from; the Workspace's current branch by default. */
  readonly base?: string
}

async function directoryExists(directory: string): Promise<boolean> {
  try { return (await stat(directory)).isDirectory() } catch { return false }
}

async function isWorkTree(host: ProvisionHost, directory: string): Promise<boolean> {
  try { return (await host.commands.git(['rev-parse', '--is-inside-work-tree'], directory)).trim() === 'true' }
  catch { return false }
}

/**
 * Verify or create the Workspace directory and register it with DSH.
 *
 * A directory this plugin did not create is used as it is, but only after proving it is a git working
 * tree: cloning over a checkout or treating an arbitrary directory as a repository would make every
 * worktree below it fail later, at the first launch, with a message that does not name the real cause.
 */
export async function ensureWorkspace(host: ProvisionHost, directory: string): Promise<ProvisionedWorkspace> {
  if (!isAbsolute(directory)) throw new Error(`A Workspace directory must be absolute: ${directory}`)
  const path = resolve(directory)
  const existed = await directoryExists(path)
  if (existed) {
    if (!await isWorkTree(host, path)) {
      throw new Error(`${path} exists but is not a git working tree; point execution.workspace at an empty directory or at a checkout of ${host.repository() || 'the repository'}`)
    }
  } else {
    const repository = host.repository()
    if (!repository) throw new Error('No GitHub repository is configured, so there is nothing to create the Workspace from')
    await mkdir(dirname(path), { recursive: true })
    await host.commands.gh(['repo', 'clone', repository, path])
    if (!await isWorkTree(host, path)) throw new Error(`gh repo clone reported success but ${path} is not a git working tree`)
  }
  const listed = host.registry.list()
  const existing = listed.find(item => item.path !== undefined && resolve(item.path) === path)
  const workspace = existing ?? await host.registry.create(path)
  return { path, workspaceId: workspace.id, created: !existed }
}

/**
 * Create the ticket's worktree, or report that there was nothing to do.
 *
 * `false` covers the two legitimate no-ops: the ticket directory already exists (an operator's own
 * preparation, or a resumed launch), and a Workspace that is not a git working tree (provisioning was
 * not asked for). A refused `git worktree add` propagates: a ticket that cannot get its own tree must
 * not run in a directory that happens to exist.
 */
export async function ensureWorktree(host: ProvisionHost, request: WorktreeRequest): Promise<boolean> {
  const workspace = resolve(request.workspace)
  const directory = resolve(request.directory)
  if (await directoryExists(directory)) return false
  if (!await isWorkTree(host, workspace)) return false
  const branch = request.branch.trim()
  if (branch === '') throw new Error('A ticket worktree needs a branch name')
  await mkdir(dirname(directory), { recursive: true })
  // A directory removed by hand leaves its worktree registered; `prune` forgets those entries and is a no-op otherwise.
  await host.commands.git(['worktree', 'prune'], workspace).catch(() => { /* Not fatal: the add below reports the real problem. */ })
  const base = request.base?.trim() || (await host.commands.git(['rev-parse', '--abbrev-ref', 'HEAD'], workspace)).trim() || 'HEAD'
  // A retry after a launch that failed later in the same preparation finds the branch the first attempt created and
  // the tree it never finished. Asking git which case this is beats parsing an error message, which a host may not
  // even include in the diagnostic.
  const branchExists = await host.commands.git(['rev-parse', '--verify', `refs/heads/${branch}`], workspace).then(() => true, () => false)
  if (branchExists) await host.commands.git(['worktree', 'add', directory, branch], workspace)
  else await host.commands.git(['worktree', 'add', '-b', branch, directory, base], workspace)
  return true
}