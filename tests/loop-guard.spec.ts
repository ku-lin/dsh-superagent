/**
 * The loop guard acts on the Router's own conversation, so every case here is about the two things a wrong answer costs:
 * interrupting work that was progressing, and promising a recovery that the budget has already spent.
 *
 * No Session, no host and no port is touched: `context.agents`, `steer` and `record` are the guard's whole outside world,
 * and each case records exactly what crossed them. The event shapes are the committed ones from DSH's `SessionEventMap`
 * (`tool/call` with `callId` and raw `arguments`, `tool/result` quoting that `callId`, `assistant/message` carrying its own
 * content blocks), so a detector that only passes on hand-made shapes cannot pass here.
 */
import { describe, expect, it } from 'vitest'
import { LoopGuard, directive, stableFailure, type LoopGuardEntry, type LoopGuardHost } from '../src/app/loop-guard.ts'
import type { LoopReport } from '../src/core/loop-watch.ts'

/** One committed event, as the Session log numbers it. */
let seq = 0
const event = (type: string, data: unknown) => ({ type, seq: seq += 1, data })

/** A completed tool call and its success result, in the shapes the committed log really uses. */
const worked = (name: string, args: Record<string, unknown>, suffix: number) => {
  const callId = `call-${name}-${suffix}`
  return [event('tool/call', { callId, name, arguments: JSON.stringify(args) }),
    // Native DSH carries no tool name on the result and correlates only through the id.
    event('tool/result', { message: { toolCallId: callId, source: { callId, kind: 'tool' }, isError: false,
      content: [{ type: 'text', text: 'ok' }] } })]
}

/** The same call, repeated — the signature the person complained about. */
const repeated = (times: number, name = 'read', args: Record<string, unknown> = { path: 'src/app/runtime.ts' }) =>
  Array.from({ length: times }, (_, index) => worked(name, args, index)).flat()

interface Harness {
  readonly guard: LoopGuard
  readonly steered: { sessionId: string; text: string }[]
  readonly recorded: LoopGuardEntry[]
  readonly cancels: string[]
  /** Let the guard's own async `act` finish: it is deliberately not awaited by `observe`. */
  settle(): Promise<void>
}

function harness(options: { cancelThrows?: boolean; steerThrows?: boolean } = {}): Harness {
  const steered: { sessionId: string; text: string }[] = []
  const recorded: LoopGuardEntry[] = []
  const cancels: string[] = []
  const context = {
    agents: { get: (id: string) => ({
      id,
      cancel: () => {
        if (options.cancelThrows) throw new Error('no live turn')
        cancels.push(id)
      },
    }) },
    logger: { warn: () => {} },
  } as never
  const host: LoopGuardHost = { context,
    steer: async (sessionId, text) => {
      if (options.steerThrows) throw new Error('delivery refused')
      steered.push({ sessionId, text })
      return true
    },
    record: entry => { recorded.push(entry) } }
  return { guard: new LoopGuard(host), steered, recorded, cancels, settle: async () => { await new Promise(resolve => setTimeout(resolve, 0)) } }
}

const feed = (guard: LoopGuard, sessionId: string, events: readonly { type: string; seq?: number; data: unknown }[]): LoopReport | undefined =>
  events.reduce<LoopReport | undefined>((last, item) => guard.observe(sessionId, item) ?? last, undefined)

