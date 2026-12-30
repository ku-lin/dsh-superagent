import type { ChatReceipt, ChatPhase, ChatSource } from './api.ts'
import type { Store } from './store.ts'
import type { StreamHub } from './stream.ts'

const columns = `received_seq receivedSeq, session_id sessionId, request_id requestId, message_id messageId,
  origin, source, body text, status, received_at receivedAt, updated_at updatedAt, inbox_seq inboxSeq,
  consumed_seq consumedSeq, answered_seq answeredSeq, answer, turn, revision`
type Block = { type?: string; text?: string }
type Input = { id?: string; source?: { kind?: string; rpcId?: string; form?: string }; content?: readonly Block[] }
type Event = { type: string; seq: number; time?: number; data: unknown }
const textOf = (blocks?: readonly Block[]) => blocks?.filter(b => b.type === 'text').map(b => b.text).join('\n').trim() ?? ''

/**
 * Whether a committed `user/message` is a person speaking, and so belongs in the transcript as a user turn.
 *
 * DSH's own user RPC (`kind: 'user'`) is a person. The plugin's `dsh-superagent` producer is a person only when it
 * carries the `human` form, or when this store admits a panel message with that same ID: a background relay, a worker
 * completion copy and a notice are the plugin speaking, and none of them may be shown as a person's words.
 * @param event - one commit event, structurally typed so the host's own payload fits.
 * @param admitted - whether this store minted a panel admission with that message ID.
 */
export function spokeByHuman(event: { data?: { id?: string; source?: { kind?: string; form?: string } } }, admitted: (id: string) => boolean): boolean {
  const data = event.data
  const kind = data?.source?.kind
  if (kind === 'user') return true
  if (kind !== 'dsh-superagent') return false
  if (data?.source?.form === 'human') return true
  return data?.id !== undefined && admitted(data.id)
}

