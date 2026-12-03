/** Recover model response failures inside the native, cancellable request loop; report terminal failures to the Router. */
import type { Events } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { family } from '../kv.ts'
import type { Store } from './store.ts'
import type { WatchRun } from './worker-watchdog.ts'
import { oneLine } from './failures.ts'

export const TURN_RECOVERY_TRIES = 3
export const TURN_RECOVERY_BACKOFF_MS = 15_000
const POLICY = 'dsh-superagent:response-stream'
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const passing = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR|socket hang up|fetch failed|network error|overloaded|rate limit|malformed server-sent event(?: JSON)?|\b(?:408|429|50[0-4])\b/i
const permanent = /(?:invalid|missing|incorrect) (?:api[- ]?key|credentials)|unauthori[sz]ed|forbidden|context (?:length|window|too long)|maximum context|token limit|budget (?:has been )?exceeded/i

/** PI_AI_ERROR alone says nothing about retryability; hard refusals take precedence over transport symptoms. */
export function transientTurnError(error: unknown): boolean {
  const seen = new Set<unknown>()
  const texts: string[] = []
  const pending: unknown[] = [error]
  let retryable = false
  let depth = 0
  while (pending.length > 0 && depth < 12) {
    const current = pending.shift()
    if (current === undefined || seen.has(current)) continue
    seen.add(current)
    depth++
    const value = object(current)
    if (!value) { texts.push(String(current).slice(0, 8192)); continue }
    const status = value.status
    const code = typeof value.code === 'string' ? value.code : ''
    const codeSaysQuota = /QUOTA|BUDGET/i.test(code)
    if (typeof status === 'number') {
      if (status >= 400 && status < 500 && status !== 408 && status !== 429 || status === 429 && codeSaysQuota) return false
      retryable ||= status === 408 || status === 429 && !codeSaysQuota || status >= 500 && status < 600
    }
    if (/AUTH|CREDENTIAL|CONTEXT|TOKEN_LIMIT|BUDGET|QUOTA|INVALID_REQUEST|PERMISSION|NO_ADAPTER|UNSUPPORTED/i.test(code)) return false
    retryable ||= /^(?:TRANSPORT|SERVER|TIMEOUT|RATE_LIMIT|EMPTY_RESPONSE)$/.test(code)
    texts.push(`${typeof value.name === 'string' ? value.name : ''} ${typeof value.message === 'string' ? value.message.slice(0, 8192) : ''} ${code}`)
    pending.push(value.failure, value.cause, value.error)
  }
  const text = texts.join(' ')
  return !permanent.test(text) && (retryable || passing.test(text))
}

export interface RecoveryEvent { readonly type: string; readonly seq: number; readonly data: unknown }

/** A failed request already retried inside its step must not start another outer turn-retry budget. */
export function requestRetried(events: readonly RecoveryEvent[], turn: number, step?: number): boolean {
  const scoped = events.filter(event => object(event.data)?.turn === turn)
  const lastStep = step ?? object(scoped.filter(event => event.type === 'step/start').at(-1)?.data)?.step
  return scoped.some(event => event.type === 'llm/retry'
    && (lastStep === undefined || object(event.data)?.step === lastStep))
}

interface RetryRecord {
  turn: number; step: number; provider: string; retry: number; maxRetries: number; delayMs: number
  phase: 'scheduled' | 'started'; policy: string; code: string; detail: string
}
export interface RequestRecoveryState { turn: number; step: number; provider: string; history: { data: RetryRecord }[] }
/** Plugin-owned state: custom required events must never enter the host's versioned session log. */
export const requestRecoveryKey = family<RequestRecoveryState, [session: string]>('request-recovery:')
type RequestFailure = Parameters<Events['agent/request-error']>[0]
type RecoveryAction = Awaited<ReturnType<Events['agent/request-error']>>
export interface RecoveryTarget { readonly key: string; readonly role: 'router' | 'worker' | 'ticket'; readonly routerId?: string }
/** A queued hand-off is not the owner of an earlier, still-running turn. */
export function recoveryRunOf(runs: readonly WatchRun[], events: readonly RecoveryEvent[]): WatchRun | undefined {
  const started = events.filter(event => event.type === 'turn/start').at(-1)?.seq
  // A person's corrective turn and the watchdog's own probe keep the last consumed dispatch owner.
  // Queued messages are absent from user/message until claimed, so a later unclaimed Router cannot steal it.
  const consumed = events.filter(event => event.type === 'user/message').map(event => object(event.data)?.id)
  const addressed = runs.filter(run => run.messageId !== undefined && consumed.includes(run.messageId))
    .sort((a, b) => consumed.indexOf(a.messageId) - consumed.indexOf(b.messageId)).at(-1)
  if (addressed) return addressed
  if (started === undefined && runs.length === 1) return runs[0]
  // Older persisted hand-offs lack message ids; never let such a fallback override a proven consumed message.
  return runs.filter(run => run.messageId === undefined && (started === undefined || run.from <= started))
    .sort((a, b) => a.from - b.from || a.startedAt - b.startedAt).at(-1)
}
interface TerminalState { key: string; seq: number; terminal: boolean }
const terminalKey = family<TerminalState, [session: string]>('turn-recovery-terminal:')

export interface TurnRecoveryHost {
  readonly store: Pick<Store, 'get' | 'set'>
  readonly lifetime: AbortSignal
  target(sessionId: string): RecoveryTarget | undefined
  blocked(target: RecoveryTarget): boolean
  closing(): boolean
  failed(sessionId: string, target: RecoveryTarget, detail: string, eventId: string): void
}

