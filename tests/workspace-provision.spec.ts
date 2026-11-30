/**
 * Provisioning against a real git repository in a temporary directory.
 *
 * `gh` is a stub because this test must not touch GitHub, and the one thing worth proving about it is
 * the contract that matters: the clone is asked for the configured repository at the exact directory,
 * and the result is verified as a working tree rather than trusted. Everything after that is real git.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ensureWorkspace, ensureWorktree, type ProvisionHost } from '../src/app/workspace-provision.ts'

const roots: string[] = []
function root(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), `dsh-provision-${name}-`))
  roots.push(directory)
  return directory
}
afterAll(() => { for (const directory of roots) { /* The OS cleans its temporary directory; nothing here holds a handle. */ } })

const git = (args: string[], cwd: string): void => { execFileSync('git', args, { cwd, stdio: 'ignore' }) }

/** A repository with one commit on `main`, which is what a clone of a real repository looks like to this module. */
function repository(name: string): string {
  const directory = root(name)
  git(['init', '-b', 'main'], directory)
  git(['config', 'user.email', 'agent@example.test'], directory)
  git(['config', 'user.name', 'Agent'], directory)
  writeFileSync(join(directory, 'README.md'), `# ${name}\n`)
  git(['add', '.'], directory)
  git(['commit', '-m', 'initial'], directory)
  return directory
}

function host(options: { repository?: string; cloneFrom?: string; created?: string[] } = {}): ProvisionHost & { created: string[] } {
  const created = options.created ?? []
  return {
    commands: {
      gh: async args => {
        // Only `github repo clone <owner/name> <dir>` is expected; the clone source stands in for GitHub.
        if (args[0] !== 'repo' || args[1] !== 'clone') throw new Error(`unexpected gh call: ${args.join(' ')}`)
        expect(args[2]).toBe(options.repository ?? 'acme/widgets')
        execFileSync('git', ['clone', options.cloneFrom ?? args[2]!, args[3]!], { stdio: 'ignore' })
        return ''
      },
      // stderr is dropped on purpose: probing a plain directory is an expected miss, and its `fatal:` line is noise.
      git: async (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
    },
    registry: {
      list: () => [],
      create: async (path: string) => { created.push(path); return { id: `workspace-${created.length}`, path } },
    },
    repository: () => options.repository ?? 'acme/widgets',
    created,
  }
}

describe('ensureWorkspace', () => {
  it('registers an existing checkout without creating it', async () => {
    const checkout = repository('existing')
    const provision = host()
    const result = await ensureWorkspace(provision, checkout)
    expect(result).toMatchObject({ path: resolve(checkout), created: false })
    expect(provision.created).toEqual([resolve(checkout)])
  })

  it('refuses a directory that is not a working tree instead of using it', async () => {
    const plain = root('plain')
    writeFileSync(join(plain, 'notes.txt'), 'not a repository\n')
    await expect(ensureWorkspace(host(), plain)).rejects.toThrow(/not a git working tree/)
  })

  it('clones the configured repository into a missing directory and verifies the result', async () => {
    const source = repository('source')
    const destination = join(root('clone-target'), 'acme', 'widgets')
    const result = await ensureWorkspace(host({ cloneFrom: source }), destination)
    expect(result).toMatchObject({ path: resolve(destination), created: true })
    expect(existsSync(join(destination, 'README.md'))).toBe(true)
  })

  it('refuses a relative directory', async () => {
    await expect(ensureWorkspace(host(), 'relative/path')).rejects.toThrow(/absolute/)
  })
})

describe('ensureWorktree', () => {
  it('creates an independent worktree on its own branch and leaves an existing directory alone', async () => {
    const workspace = repository('workspace')
    const provision = host()
    const first = join(root('tickets'), 'ticket-a')
    const second = join(root('tickets'), 'ticket-b')

    expect(await ensureWorktree(provision, { workspace, directory: first, branch: 'dsh/ticket-a' })).toBe(true)
    expect(readFileSync(join(first, 'README.md'), 'utf8')).toContain('workspace')
    // The Workspace itself is not on that branch, so the tree really is a separate checkout.
    expect(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim()).toBe('main')
    expect(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: first, encoding: 'utf8' }).trim()).toBe('dsh/ticket-a')

    writeFileSync(join(first, 'README.md'), 'changed by ticket a\n')
    expect(await ensureWorktree(provision, { workspace, directory: second, branch: 'dsh/ticket-b' })).toBe(true)
    expect(readFileSync(join(second, 'README.md'), 'utf8')).toContain('workspace')
    // One worktree's edit does not reach another's file, which is the property the region guard builds on.
    expect(readFileSync(join(first, 'README.md'), 'utf8')).toContain('ticket a')

    // A resumed launch finds the directory and does not run a second `worktree add`.
    expect(await ensureWorktree(provision, { workspace, directory: first, branch: 'dsh/ticket-a' })).toBe(false)
  })

  it('does nothing when the Workspace is not a git working tree', async () => {
    expect(await ensureWorktree(host(), { workspace: root('not-a-repo'), directory: join(root('t2'), 'ticket'), branch: 'dsh/x' })).toBe(false)
  })

  it('recovers a worktree whose directory was removed, reusing the branch the first attempt left', async () => {
    // The failure this covers is a launch that failed after `worktree add` created the branch: the next attempt finds
    // the branch taken and the directory gone. `prune` forgets the removed tree, and checking the branch out is the
    // only step left — creating it again would report "branch already exists" and fail a recoverable ticket.
    const workspace = repository('retry')
    const provision = host()
    const directory = join(root('t3'), 'ticket')
    expect(await ensureWorktree(provision, { workspace, directory, branch: 'dsh/retry' })).toBe(true)
    rmSync(directory, { recursive: true, force: true })
    expect(await ensureWorktree(provision, { workspace, directory, branch: 'dsh/retry' })).toBe(true)
    expect(readFileSync(join(directory, 'README.md'), 'utf8')).toContain('retry')
    expect(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim()).toBe('dsh/retry')
  })
})