describe('what the guard will and will not interrupt', () => {
  it('breaks a proven repeat: cancels the running turn, then steers the counted evidence', async () => {
    const h = harness()
    const report = feed(h.guard, 'session-router', repeated(3))
    await h.settle()
    expect(report?.stuck).toBe(true)
    expect(report?.worst?.signal).toBe('repeat')
    expect(h.cancels).toEqual(['session-router'])
    expect(h.steered).toHaveLength(1)
    // The directive names the counted fact rather than asking the model to reconsider in general.
    expect(h.steered[0]!.text).toContain('ran 3 times')
    expect(h.steered[0]!.text).toContain('src/app/runtime.ts')
    expect(h.recorded[0]).toMatchObject({ signal: 'repeat', count: 3, interrupted: true })
  })

  it('leaves eight different actions alone however long the turn takes', async () => {
    const h = harness()
    const varied = [0, 1, 2, 3, 4, 5, 6, 7].map(index => worked('read', { path: `src/app/file-${index}.ts` }, index)).flat()
    feed(h.guard, 'session-router', varied)
    await h.settle()
    expect(h.cancels).toEqual([])
    expect(h.steered).toEqual([])
  })

  it('intervenes at most once, then reports the budget as spent instead of promising a recovery', async () => {
    const h = harness()
    feed(h.guard, 'session-router', repeated(3))
    await h.settle()
    expect(h.steered).toHaveLength(1)
    expect(h.guard.exhausted('session-router')).toBe(true)
    // A second, independent spiral in the same Session: reported to the caller, but nothing else is cancelled or steered.
    feed(h.guard, 'session-router', repeated(3))
    await h.settle()
    expect(h.cancels).toEqual(['session-router'])
    expect(h.steered).toHaveLength(1)
    expect(h.guard.snapshot('session-router')).toMatchObject({ spent: 1, budget: 1, busy: false })
  })

  it('counts one delivered event once, so a duplicate frame cannot reach the threshold alone', async () => {
    const h = harness()
    const two = repeated(2)
    const again = two.map(item => ({ ...item }))
    feed(h.guard, 'session-router', [...two, ...again])
    await h.settle()
    // Two identical calls is below `repeat` even when the same records arrive twice.
    expect(h.cancels).toEqual([])
  })

  it('states what it can do when the steer itself fails, rather than pretending the loop was broken', async () => {
    const h = harness({ steerThrows: true })
    feed(h.guard, 'session-router', repeated(3))
    await h.settle()
    expect(h.steered).toEqual([])
    // Nothing is recorded as an intervention: the Router was not told, so no reader may believe it was.
    expect(h.recorded).toEqual([])
    // The budget is still spent and the trace cleared, so the same failed attempt does not fire again on every event.
    expect(h.guard.exhausted('session-router')).toBe(true)
  })

  it('still steers when there is no live agent to cancel', async () => {
    const h = harness({ cancelThrows: true })
    feed(h.guard, 'session-router', repeated(3))
    await h.settle()
    expect(h.steered).toHaveLength(1)
    expect(h.recorded[0]).toMatchObject({ interrupted: false })
  })

  it('reports a replaced generation as retired and steers nothing into it', async () => {
    const h = harness()
    // What a replaced Router really gets on every call: the plugin's own decoration refuses it, not its work.
    const refusal = 'Error: This Router Session has been replaced by a refresh; continue in the new Session'
    const retired = [0, 1].map(index => [
      event('tool/call', { callId: `r${index}`, name: 'read', arguments: '{"file_path":"a.ts"}' }),
      event('tool/result', { message: { toolCallId: `r${index}`, isError: true, content: [{ type: 'text', text: refusal }] } }),
    ]).flat()
    feed(h.guard, 'session-router', retired)
    await h.settle()
    // No cancel and no directive: the conversation is unusable, so advice would be sent to nobody.
    expect(h.cancels).toEqual([])
    expect(h.steered).toEqual([])
    // It is still recorded once, and the status surface can say the work continued elsewhere.
    expect(h.recorded).toHaveLength(1)
    expect(h.recorded[0]).toMatchObject({ signal: 'failure', directive: '', interrupted: false })
    expect(h.guard.snapshot('session-router')).toMatchObject({ retired: true, spent: 1, budget: 1 })
    // A second flush of the same refusals changes nothing: one conclusion, not a running commentary.
    feed(h.guard, 'session-router', retired)
    await h.settle()
    expect(h.recorded).toHaveLength(1)
  })
})