/** Durable admissions plus a projection of committed Router events. Delivery attempts are separate from replies. */
export class RouterChat {
  private turn: number | null = null
  private session = ''
  private candidate?: { seq: number; text: string } | undefined
  private readonly active = new Set<string>()
  private streaming = false
  constructor(private readonly store: Store, private readonly stream: StreamHub) {}
  private one(column: 'message_id' | 'request_id', id: string) {
    return this.store.db.prepare(`SELECT ${columns} FROM router_chat_receipt WHERE ${column}=?`).get(id) as unknown as ChatReceipt | undefined
  }
  list(session: string, limit: number, requestId?: string): ChatReceipt[] {
    if (requestId) {
      const row = this.one('request_id', requestId)
      return row?.sessionId === session ? [row] : []
    }
    return (this.store.db.prepare(`SELECT ${columns} FROM router_chat_receipt WHERE session_id=? ORDER BY received_seq DESC LIMIT ?`)
      .all(session, limit) as unknown as ChatReceipt[]).reverse()
  }
  private push(row: ChatReceipt) {
    const { sessionId, messageId, requestId, status, updatedAt, revision } = row
    // The legacy `chat` frame keeps its shape for every existing subscriber; `router-message` carries the whole
    // lifecycle (stage and the four event sequences) so a panel that reconnects can rebuild the row without reading.
    const message = { sessionId, messageId, requestId, stage: status, source: row.source ?? null,
      receivedSeq: row.receivedSeq, inboxSeq: row.inboxSeq, consumedSeq: row.consumedSeq, answeredSeq: row.answeredSeq,
      revision, updatedAt }
    this.store.afterCommit(() => {
      this.stream.publish('chat', undefined, { sessionId, messageId, requestId, status, updatedAt, revision })
      this.stream.publish('router-message', undefined, undefined, message)
    })
  }
  /**
   * Admit one message, telling the caller whether this was a new admission or a replay of the same `requestId`.
   *
   * Idempotency lives here, inside the transaction: the same `requestId` with the same body and session returns the
   * original row and `replayed: true` without enqueuing a second delivery; a different body or session returns
   * `undefined`, which the route turns into a conflict.
   */
  admitDetailed(session: string, requestId: string, messageId: string, body: string, paused: boolean, enqueue: () => void,
    nativeSeq?: number, source?: ChatSource): { row: ChatReceipt; replayed: boolean } | undefined {
    return this.store.atomic(() => {
      const old = this.one('request_id', requestId)
      if (old) return old.text === body && old.sessionId === session ? { row: old, replayed: true } : undefined
      const at = Date.now()
      const trusted: ChatSource = source ?? (nativeSeq === undefined ? 'human' : 'native')
      this.store.db.prepare(`INSERT INTO router_chat_receipt(session_id, request_id, message_id, origin, source, body, status,
        received_at, updated_at, inbox_seq, revision) VALUES(?,?,?,?,?,?,?,?,?,?,1)`)
        .run(session, requestId, messageId, nativeSeq === undefined ? 'panel' : 'native', trusted, body,
          paused ? 'paused' : nativeSeq === undefined ? 'accepted' : 'waiting', at, at, nativeSeq ?? null)
      enqueue()
      const row = this.one('message_id', messageId)!
      this.push(row)
      return { row, replayed: false }
    })
  }
  admit(session: string, requestId: string, messageId: string, body: string, paused: boolean, enqueue: () => void, nativeSeq?: number,
    source?: ChatSource): ChatReceipt | undefined {
    return this.admitDetailed(session, requestId, messageId, body, paused, enqueue, nativeSeq, source)?.row
  }
  private change(id: string, status: ChatPhase, patch: Partial<ChatReceipt> = {}) {
    const old = this.one('message_id', id)
    if (!old || old.status === 'answered' || old.status === 'failed') return
    const row = { ...old, ...patch, status, revision: old.revision + 1, updatedAt: Date.now() }
    this.store.db.prepare(`UPDATE router_chat_receipt SET status=?, updated_at=?, revision=?, inbox_seq=?, consumed_seq=?,
        answered_seq=?, answer=?, turn=?, session_id=? WHERE message_id=?`)
      .run(status, row.updatedAt, row.revision, row.inboxSeq, row.consumedSeq, row.answeredSeq, row.answer, row.turn, row.sessionId, id)
    this.push(row)
  }
  retrying(id: string) {
    const row = this.one('message_id', id)
    if (row?.status === 'accepted' && row.inboxSeq === null) this.change(id, 'recovering')
  }
  discarded(id: string) {
    if (this.one('message_id', id)?.status === 'waiting') this.change(id, 'failed')
  }
  paused(session: string, stopped: boolean) {
    const rows = this.store.db.prepare(`SELECT message_id FROM router_chat_receipt WHERE session_id=? AND inbox_seq IS NULL
      AND status=?`).all(session, stopped ? 'accepted' : 'paused')
    for (const row of rows) this.change(String(row.message_id), stopped ? 'paused' : 'accepted')
  }
  responding(session: string) {
    if (session !== this.session || this.streaming || !this.active.size) return
    this.streaming = true
    for (const id of this.active) this.change(id, 'responding')
  }
  /** Only reconcile previously admitted rows on startup. Never import pre-installation conversation history. */
  replay(session: string, events: readonly Event[]) {
    if (!this.store.db.prepare(`SELECT 1 FROM router_chat_receipt WHERE session_id=? AND status NOT IN ('answered','failed') LIMIT 1`).get(session)) return
    for (const event of events) this.observe(session, event, true)
    for (const id of this.active) this.change(id, 'recovering')
  }
  observe(session: string, event: Event, replay = false) {
    const { type, seq } = event
    const data = event.data as Input & { inserted?: Input[]; turn?: number; reason?: { kind?: string; reason?: { kind?: string } };
      message?: { content?: Block[] }; interrupted?: boolean }
    if (session !== this.session || type === 'turn/start') {
      // A missing end cannot donate its inputs to another turn, even during restart replay.
      for (const id of this.active) this.change(id, 'recovering')
      this.active.clear(); this.session = session; this.turn = null; this.candidate = undefined; this.streaming = false
    }
    if (type === 'turn/start') this.turn = data.turn ?? null
    if (type === 'agent/inbox/spliced' || type === 'user/message') {
      for (const m of type === 'user/message' ? [data] : data.inserted ?? []) {
        if (!m.id) continue
        let row = this.one('message_id', m.id)
        if (!row && !replay && m.source?.kind === 'user' && textOf(m.content)) {
          row = this.admit(session, `native:${session}:${m.source.rpcId ?? m.id}`, m.id, textOf(m.content), false, () => {}, seq)
        }
        if (!row || row.status === 'answered' || row.status === 'failed') continue
        if (type === 'agent/inbox/spliced') {
          if (row.inboxSeq === null) this.change(m.id, 'waiting', { inboxSeq: seq, sessionId: session })
        } else if (row.sessionId === session && (row.consumedSeq === null || row.consumedSeq === seq)) {
          if (row.consumedSeq === null) this.change(m.id, 'read', { consumedSeq: seq, turn: this.turn })
          this.active.add(m.id); this.candidate = undefined; this.streaming = false
        }
      }
    }
    if (!this.active.size || (type !== 'assistant/message' && type !== 'turn/end') || data.turn !== this.turn) return
    if (type === 'assistant/message') {
      const blocks = data.message?.content ?? data.content ?? []
      const text = textOf(blocks)
      this.candidate = text && !data.interrupted && !blocks.some(b => b.type === 'tool-call' || b.type === 'tool_use') ? { seq, text } : undefined
    }
    if (type !== 'turn/end') return
    const answer = data.reason?.kind === 'completed' ? this.candidate : undefined
    const recover = data.reason?.kind === 'interrupted' || data.reason?.reason?.kind === 'disposed'
    for (const id of this.active) {
      if (answer) this.change(id, 'answered', { answeredSeq: answer.seq, answer: answer.text })
      else this.change(id, recover ? 'recovering' : 'failed')
    }
    this.active.clear(); this.candidate = undefined
  }
}
