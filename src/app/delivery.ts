/** Idempotent message delivery to DSH agents across Session restarts. */
import type { Context } from '@deepseek-ai/cordis'
import { suppressArchived } from './archive-admission.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * The plugin's own producer. `human` is the trusted marker a person's panel message carries: a background relay or
     * notice never claims it, so the transcript can tell a person speaking from the plugin speaking.
     */
    'dsh-superagent': { kind: 'dsh-superagent' } & ({ form?: never } | { form: 'relay' } | { form: 'notice'; summary: string } | { form: 'human' })
  }
}

type Seen = { ids: Set<string>; loaded?: Promise<void> }
/** The id of the message delivered under `requestId`, the same on every retry. */
export const messageId = (requestId: string) => MessageId(`dsh-superagent:${requestId}`)
/** Extracts the idempotency key from current or legacy plugin message sources. */
function deliveryId(message: UserMessage): string | undefined {
  // Persisted sources may predate the current producer-specific source map.
  const source: { kind: string; plugin?: unknown; rpcId?: unknown } = message.source
  if (source.kind === 'dsh-superagent' || (source.kind === 'plugin' && source.plugin === 'dsh-superagent')) return message.id
  // Requests admitted by the former user RPC retain their original attribution.
  if (source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') return messageId(source.rpcId)
}

/**
 * Delivers messages to DSH agents at most once per request ID across active and restored Sessions.
 * Tracks delivered message IDs from live Session events, persisted history, and pending inboxes so retries from `Sessions` do not duplicate messages,
 * and marks delivered messages with `dsh-superagent`'s own source (`dsh-superagent`) rather than user RPCs so they are never mistaken for messages written by a person.
 */
export class AgentDelivery {
  private readonly seen = new WeakMap<Session, Seen>()
  constructor(private readonly ctx: Context) {
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const id = deliveryId(event.data)
      if (id) this.seen.get(session)?.ids.add(id)
    })
  }
  private async history(agent: Agent): Promise<Seen> {
    let seen = this.seen.get(agent.session)
    if (!seen) { seen = { ids: new Set() }; this.seen.set(agent.session, seen) }
    const state = seen
    state.loaded ??= (async () => {
      await this.ctx.sessionPersistence.flush()
      await using handle = await this.ctx.sessionPersistence.open(agent.id, 'read')
      for (let offset = 0; ; ) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) break
        for (const event of events) {
          if (event.type !== 'user/message') continue
          const id = deliveryId(event.data)
          if (id) state.ids.add(id)
        }
        offset += events.length
      }
    })().catch(error => { state.loaded = undefined; throw error })
    await state.loaded
    return state
  }
  async holds(agent: Agent, requestId: string): Promise<boolean> {
    const id = messageId(requestId)
    return (await this.history(agent)).ids.has(id) || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
  }
  /** Passive receipt. A claimed or removed inbox item is not proof of a committed user message. */
  receipt(agent: Agent, id: string) {
    if (this.seen.get(agent.session)?.ids.has(id)) return 'consumed'
    if (agent.inbox.nextStep.some(message => message.id === id)) return 'pending_next_step'
    if (agent.inbox.nextTurn.some(message => message.id === id)) return 'pending_next_turn'
    return agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === id) ? 'consumed' : 'unconfirmed'
  }
  /** Delivers once to the selected inbox, or injects into history without waking the agent, and flushes Session persistence before acknowledging the producer. */
  async send(agent: Agent, requestId: string, text: string, mode: 'queue' | 'steer' | 'interrupt' | ((agent: Agent) => 'queue' | 'steer') | { inject: string } | { retarget: (agent: Agent) => void }, signal: AbortSignal, authorize?: () => void,
    accepted?: () => void, form?: 'human'): Promise<void> {
    signal.throwIfAborted()
    if (suppressArchived(this.ctx, agent.id, 'delivery.before-history', requestId)) return
    const seen = await this.history(agent)
    signal.throwIfAborted()
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error('Delivery target was disposed')
    authorize?.()
    if (suppressArchived(this.ctx, agent.id, 'delivery.before-send', requestId)) return
    const id = messageId(requestId)
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
    if (!seen.ids.has(id) && !pending) {
      // Choose at admission, after async resolution/history: a turn may have started or ended meanwhile.
      if (typeof mode === 'function') mode = mode(agent)
      // A person's own panel message carries the `human` form; a background relay and a notice never do, so the
      // transcript's "a person said this" test can trust the marker rather than guessing from content.
      const source = typeof mode === 'object' && 'inject' in mode ? { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: mode.inject }
        : form === 'human' ? { kind: 'dsh-superagent' as const, form: 'human' as const }
        : { kind: 'dsh-superagent' as const, form: 'relay' as const }
      const message = freezeMessage({ id, role: 'user' as const, content: [{ type: 'text' as const, text }], source })
      if (typeof mode === 'object' && 'inject' in mode) { agent.inject(message); seen.ids.add(id) }
      else if (mode === 'steer') agent.steer(message)
      else {
        // Only cancel after admission and deduplication. followup during abort wakes the next turn.
        if (typeof mode === 'object') mode.retarget(agent)
        if ((mode === 'interrupt' || typeof mode === 'object') && agent.status === 'running') agent.cancel({ kind: 'user' }, { keepInbox: true })
        agent.followup(message)
      }
    }
    accepted?.()
    await this.ctx.sessionPersistence.flush()
  }
}