describe('the events the counts are made of', () => {
  it('does not interrupt successful read/edit verification cycles', async () => {
    const h = harness()
    feed(h.guard, 'session-router', [
      ...worked('read', { path: 'a.ts' }, 1),
      ...worked('edit', { path: 'a.ts', change: 'first' }, 2),
      ...worked('read', { path: 'a.ts' }, 3),
      ...worked('edit', { path: 'a.ts', change: 'second' }, 4),
      ...worked('read', { path: 'a.ts' }, 5),
    ])
    await h.settle()
    expect(h.cancels).toEqual([])
    expect(h.steered).toEqual([])
  })

  it('does not carry talk counts across completed turns', async () => {
    const h = harness()
    for (let turn = 1; turn <= 3; turn += 1) {
      h.guard.observe('session-router', event('turn/start', { turn }))
      h.guard.observe('session-router', event('assistant/message', { message: { content: [{ type: 'text', text: 'Done.' }] } }))
      h.guard.observe('session-router', event('turn/end', { turn, reason: { kind: 'completed' } }))
    }
    await h.settle()
    expect(h.cancels).toEqual([])
  })

  it('pairs a result with its own call by callId, not with the newest call of that name', async () => {
    const h = harness()
    // The second read is still running when the first one's failure arrives. Matching by name would put that failure on the
    // running call and clear the wrong entry, so the repeat would never be seen.
    const first = 'call-a', second = 'call-b'
    feed(h.guard, 'session-router', [
      event('tool/call', { callId: first, name: 'read', arguments: '{"path":"a.ts"}' }),
      event('tool/call', { callId: second, name: 'read', arguments: '{"path":"a.ts"}' }),
      event('tool/result', { callId: first, message: { toolName: 'read', isError: true, content: [{ type: 'text', text: 'ENOENT' }] } }),
    ])
    await h.settle()
    expect(h.cancels).toEqual([])
    const snapshot = h.guard.snapshot('session-router')
    expect(snapshot.actions).toHaveLength(2)
    expect(snapshot.actions[0]).toMatchObject({ name: 'read', done: true })
    expect(snapshot.actions[1]).toMatchObject({ name: 'read', done: false })
    // The open call is what a status row shows as current: work in flight, not a finished attempt.
    expect(snapshot.current).toMatchObject({ arguments: '{"path":"a.ts"}', done: false })
  })

  it('treats a refusal reported as result text as a failure, which is how most tools say no', async () => {
    const h = harness()
    const refused = [0, 1].map(index => [
      event('tool/call', { callId: `c${index}`, name: 'bash', arguments: '{"command":"npm test"}' }),
      event('tool/result', { callId: `c${index}`, message: { toolName: 'bash', isError: true,
        content: [{ type: 'text', text: 'error: 3 tests failed' }] } }),
    ]).flat()
    feed(h.guard, 'session-router', refused)
    await h.settle()
    expect(h.cancels).toHaveLength(1)
    expect(h.recorded[0]).toMatchObject({ signal: 'failure', count: 2 })
  })

  it('breaks a run of talk that requested no tool at all', async () => {
    const h = harness()
    const talk = [0, 1, 2].map(() => event('assistant/message', { message: { content: [{ type: 'text', text: 'I will start by reading the file.' }] } }))
    feed(h.guard, 'session-router', talk)
    await h.settle()
    expect(h.recorded[0]).toMatchObject({ signal: 'talk', count: 3 })
    expect(h.steered[0]!.text).toContain('requested no tool')
  })

  it('reports the trace a status row draws, bounded to the newest actions', async () => {
    const h = harness()
    feed(h.guard, 'session-router', [0, 1, 2, 3, 4, 5].map(index => worked('bash', { command: `run ${index}` }, index)).flat())
    const snapshot = h.guard.snapshot('session-router')
    expect(snapshot.actions.map(action => action.name)).toEqual(['bash', 'bash', 'bash', 'bash'])
    expect(snapshot.actions.at(-1)!.arguments).toBe('{"command":"run 5"}')
    expect(snapshot.silentTurns).toBe(0)
    expect(h.guard.exhausted('session-router')).toBe(false)
  })
})

describe('the words and the failure identity', () => {
  it('reduces volatile parts of a failure so two attempts are the same failure', () => {
    const first = stableFailure('Error: connect ECONNREFUSED 127.0.0.1:3080 after 1500 ms\n  at socket.js:1')
    const second = stableFailure('Error: connect ECONNREFUSED 127.0.0.1:3081 after 2400 ms\n  at socket.js:9')
    expect(first).toBe(second)
    expect(first).toContain('<dur>')
  })

  it('writes a different directive per signal, each naming what not to do again', () => {
    const report = (signal: 'repeat' | 'failure' | 'talk' | 'drift'): LoopReport =>
      ({ stuck: true, signals: [], worst: { signal, count: 3, threshold: 3, subject: 'read src/app/runtime.ts' } })
    const texts = (['repeat', 'failure', 'talk', 'drift'] as const).map(signal => directive(report(signal), 'read src/app/runtime.ts'))
    expect(new Set(texts).size).toBe(4)
    for (const text of texts) expect(text).toContain('Stop.')
    // A repeated failure explicitly permits stopping with a blocker instead of inviting another lap.
    expect(texts[1]).toContain('blocker')
    expect(texts[0]).toContain('fourth time')
  })
})
