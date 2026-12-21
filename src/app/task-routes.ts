/**
 * The workbench's write/lookup contracts: create a task, add a message to it, and open its conversation.
 *
 * Request bodies and response shapes are stated here, apart from the HTTP wiring, for the same reason the ordering is:
 * this is what a caller may rely on, and it can be tested without a host. Nothing here touches a store or a Session —
 * `parse*` decides whether a body is acceptable, and `taskDetailOf` projects a row into the answer `GET tasks/:id` gives.
 *
 * Style follows the frontend reference (`S:\share\dsh_work_place\ui`): exported types with a comment per field, one
 * decision per function, and view objects a component maps over instead of branching on.
 */
import { messageTarget, taskSessionLink, type IterationTask } from './task-iteration.ts'

/** Longest message a person may add to a task; the same ceiling the Router's own messages use. */
export const TASK_MESSAGE_MAX = 8000
/** Longest task title accepted on create. */
export const TASK_TITLE_MAX = 200

/** `POST tasks` body: what the person typed. Everything else the Router decides. */
export interface TaskCreateBody {
  /** The line shown on the board. Trimmed; required. */
  readonly title: string
  /** Optional starting status; `todo` when omitted, because a new task has not started. */
  readonly status?: string
  /**
   * Optional project to file the task under, as `managed_router.project_id`. Omitted means the Router's own group.
   * A project, not a Workspace: the board folds by project.
   */
  readonly projectId?: string
}

/** `POST tasks/:id/message` body: text added to the task's conversation. */
export type MessageMode = 'queue' | 'steer' | 'interrupt'
export interface TaskMessageBody {
  readonly mode?: MessageMode
  readonly sessionId?: string
  /** What to say, in the conversation's own language. */
  readonly text: string
}

/** `POST tasks` answer: the row that now exists. */
export interface TaskCreatedView {
  /** Stable id, `manual:<uuid>`. */
  readonly id: string
  /** Short handle shown beside the title. */
  readonly identifier: string
  /** The title as stored (trimmed). */
  readonly title: string
  /** The status the row started in. */
  readonly status: string
}

/** `POST tasks/:id/message` answer: whether the message was handed over, and to which conversation. */
export interface TaskMessageView {
  /** The task the message was added to. */
  readonly id: string
  /** The conversation it was delivered to. */
  readonly sessionId: string
  readonly delivery: 'queued' | 'steer' | 'interrupt'
}

/**
 * `GET tasks/:id` answer: enough to render one row and to open its conversation, never a bare id to copy.
 *
 * `link` is present exactly when the row has a conversation, so a caller can navigate without assembling a URL and can
 * tell "nothing to open" from "failed to open".
 */
export interface TaskDetailView {
  /** Stable id. */
  readonly id: string
  /** Short handle. */
  readonly identifier: string
  /** The line a person reads. */
  readonly title: string
  /** The board's status verbatim. */
  readonly status: string
  /** Where the row came from. */
  readonly origin: IterationTask['origin']
  /** When the row was first recorded, when the board knows it. */
  readonly createdAt?: string
  /** Last change, ISO 8601. */
  readonly updatedAt: string
  /** The project it is filed under, when it names one. */
  readonly projectId?: string
  /** The conversation it was published to, when it has one. */
  readonly sessionId?: string
  /** Deep link that opens that conversation; absent when the row has none. */
  readonly link?: string
}

/** Why a create body was refused, as a machine-readable code the route turns into a status. */
export type CreateRefusal = 'notObject' | 'emptyTitle' | 'tooLong' | 'badStatus' | 'badProject'
/** Why a message body was refused. */
export type MessageRefusal = 'notObject' | 'emptyText' | 'tooLong' | 'badMode' | 'badTarget'