/** Delegates to native recovery first and never queues a fresh turn after a user has stopped the current one. */
export class TurnRecovery {
  private readonly active = new Map<string, Promise<RecoveryAction>>()
  constructor(private readonly host: TurnRecoveryHost) {}

  async recover(payload: RequestFailure, next: () => Promise<RecoveryAction>): Promise<RecoveryAction> {
    const decision = await next()
    if (decision?.kind === 'retry') return decision
    if (this.host.lifetime.aborted || this.host.closing()) return
    const id = `${payload.agent.id}:${payload.turn}:${payload.step}:${payload.provider}`
    const ongoing = this.active.get(id)
    if (ongoing) return ongoing
    const operation = this.fallback(payload).finally(() => { this.active.delete(id) })
    this.active.set(id, operation)
    return operation
  }

  private async fallback(payload: RequestFailure): Promise<RecoveryAction> {
    const { agent, failure, turn, step, provider, retryPolicy } = payload
    const target = this.host.target(agent.id)
    const signal = AbortSignal.any([payload.signal, this.host.lifetime])
    if (!target || signal.aborted || this.host.closing() || this.host.blocked(target) || !transientTurnError(failure)) return
    if (!/malformed server-sent event JSON/i.test(failure.message) || !['PI_AI_ERROR', 'UNKNOWN', 'TRANSPORT'].includes(failure.code)) return
    // An explicitly disabled policy stays disabled. Existing native retries have already spent their budget.
    if (retryPolicy?.mode === 'always' || retryPolicy?.mode === 'normal'
      && (retryPolicy.maxRetries === 0 || !retryPolicy.retryableCodes.includes('TRANSPORT'))) return
    const events = agent.session.snapshotEvents()
    if (events.some(event => event.type as string === 'llm/retry' && object(event.data)?.turn === turn && object(event.data)?.step === step)) return
    const saved = this.host.store.get(requestRecoveryKey(agent.id))
    const history = saved?.turn === turn && saved.step === step && saved.provider === provider ? saved.history : []
    const attempts = history.filter(entry => entry.data.phase === 'scheduled').length
    const maxRetries = retryPolicy?.mode === 'normal' ? Math.min(TURN_RECOVERY_TRIES, retryPolicy.maxRetries) : TURN_RECOVERY_TRIES
    if (attempts >= maxRetries) return
    const retry = attempts + 1
    const entry: RetryRecord = { turn, step, provider, retry, maxRetries, delayMs: TURN_RECOVERY_BACKOFF_MS * 2 ** attempts,
      phase: 'scheduled', policy: POLICY, code: failure.code, detail: oneLine(failure.message) }
    this.host.store.set(requestRecoveryKey(agent.id), { turn, step, provider, history: [...history, { data: entry }] })
    const waited = await new Promise<boolean>(resolve => {
      if (signal.aborted) { resolve(false); return }
      const finish = (ok: boolean) => { clearTimeout(timer); signal.removeEventListener('abort', abort); resolve(ok) }
      const abort = () => { finish(false) }
      const timer = setTimeout(() => { finish(true) }, entry.delayMs)
      timer.unref?.()
      signal.addEventListener('abort', abort, { once: true })
    })
    if (!waited || signal.aborted || this.host.closing() || this.host.blocked(target)
      || this.host.target(agent.id)?.key !== target.key) return
    const state = this.host.store.get(requestRecoveryKey(agent.id))
    if (!state || state.turn !== turn || state.step !== step || state.provider !== provider) return
    this.host.store.set(requestRecoveryKey(agent.id), { ...state, history: [...state.history, { data: { ...entry, phase: 'started' } }] })
    return { kind: 'retry' }
  }

  /** The Runtime aborts lifetime first, then drains these waits before closing the Store. */
  async dispose(): Promise<void> { await Promise.allSettled(this.active.values()) }

  /** Replay the latest durable boundary before a cold/remounted worker is considered for idle recovery. */
  restore(sessionId: string, events: readonly SessionEvent[]): void {
    const boundary = events.filter(event => event.type === 'turn/start' || event.type === 'turn/end').at(-1)
    if (boundary) this.observe(sessionId, boundary)
  }

  /** Prevent the idle watchdog from automatically re-opening a turn whose request budget already failed. */
  terminal(sessionId: string): boolean {
    const state = this.host.store.get(terminalKey(sessionId))
    return state?.terminal === true && state.key === this.host.target(sessionId)?.key
  }

  observe(sessionId: string, event: SessionEvent): void {
    if (this.host.closing() || !['turn/start', 'turn/end'].includes(event.type)) return
    const target = this.host.target(sessionId)
    // Ticket workers already use the executor's failure relay; keep exactly one producer for them.
    if (!target || target.role === 'ticket') return
    const previous = this.host.store.get(terminalKey(sessionId))
    if (previous && event.seq <= previous.seq) return
    const failed = event.type === 'turn/end' && event.data.reason.kind === 'error'
    // Cancellation and blocked turns are held too: an idle watchdog may not override that stop.
    const state = { key: target.key, seq: event.seq,
      terminal: event.type === 'turn/end' && event.data.reason.kind !== 'completed' }
    this.host.store.set(terminalKey(sessionId), state)
    if (!failed || event.type !== 'turn/end' || event.data.reason.kind !== 'error') return
    const failure = event.data.reason.error
    this.host.failed(sessionId, target, `${failure.message}${failure.code ? ` (${failure.code})` : ''} — turn ${event.data.turn} ended in error. Request recovery is exhausted or unavailable; inspect the failure, then send a corrective instruction, replace the worker, or stop the work. Do not accept an interrupted response as completion.`, `${target.key}:${event.seq}`)
  }
}
