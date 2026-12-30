import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/app/store.ts'
import { RouterChat, spokeByHuman } from '../src/app/router-chat.ts'
import { StreamHub } from '../src/app/stream.ts'
import { startRuntime } from './fixtures/host.ts'

const session = 'session-lifecycle'
let root: string, store: Store, hub: StreamHub, chat: RouterChat
const input = (id: string, form: string) => ({ id, source: { kind: 'dsh-superagent', form }, content: [{ type: 'text', text: 'hello' }] })
const start = (id: string) => [
  { type: 'agent/inbox/spliced', seq: 10, data: { inserted: [input(id, 'human')] } },
  { type: 'turn/start', seq: 11, data: { turn: 3 } },
  { type: 'user/message', seq: 12, data: input(id, 'human') },
]
const reply = { type: 'assistant/message', seq: 13, data: { turn: 3, message: { content: [{ type: 'text', text: 'answer' }] } } }
const end = { type: 'turn/end', seq: 14, data: { turn: 3, reason: { kind: 'completed' } } }
/** Every `router-message` frame the hub was asked to publish, in order. */
const frames = (): Array<Record<string, unknown>> => vi.mocked(hub.publish).mock.calls
  .filter(([topic]) => topic === 'router-message').map(([, , , message]) => message as unknown as Record<string, unknown>)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'router-message-'))
  store = new Store(join(root, 'test.sqlite')); hub = new StreamHub(); chat = new RouterChat(store, hub)
  vi.spyOn(hub, 'publish')
})
afterEach(() => { vi.restoreAllMocks(); store.close(); rmSync(root, { recursive: true }) })

