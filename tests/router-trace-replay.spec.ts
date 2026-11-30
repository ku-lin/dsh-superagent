// @vitest-environment node
/**
 * Out-of-band replay: the real `LoopGuard` over a real committed Router Session log.
 *
 * The unit cases use the event *shapes* the SDK declares. This uses the events a Router actually wrote, so a mismatch between
 * what the log carries and what the detector reads shows up here rather than in production. It runs as a normal test file
 * (the project's own TS transform handles the parameter properties a plain `node` run refuses) but it only *reads* one file:
 * no Session is opened, no turn is steered, no port is touched.
 *
 * The log path comes from `ROUTER_REPLAY_LOG`; without it the case reports that it was skipped rather than passing silently
 * on nothing.
 */
import { existsSync, readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { LoopGuard, type LoopGuardEntry } from '../src/app/loop-guard.ts'

const PATH = process.env.ROUTER_REPLAY_LOG ?? ''

/** Decode a multi-frame zstd stream as the session log writes it. */
function decode(file: string): string {
  const raw = readFileSync(file)
  const out: string[] = []
  let offset = 0
  while (offset < raw.length) {
    if (raw.readUInt32LE(offset) !== 0xFD2FB528) break
    const descriptor = raw[offset + 4]!
    const fcsFlag = descriptor >> 6
    const singleSegment = (descriptor >> 5) & 1
    const checksum = (descriptor >> 2) & 1
    const dictFlag = descriptor & 3
    const header = 4 + 1 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][fcsFlag]! + [0, 1, 2, 4][dictFlag]!
    let cursor = offset + header
    for (;;) {
      const blockHeader = raw[cursor]! | (raw[cursor + 1]! << 8) | (raw[cursor + 2]! << 16)
      const last = blockHeader & 1
      const type = (blockHeader >> 1) & 3
      const size = blockHeader >> 3
      cursor += 3 + (type === 1 ? 1 : size)
      if (last) break
    }
    if (checksum) cursor += 4
    out.push(zstdDecompressSync(raw.subarray(offset, cursor)).toString('utf8'))
    offset = cursor
  }
  return out.join('')
}

it.runIf(PATH !== '' && existsSync(PATH))('folds a real Router log without inventing progress', async () => {
  const events: { type?: string; seq?: number; data?: unknown }[] = []
  for (const line of decode(PATH).split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line) as { type?: string }) } catch { /* trailing partial line */ }
  }
  const steered: string[] = []
  const recorded: LoopGuardEntry[] = []
  const guard = new LoopGuard({
    context: { agents: { get: () => undefined }, logger: { warn: () => {} } } as never,
    steer: async (_sessionId, text) => { steered.push(text); return true },
    record: entry => { recorded.push(entry) },
  })
  const SESSION = 'session-replay'
  for (const event of events) {
    if (event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'assistant/message') continue
    guard.observe(SESSION, { type: event.type, seq: event.seq, data: event.data })
  }
  await new Promise(resolve => setTimeout(resolve, 50))

  const calls = events.filter(event => event.type === 'tool/call')
  const results = events.filter(event => event.type === 'tool/result')
  const snapshot = guard.snapshot(SESSION)
  // The report is the evidence: printed so a reviewer reads what the guard actually folded out of this log.
  console.log('[REPLAY]', JSON.stringify({ log: { events: events.length, toolCalls: calls.length, toolResults: results.length },
    folded: snapshot.actions, silentTurns: snapshot.silentTurns, spent: snapshot.spent, loops: recorded.length }, null, 2))

  // A real log has real calls: the fold must have seen something, or the field names are wrong.
  expect(calls.length).toBeGreaterThan(0)
  expect(results.length).toBeGreaterThan(0)
  // Every shown action is a real call the log contains, with the name it was made under.
  const names = new Set(calls.map(event => (event.data as { name?: string }).name))
  for (const action of snapshot.actions) expect(names.has(action.name)).toBe(true)
  // The replay never steers a real conversation, and never invents an intervention it did not make.
  expect(steered.length).toBe(recorded.length)
  expect(snapshot.spent).toBe(recorded.length)
})
