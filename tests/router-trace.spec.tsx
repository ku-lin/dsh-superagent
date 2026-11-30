// @vitest-environment jsdom
/**
 * The Router trace strip, asserted through what a person reads.
 *
 * The complaint this feature answers was specific: the conversation's process tree drew every tool call's arguments as
 * generated Python, so a Router that ran `bash` and read files looked like it was writing Python functions. These cases
 * therefore check the two ways the strip could repeat that mistake — rendering arguments as a code body, and claiming an
 * outcome it did not observe — plus the one wrong answer a status surface must never give: an empty strip for a trace it
 * could not read.
 *
 * Rendered the way this repository's other component tests render: `createRoot` plus `act`, no extra test dependency.
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { RouterTrace } from '../src/client/router-trace.tsx'
import { argumentLine, outcomeOf, type TraceCall } from '../src/client/router-trace-data.ts'
import type { T } from '../src/client/text.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

/** A translator that answers with its own key and its values, so an assertion can name the message it expects. */
const t = ((key: string, values?: Record<string, string>) =>
  values === undefined ? key : `${key}(${Object.values(values).join(',')})`) as unknown as T

const cleanup: (() => void)[] = []
afterEach(() => { for (const stop of cleanup.reverse()) stop(); cleanup.length = 0; vi.unstubAllGlobals(); vi.restoreAllMocks() })

const call = (over: Partial<TraceCall> = {}): TraceCall =>
  ({ name: 'bash', arguments: '{"command":"npm test"}', done: true, ...over })

/** Render the strip over one `router-trace` answer, and let its read settle. */
async function renderTrace(body: unknown | { status: number }): Promise<HTMLElement> {
  vi.stubGlobal('fetch', vi.fn(async () =>
    typeof body === 'object' && body !== null && 'status' in body ? new Response('', body as { status: number }) : Response.json(body)))
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanup.push(() => { act(() => { root.unmount() }); container.remove() })
  await act(async () => { root.render(<RouterTrace t={t} />) })
  for (let index = 0; index < 5; index += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return container
}

it('shows each call as the tool and its arguments, never as a function body', async () => {
  const container = await renderTrace({ sessionId: 'session-router', silentTurns: 0,
    actions: [call(), call({ name: 'read', arguments: '{"path":"src/app/runtime.ts"}' })],
    intervention: { spent: 0, budget: 1, busy: false, exhausted: false } })
  const rows = container.querySelectorAll('.dt-trace-row')
  expect(rows).toHaveLength(2)
  // Newest first: the strip answers "what is it doing now", so the newest call is the first row.
  expect(rows[0]!.querySelector('.dt-trace-tool')!.textContent).toBe('read')
  expect(rows[0]!.querySelector('code')!.textContent).toBe('{"path":"src/app/runtime.ts"}')
  expect(rows[1]!.querySelector('.dt-trace-tool')!.textContent).toBe('bash')
  expect(rows[1]!.querySelector('code')!.textContent).toBe('{"command":"npm test"}')
  // No element anywhere in the strip presents the arguments as a function definition or as Python.
  expect(container.querySelector('.dt-trace')!.textContent).not.toMatch(/def |python/i)
})

it('names a call that is still running as running, and a failed one with its own failure identity', async () => {
  const container = await renderTrace({ sessionId: 'session-router', silentTurns: 2,
    actions: [call({ done: false }), call({ name: 'bash', failure: 'Error: <dur> tests failed' })],
    intervention: { spent: 1, budget: 1, busy: false, exhausted: true } })
  const outcomes = [...container.querySelectorAll('.dt-trace-row')].map(row => row.getAttribute('data-outcome'))
  // Newest first, so the failed call is on top and the one still running below it.
  expect(outcomes).toEqual(['failed', 'running'])
  // The failure text and the spent budget are both stated: a reader is never told the help is still available.
  expect(container.textContent).toContain('Error: <dur> tests failed')
  expect(container.textContent).toContain('routerTraceSpent')
  expect(container.textContent).not.toContain('routerTraceBudget(')
  expect(container.textContent).toContain('routerTraceSilent(2)')
})

it('states an unreadable trace instead of drawing an empty one', async () => {
  const container = await renderTrace({ status: 404 })
  expect(container.querySelector('.dt-iter-error')!.textContent).toContain('routerTraceError')
  // The empty-state sentence must not appear beside the error: that pairing is exactly "nothing happened".
  expect(container.textContent).not.toContain('routerTraceEmpty')
})

it('says so plainly when the Router has made no calls yet', async () => {
  const container = await renderTrace({ sessionId: 'session-router', silentTurns: 0, actions: [],
    intervention: { spent: 0, budget: 1, busy: false, exhausted: false } })
  expect(container.textContent).toContain('routerTraceEmpty')
  expect(container.querySelector('.dt-iter-error')).toBeNull()
})

it('truncates a long argument preview and marks it, so a cut value is not read as the whole one', () => {
  const long = JSON.stringify({ command: 'x'.repeat(400) })
  const line = argumentLine(long, 40)
  expect(line.length).toBe(40)
  expect(line.endsWith('…')).toBe(true)
  // A short argument survives verbatim, with its whitespace flattened rather than reinterpreted.
  expect(argumentLine('{  "a":  1 }', 40)).toBe('{ "a": 1 }')
})

it('reads an outcome from what the host observed, not from how long a call took', () => {
  expect(outcomeOf(call())).toBe('done')
  expect(outcomeOf(call({ done: false }))).toBe('running')
  // A failure wins over `done`: a call that finished by failing is not a success.
  expect(outcomeOf(call({ done: true, failure: 'Error: refused' }))).toBe('failed')
})
