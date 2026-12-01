/**
 * The iteration contract without a host: ordering, linking, message targeting and create validation.
 *
 * These are the promises the workbench depends on, so they are tested where they are decided rather than through a route.
 */
import { expect, it } from 'vitest'
import {
  groupByProject, latestOf, messageTarget, normalizeDraft, orderGroups, startsCollapsed, taskSessionLink,
  type IterationGroup, type IterationTask,
} from '../src/app/task-iteration.ts'

const task = (overrides: Partial<IterationTask> = {}): IterationTask => ({
  id: 'manual:1', identifier: 'T-1', title: 'one', status: 'todo', origin: 'manual',
  updatedAt: '2026-12-01T00:00:00.000Z', ...overrides,
})
const group = (key: string, latestAt: string): IterationGroup =>
  ({ id: key.toLowerCase(), key, name: key, latestAt, tasks: [task()] })

it('pins the Router group first, then orders by most recent activity so an unused board sinks', () => {
  const ordered = orderGroups([
    group('ARK', '2026-11-01T00:00:00.000Z'),
    group('ROUTER', '2026-11-02T00:00:00.000Z'),
    group('KALIFOR', '2026-12-01T09:00:00.000Z'),
    group('CTFA', '2026-11-20T00:00:00.000Z'),
  ])
  expect(ordered.map(item => item.key)).toEqual(['ROUTER', 'KALIFOR', 'CTFA', 'ARK'])
})

it('keeps a deterministic order when two groups share a timestamp, and does not mutate the input', () => {
  const input = [group('B', '2026-12-01T00:00:00.000Z'), group('A', '2026-12-01T00:00:00.000Z')]
  const snapshot = input.map(item => item.key)
  expect(orderGroups(input).map(item => item.key)).toEqual(['A', 'B'])
  expect(input.map(item => item.key)).toEqual(snapshot)
})

it('sorts a group with no timestamps last, and reads the newest row per group', () => {
  expect(orderGroups([group('NONE', ''), group('OLD', '2020-01-01T00:00:00.000Z')]).map(item => item.key))
    .toEqual(['OLD', 'NONE'])
  expect(latestOf([
    { updatedAt: '2026-01-01T00:00:00.000Z' }, { updatedAt: '2026-06-01T00:00:00.000Z' }, { updatedAt: 'nonsense' },
  ])).toBe('2026-06-01T00:00:00.000Z')
  expect(latestOf([])).toBe('')
})

it('links a task to its conversation and refuses to message a task that has none', () => {
  expect(taskSessionLink('session-abc')).toBe('dsh://session/session-abc')
  expect(messageTarget(task({ sessionId: 'session-abc' }))).toEqual({ ok: true, sessionId: 'session-abc' })
  expect(messageTarget(task())).toEqual({ ok: false, reason: 'noSession' })
  expect(messageTarget(task({ sessionId: '' }))).toEqual({ ok: false, reason: 'noSession' })
})

it('normalizes a create request: trims, defaults the status, refuses an empty or overlong title', () => {
  expect(normalizeDraft({ title: '  ship it  ' })).toEqual({ ok: true, title: 'ship it', status: 'todo' })
  expect(normalizeDraft({ title: 'x', status: 'backlog' })).toEqual({ ok: true, title: 'x', status: 'backlog' })
  expect(normalizeDraft({ title: 'x', status: '  ' })).toEqual({ ok: true, title: 'x', status: 'todo' })
  expect(normalizeDraft({ title: '   ' })).toEqual({ ok: false, reason: 'emptyTitle' })
  expect(normalizeDraft({ title: 'x'.repeat(201) })).toEqual({ ok: false, reason: 'tooLong' })
})

it('groups by project, not by workspace: a project row lands under that project, an unbound row under Router', () => {
  const groups = groupByProject([
    task({ id: 'worker:a', projectId: 'p-ark', projectKey: 'ARK', projectName: 'ark', updatedAt: '2026-11-01T00:00:00.000Z' }),
    task({ id: 'worker:b', projectId: 'p-kal', projectKey: 'KALIFOR', projectName: 'kali', updatedAt: '2026-12-01T09:00:00.000Z' }),
    task({ id: 'manual:c', updatedAt: '2026-11-20T00:00:00.000Z' }),
  ])
  // Router's own work is pinned first even though its newest row is older than KALIFOR's.
  expect(groups.map(item => item.id)).toEqual(['router', 'project:p-kal', 'project:p-ark'])
  expect(groups[0]!.tasks.map(row => row.id)).toEqual(['manual:c'])
  expect(groups[1]!.key).toBe('KALIFOR')
  expect(groups[2]!.tasks.map(row => row.id)).toEqual(['worker:a'])
  // Two rows of one project never split into two groups, and an id-only project still gets a heading.
  const same = groupByProject([task({ id: 'x1', projectId: 'p-1' }), task({ id: 'x2', projectId: 'p-1' })])
  expect(same).toHaveLength(1)
  expect(same[0]!.key).toBe('p-1'.slice(0, 8))
})

it('folds project groups by default and leaves the Router group open', () => {
  expect(startsCollapsed({ id: 'router' })).toBe(false)
  expect(startsCollapsed({ id: 'project:p-ark' })).toBe(true)
})