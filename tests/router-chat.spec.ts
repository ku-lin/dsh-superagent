import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { Store } from '../src/app/store.ts'
import { RouterChat } from '../src/app/router-chat.ts'
import { StreamHub } from '../src/app/stream.ts'

let root: string, store: Store, chat: RouterChat, hub: StreamHub
const session = 'session-test'
const row = () => chat.list(session, 1)[0]!
const admit = (paused = false) => chat.admit(session, 'request', 'message', 'hello', paused, () => {})
const input = { id: 'message', source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text: 'hello' }] }
const start = [
  { type: 'agent/inbox/spliced', seq: 10, data: { inserted: [input] } },
  { type: 'turn/start', seq: 11, data: { turn: 3 } },
  { type: 'user/message', seq: 12, data: input },
]
const reply = { type: 'assistant/message', seq: 13, data: { turn: 3, message: { content: [{ type: 'text', text: 'answer' }] } } }
const end = (kind: string) => ({ type: 'turn/end', seq: 14, data: { turn: 3, reason: { kind } } })
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'router-chat-'))
  store = new Store(join(root, 'test.sqlite')); hub = new StreamHub(); chat = new RouterChat(store, hub)
})
afterEach(() => { store.close(); rmSync(root, { recursive: true }) })

it('publishes only committed admissions and deduplicates across retries and conflicts', () => {
  expect(() => chat.admit(session, 'request', 'message', 'hello', false, () => { throw Error('rollback') })).toThrow('rollback')
  expect(hub.revision('chat')).toBe(0); expect(chat.list(session, 1)).toEqual([])
  const enqueue = vi.fn()
  const accepted = admit(true)
  expect(accepted?.status).toBe('paused')
  expect(chat.admit(session, 'request', 'message', 'hello', true, enqueue)).toEqual(accepted)
  expect(chat.admit(session, 'request', 'message', 'other', true, enqueue)).toBeUndefined()
  expect(enqueue).not.toHaveBeenCalled(); expect(hub.revision('chat')).toBe(1)
  chat.paused(session, false); expect(row().status).toBe('accepted')
  chat.retrying(input.id); expect(row().status).toBe('recovering')
  chat.observe(session, start[0]!); expect(row().status).toBe('waiting')
  chat.discarded(input.id); expect(row().status).toBe('failed')
})

it('requires the admitted ID and a completed turn, ignoring unrelated relay output and stale replay', () => {
  admit(); chat.observe(session, start[0]!)
  chat.observe(session, { type: 'user/message', seq: 1, data: { ...input, id: 'stall' } })
  chat.responding(session); chat.observe(session, reply); chat.observe(session, end('completed'))
  expect(row()).toMatchObject({ status: 'waiting', consumedSeq: null, answeredSeq: null })
  for (const event of start) chat.observe(session, event)
  expect(row()).toMatchObject({ status: 'read', inboxSeq: 10, consumedSeq: 12 })
  chat.responding(session); expect(row().status).toBe('responding')
  chat.observe(session, reply); expect(row().answeredSeq).toBeNull()
  chat.observe(session, end('completed')); const done = row()
  expect(done).toMatchObject({ status: 'answered', turn: 3, answeredSeq: 13, answer: 'answer' })
  chat.replay(session, start); expect(row()).toEqual(done)
})

it('does not backfill native history, but tracks a new native RPC from inbox through commit', () => {
  const native = { ...input, source: { kind: 'user', rpcId: 'rpc-id' } }
  chat.replay(session, [{ type: 'user/message', seq: 2, data: native }]); expect(chat.list(session, 10)).toEqual([])
  chat.observe(session, { type: 'agent/inbox/spliced', seq: 10, data: { inserted: [native] } })
  expect(row()).toMatchObject({ requestId: `native:${session}:rpc-id`, origin: 'native', status: 'waiting' })
  chat.observe(session, start[1]!); chat.observe(session, { type: 'user/message', seq: 12, data: native })
  chat.observe(session, reply); chat.observe(session, end('completed')); expect(row().status).toBe('answered')
})

it('reconciles open and interrupted turns without inventing an answer or resending', () => {
  admit(); chat.replay(session, start); expect(row().status).toBe('recovering')
  chat.replay(session, [...start, reply, end('interrupted')]); expect(row().answeredSeq).toBeNull()
  chat.replay(session, [...start, reply, end('completed')]); expect(row().answeredSeq).toBe(13)
})

it('never treats text alongside a tool call or an aborted answer as final', () => {
  admit(); for (const event of start) chat.observe(session, event)
  chat.observe(session, { ...reply, data: { turn: 3, content: [{ type: 'text', text: 'progress' }, { type: 'tool-call' }] } })
  chat.observe(session, end('completed')); expect(row()).toMatchObject({ status: 'failed', answer: null, answeredSeq: null })
})