describe('router message lifecycle', () => {
  it('admits one requestId exactly once across ten retries and reports every repeat as a replay', () => {
    const enqueue = vi.fn()
    const first = chat.admitDetailed(session, 'req', 'msg', 'hello', false, enqueue, undefined, 'human')
    expect(first).toMatchObject({ replayed: false, row: { status: 'accepted', origin: 'panel', source: 'human' } })
    for (let attempt = 0; attempt < 9; attempt++) {
      expect(chat.admitDetailed(session, 'req', 'msg', 'hello', false, enqueue, undefined, 'human'))
        .toMatchObject({ replayed: true, row: { requestId: 'req', messageId: 'msg' } })
    }
    // The delivery was enqueued once, and the store holds exactly one row for the ten calls.
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(chat.list(session, 10)).toHaveLength(1)
    // A different body or session under the same requestId is a conflict, not a second admission.
    expect(chat.admitDetailed(session, 'req', 'msg', 'different', false, enqueue, undefined, 'human')).toBeUndefined()
    expect(chat.admitDetailed('other-session', 'req', 'msg', 'hello', false, enqueue, undefined, 'human')).toBeUndefined()
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(chat.list(session, 10)).toHaveLength(1)
  })

  it('walks every stage with the event sequence behind it and rebuilds after a reconnect', () => {
    chat.admit(session, 'req', 'msg', 'hello', false, vi.fn(), undefined, 'human')
    chat.observe(session, start('msg')[0]!)
    expect(chat.list(session, 10)[0]).toMatchObject({ status: 'waiting', source: 'human',
      receivedSeq: expect.any(Number), inboxSeq: 10, consumedSeq: null, answeredSeq: null })
    for (const event of start('msg')) chat.observe(session, event)
    expect(chat.list(session, 10)[0]).toMatchObject({ status: 'read', inboxSeq: 10, consumedSeq: 12 })
    chat.responding(session)
    expect(chat.list(session, 10)[0]!.status).toBe('responding')
    chat.observe(session, reply)
    chat.observe(session, end)
    expect(chat.list(session, 10)[0]).toMatchObject({ status: 'answered', answeredSeq: 13, answer: 'answer' })
    // The stream saw the same five stages in order, each frame carrying the sequences behind it.
    expect(frames().map(frame => frame.stage)).toEqual(['accepted', 'waiting', 'read', 'responding', 'answered'])
    expect(frames().at(-1)).toMatchObject({ inboxSeq: 10, consumedSeq: 12, answeredSeq: 13, source: 'human', stage: 'answered' })
    // A panel that reconnects rebuilds the row from durable receipts alone, including by requestId.
    const reconnected = new RouterChat(store, new StreamHub())
    expect(reconnected.list(session, 10)).toEqual(chat.list(session, 10))
    expect(reconnected.list(session, 10, 'req')[0]).toMatchObject({ status: 'answered', answeredSeq: 13 })
  })

  it('never shows a background relay or a notice as a person, while trusting a human marker or an admission', () => {
    const admitted = (id: string): boolean => id === 'panel-msg'
    expect(spokeByHuman({ data: { id: 'u', source: { kind: 'user' } } }, admitted)).toBe(true)
    expect(spokeByHuman({ data: { id: 'h', source: { kind: 'dsh-superagent', form: 'human' } } }, admitted)).toBe(true)
    expect(spokeByHuman({ data: { id: 'r', source: { kind: 'dsh-superagent', form: 'relay' } } }, admitted)).toBe(false)
    expect(spokeByHuman({ data: { id: 'n', source: { kind: 'dsh-superagent', form: 'notice' } } }, admitted)).toBe(false)
    // A message the panel admitted before the human marker existed is still that person's words; an unrelated relay is not.
    expect(spokeByHuman({ data: { id: 'panel-msg', source: { kind: 'dsh-superagent', form: 'relay' } } }, admitted)).toBe(true)
    expect(spokeByHuman({ data: { id: 'other', source: { kind: 'dsh-superagent', form: 'relay' } } }, admitted)).toBe(false)
    expect(spokeByHuman({ data: { id: 'x', source: { kind: 'atlas' } } }, admitted)).toBe(false)
    // A relay committed into the conversation without an admission never becomes a person's row.
    chat.observe(session, { type: 'user/message', seq: 3, data: input('relay-msg', 'relay') })
    expect(chat.list(session, 10)).toEqual([])
  })

  it('filters mixed Router history through GET, keeping the real POST identity but not an identical background relay', async () => {
    const host = await startRuntime()
    try {
      const sent = await host.api('POST', 'router-chat', { text: 'same body', requestId: 'human-1' })
      expect(sent.status).toBe(200)
      await host.runtime.idle()
      const human = host.agents.get(host.runtime.masterId)!.inbox.nextTurn.find(item => item.id === sent.body.messageId)!
      expect(human.source).toMatchObject({ kind: 'dsh-superagent', form: 'human' })
      const events = [human, { ...human, id: 'background', source: { kind: 'dsh-superagent', form: 'relay' } },
        { ...human, id: 'notice', source: { kind: 'dsh-superagent', form: 'notice' } },
        { ...human, id: 'rpc', source: { kind: 'user' } }].map((data, seq) => ({ type: 'user/message', data, seq }))
      host.controller.inspect.mockResolvedValue({ events: events as never[] })
      const page = await host.api('GET', 'router-chat')
      expect(page.status).toBe(200)
      expect(page.body.items).toMatchObject([{ role: 'user', messageId: human.id }, { role: 'user', messageId: 'rpc' }])
      expect(page.body.receipts).toMatchObject([{ messageId: human.id, requestId: 'human-1' }])
      expect((await host.api('GET', 'router-events')).body).toEqual({ counts: [{ type: 'user/message', count: 4 }] })
    } finally { await host.stop() }
  })

  it('adds the trusted-source column to an older database without losing its receipts', () => {
    const path = join(root, 'legacy.sqlite')
    const db = new DatabaseSync(path)
    db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO kv VALUES ('schema', '11');
      CREATE TABLE router_chat_receipt (received_seq INTEGER PRIMARY KEY, session_id TEXT, request_id TEXT UNIQUE,
        message_id TEXT UNIQUE, body TEXT, status TEXT, received_at INTEGER, updated_at INTEGER, inbox_seq INTEGER,
        consumed_seq INTEGER, answered_seq INTEGER, answer TEXT, turn INTEGER, origin TEXT, revision INTEGER);
      INSERT INTO router_chat_receipt(received_seq, session_id, request_id, message_id, body, status, received_at, updated_at, origin, revision)
        VALUES (1, '${session}', 'legacy', 'legacy-msg', 'old', 'answered', 1, 1, 'panel', 1);`)
    db.close()
    const legacy = new Store(path)
    try {
      const rows = new RouterChat(legacy, new StreamHub()).list(session, 10)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ requestId: 'legacy', messageId: 'legacy-msg', status: 'answered' })
      expect(rows[0]!.source ?? null).toBeNull()
      const names = legacy.db.prepare('SELECT name FROM pragma_table_info(?)').all('router_chat_receipt').map(row => String(row.name))
      expect(names).toContain('source')
    } finally { legacy.close() }
  })
})
