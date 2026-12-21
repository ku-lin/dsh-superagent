import { describe, expect, it } from 'vitest'
import { mainTools } from '../src/app/tools/main.ts'
import { ProgressObserver, type ProgressEvent } from '../src/app/worker-progress.ts'
const e = (seq: number, type: string, data: unknown, time = 1000): ProgressEvent => ({ seq, type, data, time })
describe('passive worker progress', () => {
  it('Router tool invokes only the observer reader', async () => {
    const calls: unknown[] = []
    const host = { resources: {}, sessions: {}, settings: {}, workerProgress: async (...args: unknown[]) => { calls.push(args); return { sideEffects: 'none' } } }
    const tool = mainTools(host as never, {} as never).find(tool => tool.name === 'orchestrator_worker_progress')!
    expect(tool.schema.safeParse({ session: 'ordinary', after_seq: 3 }).success).toBe(true)
    expect(await tool.execute({ session: 'ordinary', after_seq: 3 }, new AbortController().signal)).toEqual({ sideEffects: 'none' })
    expect(calls).toEqual([['ordinary', 3, undefined, undefined]])
  })
  it('separates live chunks from event age with no worker writes', async () => {
    let now = 1000
    const events = [e(0, 'turn/start', { turn: 1 }), e(1, 'step/start', { turn: 1, step: 7 })]
    const observer = new ProgressObserver({ visible: async () => true, live: () => ({ status: 'running', queued: 0, events: () => events }), stored: async () => { throw Error('must not read storage for live worker') } }, () => now)
    now = 31000; observer.activity('ordinary')
    const before = JSON.stringify(events)
    const result = await observer.read('ordinary')
    expect(result.progressAgeMs).toBe(30000)
    expect(result.liveActivityAgeMs).toBe(0)
    expect(result.step).toBe(7)
    expect(result.status).toBe('running')
    now = 621000
    const stale = await observer.read('ordinary')
    expect(stale.status).toBe('unknown')
    expect(stale.freshness).toBe('stale')
    expect(stale.timeoutRatio).toBeNull()
    expect(JSON.stringify(events)).toBe(before)
  })
  it('keeps completed standby settled across four reads and restart', async () => {
    const events = [e(0, 'turn/start', { turn: 1 }), e(1, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]
    const host = { visible: async () => true, live: () => ({ status: 'idle', queued: 0, events: () => events }), stored: async () => events }
    for (let restart = 0; restart < 2; restart++) {
      const observer = new ProgressObserver(host, () => 900000)
      for (let i = 0; i < 4; i++) {
        const result = await observer.read('ordinary')
        expect(result.status).toBe('idle'); expect(result.completedAwaiting).toBe(true)
        expect(result.freshness).toBe('settled'); expect(result.lastLiveActivityAt).toBeNull()
      }
    }
  })
  it('cold unfinished session remains unknown, never activates', async () => {
    const observer = new ProgressObserver({ visible: async () => true, live: () => undefined, stored: async () => [e(0, 'turn/start', { turn: 1 })] })
    const result = await observer.read('cold')
    expect(result.status).toBe('unknown'); expect(result.agentAvailable).toBe(false)
    expect(result.source).toBe('persisted')
  })
  it('clears completed tools using the native toolCallId result field', async () => {
    const events = [e(0, 'tool/call', { turn: 1, step: 1, callId: 'x', name: 'read' }),
      e(1, 'tool/result', { turn: 1, step: 1, message: { toolCallId: 'x' } }), e(2, 'step/start', { turn: 1, step: 2 })]
    const observer = new ProgressObserver({ visible: async () => true, live: () => ({ status: 'running', queued: 0, events: () => events }), stored: async () => events })
    expect((await observer.read('ordinary')).tools).toEqual([])
  })
  it('does not classify completed turns with background work as standby', async () => {
    const events = [e(0, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]
    const observer = new ProgressObserver({ visible: async () => true, live: () => ({ status: 'idle', queued: 0, background: true, events: () => events }), stored: async () => events })
    expect((await observer.read('ordinary')).completedAwaiting).toBe(false)
  })
  it('refuses invisible session before reading contents', async () => {
    const observer = new ProgressObserver({ visible: async () => false, live: () => { throw Error('leak') }, stored: async () => { throw Error('leak') } })
    await expect(observer.read('other')).rejects.toThrow('inaccessible')
  })
})
