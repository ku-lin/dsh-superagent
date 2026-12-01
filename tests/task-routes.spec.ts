/** The workbench's write/lookup contracts, tested without a host. */
import { expect, it } from 'vitest'
import {
  TASK_MESSAGE_MAX, TASK_TITLE_MAX, parseCreateBody, parseMessageBody, taskDetailOf, messageTargetOf,
} from '../src/app/task-routes.ts'
import type { IterationTask } from '../src/app/task-iteration.ts'

const task = (overrides: Partial<IterationTask> = {}): IterationTask => ({
  id: 'worker:abc', identifier: 'T-ABC', title: 'published', status: 'in_progress', origin: 'worker',
  updatedAt: '2026-12-01T00:00:00.000Z', ...overrides,
})

it('accepts a create body, trims the title, defaults the status and keeps an optional project', () => {
  expect(parseCreateBody({ title: '  write tests  ' })).toEqual({ ok: true, title: 'write tests', status: 'todo' })
  expect(parseCreateBody({ title: 'x', status: ' backlog ' })).toEqual({ ok: true, title: 'x', status: 'backlog' })
  expect(parseCreateBody({ title: 'x', projectId: 'project-eabf' }))
    .toEqual({ ok: true, title: 'x', status: 'todo', projectId: 'project-eabf' })
  // An empty project is the Router's own group, not a group named "".
  expect(parseCreateBody({ title: 'x', projectId: '   ' })).toEqual({ ok: true, title: 'x', status: 'todo' })
})

it('refuses a create body that is not an object, has no usable title, or names the wrong types', () => {
  expect(parseCreateBody(null)).toEqual({ ok: false, reason: 'notObject' })
  expect(parseCreateBody([])).toEqual({ ok: false, reason: 'notObject' })
  expect(parseCreateBody({})).toEqual({ ok: false, reason: 'emptyTitle' })
  expect(parseCreateBody({ title: '   ' })).toEqual({ ok: false, reason: 'emptyTitle' })
  expect(parseCreateBody({ title: 42 })).toEqual({ ok: false, reason: 'emptyTitle' })
  expect(parseCreateBody({ title: 'x'.repeat(TASK_TITLE_MAX + 1) })).toEqual({ ok: false, reason: 'tooLong' })
  expect(parseCreateBody({ title: 'x', status: 1 })).toEqual({ ok: false, reason: 'badStatus' })
  expect(parseCreateBody({ title: 'x', projectId: 1 })).toEqual({ ok: false, reason: 'badProject' })
})

it('accepts and refuses a message body by the same rules', () => {
  expect(parseMessageBody({ text: '  please retry  ' })).toEqual({ ok: true, text: 'please retry' })
  expect(parseMessageBody({ text: '' })).toEqual({ ok: false, reason: 'emptyText' })
  expect(parseMessageBody({ text: '   ' })).toEqual({ ok: false, reason: 'emptyText' })
  expect(parseMessageBody({ text: 7 })).toEqual({ ok: false, reason: 'emptyText' })
  expect(parseMessageBody({ text: 'x'.repeat(TASK_MESSAGE_MAX + 1) })).toEqual({ ok: false, reason: 'tooLong' })
  expect(parseMessageBody('nope')).toEqual({ ok: false, reason: 'notObject' })
})

it('projects a detail view with a deep link only when the row has a conversation', () => {
  const withSession = taskDetailOf(task({ sessionId: 'session-1', projectId: 'p-1' }))
  expect(withSession).toMatchObject({ id: 'worker:abc', identifier: 'T-ABC', status: 'in_progress',
    origin: 'worker', projectId: 'p-1', sessionId: 'session-1', link: 'dsh://session/session-1' })
  const withoutSession = taskDetailOf(task())
  expect(withoutSession.link).toBeUndefined()
  expect(withoutSession.sessionId).toBeUndefined()
  expect(withoutSession.projectId).toBeUndefined()
})

it('tells the route which Session to deliver to, or that there is none', () => {
  expect(messageTargetOf(task({ sessionId: 'session-1' }))).toEqual({ ok: true, sessionId: 'session-1' })
  expect(messageTargetOf(task())).toEqual({ ok: false, reason: 'noSession' })
})