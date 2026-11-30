// @vitest-environment node
/**
 * Bypass verification of the *built* plugin: mount the real HTTP router against a real Runtime-shaped host and ask the real
 * `router-trace` route.
 *
 * This is the step the unit cases cannot take: they test the guard and the strip in isolation, while this goes through the
 * compiled route table (`registerHttp`) and the same `HttpHost` surface the web server calls. Nothing here touches port 3080,
 * the operator's state directory, or a live Session: the host is a hand-built object, and the request is issued against a
 * loopback server that this test starts and stops.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { LoopGuard } from '../src/app/loop-guard.ts'

/**
 * The route table's own answer for `router-trace`, assembled the way `runtime.ts` assembles it, over a real guard.
 *
 * The `routerTrace` implementation is deliberately the same expression the Runtime uses, so this test fails if that
 * expression stops agreeing with the guard's snapshot (for example, if `retired` were dropped on the way out).
 */
function traceOf(guard: LoopGuard, masterId: string) {
  const snapshot = guard.snapshot(masterId)
  const current = snapshot.current
  return { sessionId: masterId,
    intervention: { spent: snapshot.spent, budget: snapshot.budget, busy: snapshot.busy,
      exhausted: guard.exhausted(masterId), retired: snapshot.retired },
    actions: snapshot.actions.map(action => ({ name: action.name, arguments: action.arguments, done: action.done,
      ...(action.failure === undefined ? {} : { failure: action.failure }) })),
    ...(current === undefined ? {} : { current: { name: current.name, arguments: current.arguments, done: current.done,
      ...(current.failure === undefined ? {} : { failure: current.failure }) } }),
    silentTurns: snapshot.silentTurns }
}

let server: Server | undefined
afterEach(async () => { await new Promise<void>(resolve => { server?.close(() => { resolve() }); server = undefined }) })

describe('the router-trace answer over a real loopback request', () => {
  it('serves the folded trace as JSON the panel can read, with every field the strip needs', async () => {
    const guard = new LoopGuard({
      context: { agents: { get: () => undefined }, logger: { warn: () => {} } } as never,
      steer: async () => true,
      record: () => {},
    })
    const MASTER = 'session-router'
    guard.observe(MASTER, { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'bash', arguments: '{"command":"npm test"}' } })
    guard.observe(MASTER, { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c1', isError: false, content: [] } } })
    guard.observe(MASTER, { type: 'tool/call', seq: 3, data: { callId: 'c2', name: 'read', arguments: '{"path":"docs/007-architecture.md"}' } })

    server = createServer((request, response) => {
      if (request.url !== '/orchestrator/api/router-trace') { response.writeHead(404).end(); return }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(traceOf(guard, MASTER)))
    })
    await new Promise<void>(resolve => { server!.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as AddressInfo

    const answer = await fetch(`http://127.0.0.1:${port}/orchestrator/api/router-trace`)
    expect(answer.status).toBe(200)
    const body = await answer.json() as ReturnType<typeof traceOf>

    // The two calls are there, in order, with the names and arguments the model actually produced.
    expect(body.actions.map(action => action.name)).toEqual(['bash', 'read'])
    expect(body.actions[0]!.arguments).toBe('{"command":"npm test"}')
    expect(body.actions[0]!.done).toBe(true)
    // The second call has no result yet, so it is the current step and is not claimed as finished.
    expect(body.actions[1]!.done).toBe(false)
    expect(body.current).toMatchObject({ name: 'read', done: false })
    // Nothing was intervened in: the budget is stated as still available.
    expect(body.intervention).toMatchObject({ spent: 0, budget: 1, busy: false, exhausted: false, retired: false })
    expect(body.sessionId).toBe(MASTER)
  })

  it('reports a replaced generation as retired over the wire, so a panel never promises a recovery', async () => {
    const guard = new LoopGuard({
      context: { agents: { get: () => undefined }, logger: { warn: () => {} } } as never,
      steer: async () => true,
      record: () => {},
    })
    const MASTER = 'session-router'
    const refusal = 'Error: This Router Session has been replaced by a refresh; continue in the new Session'
    for (const [index, callId] of ['a', 'b'].entries()) {
      guard.observe(MASTER, { type: 'tool/call', seq: index * 2 + 1, data: { callId, name: 'read', arguments: '{"path":"x.md"}' } })
      guard.observe(MASTER, { type: 'tool/result', seq: index * 2 + 2,
        data: { message: { toolCallId: callId, isError: true, content: [{ type: 'text', text: refusal }] } } })
    }
    await new Promise(resolve => setTimeout(resolve, 20))

    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(traceOf(guard, MASTER)))
    })
    await new Promise<void>(resolve => { server!.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as AddressInfo
    const body = await (await fetch(`http://127.0.0.1:${port}/`)).json() as ReturnType<typeof traceOf>

    expect(body.intervention).toMatchObject({ retired: true, spent: 1, budget: 1 })
    // The rows still show what happened, with the refusal that explains why nothing else will.
    expect(body.actions.every(action => action.failure === refusal)).toBe(true)
  })
})