/** The sentence a create refusal becomes, so the route and the panel say the same thing. */
export const CREATE_REFUSALS: Readonly<Record<CreateRefusal, string>> = {
  notObject: 'A task is an object with a title',
  emptyTitle: 'A task needs a title',
  tooLong: `A task title may not exceed ${TASK_TITLE_MAX} characters`,
  badStatus: 'A task status must be text',
  badProject: 'A task project must be text',
}

/** The sentence a message refusal becomes. */
export const MESSAGE_REFUSALS: Readonly<Record<MessageRefusal, string>> = {
  notObject: 'A message is an object with text',
  emptyText: 'A message needs text',
  badMode: 'Expected queue, steer or interrupt',
  badTarget: 'In-turn controls require the exact sessionId',
  tooLong: `A message may not exceed ${TASK_MESSAGE_MAX} characters`,
}

/**
 * Validate a `POST tasks` body.
 * @param raw - the parsed JSON body, of unknown shape.
 * @returns the accepted values, or the refusal code.
 */
export function parseCreateBody(raw: unknown):
{ ok: true; title: string; status: string; projectId?: string } | { ok: false; reason: CreateRefusal } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'notObject' }
  const body = raw as Record<string, unknown>
  if (typeof body.title !== 'string') return { ok: false, reason: 'emptyTitle' }
  const title = body.title.trim()
  if (title === '') return { ok: false, reason: 'emptyTitle' }
  if (title.length > TASK_TITLE_MAX) return { ok: false, reason: 'tooLong' }
  if (body.status !== undefined && typeof body.status !== 'string') return { ok: false, reason: 'badStatus' }
  if (body.projectId !== undefined && typeof body.projectId !== 'string') return { ok: false, reason: 'badProject' }
  const status = (typeof body.status === 'string' ? body.status.trim() : '') || 'todo'
  const project = typeof body.projectId === 'string' ? body.projectId.trim() : ''
  return { ok: true, title, status, ...project === '' ? {} : { projectId: project } }
}

/**
 * Validate a `POST tasks/:id/message` body.
 * @param raw - the parsed JSON body, of unknown shape.
 * @returns the accepted text, or the refusal code.
 */
export function parseMessageBody(raw: unknown): ({ ok: true } & TaskMessageBody) | { ok: false; reason: MessageRefusal } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'notObject' }
  const body = raw as Record<string, unknown>
  if (typeof body.text !== 'string') return { ok: false, reason: 'emptyText' }
  const text = body.text.trim()
  if (text === '') return { ok: false, reason: 'emptyText' }
  if (text.length > TASK_MESSAGE_MAX) return { ok: false, reason: 'tooLong' }
  const { mode, sessionId } = body
  if (mode !== undefined && mode !== 'queue' && mode !== 'steer' && mode !== 'interrupt') return { ok: false, reason: 'badMode' }
  if ((sessionId !== undefined || mode === 'steer' || mode === 'interrupt') && (typeof sessionId !== 'string' || !sessionId.trim()))
    return { ok: false, reason: 'badTarget' }
  return { ok: true, text, ...(mode && { mode }), ...(typeof sessionId === 'string' && { sessionId }) }
}

/**
 * Project a row into the `GET tasks/:id` answer.
 * @param task - the stored row.
 * @returns the view, with `link` only when a conversation exists.
 */
export function taskDetailOf(task: IterationTask): TaskDetailView {
  const target = messageTarget(task)
  return {
    id: task.id, identifier: task.identifier, title: task.title, status: task.status, origin: task.origin,
    updatedAt: task.updatedAt,
    ...task.createdAt === undefined ? {} : { createdAt: task.createdAt },
    ...task.projectId === undefined ? {} : { projectId: task.projectId },
    ...target.ok ? { sessionId: target.sessionId, link: taskSessionLink(target.sessionId) } : {},
  }
}

/**
 * Whether a message can be delivered for this row, as the route needs it.
 * @param task - the row named by the path.
 * @returns the Session to deliver to, or `noSession` so the route answers 409 rather than pretending.
 */
export const messageTargetOf = messageTarget
