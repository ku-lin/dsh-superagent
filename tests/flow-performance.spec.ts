// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { mountSessionLinks } from '../src/client/session-links.ts'
import { visiblePoll } from '../src/client/visible-poll.ts'
import { loadRouterState } from '../src/client/router-control.ts'
import { loadRouterSnapshot } from '../src/client/router-sessions-client.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(stop => stop())
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren()
})
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

it('ignores unrelated UI mutations, handles streaming text, new transcripts and disposal', async () => {
  const titles = vi.fn(async () => [{ sessionId: 'w', title: 'Worker Long' }, { sessionId: 's', title: 'Worker' }])
  const open = vi.fn()
  const stop = mountSessionLinks(open, titles); cleanups.push(stop)
  expect(titles).not.toHaveBeenCalled()
  document.body.innerHTML = '<aside></aside><main><div data-slot="conversation.chat.flow"><a>Worker</a></div></main>'
  const flow = document.querySelector('[data-slot]')!
  flow.append(...Array.from({ length: 1000 }, () => document.createTextNode('ordinary text')))
  await flush(); expect(titles).toHaveBeenCalledTimes(1)
  const aside = document.querySelector('aside')!
  const walks = vi.spyOn(document, 'createTreeWalker')
  for (let i = 0; i < 40; i++) { aside.append(document.createElement('span')); await flush() }
  // jsdom also walks the document for selector matching; count transcript text traversals only.
  expect(walks.mock.calls.filter(([root, mask]) => root === flow && mask === NodeFilter.SHOW_TEXT)).toHaveLength(0)
  const text = document.createTextNode('part'); flow.append(text); await flush()
  text.data = 'look: Worker Long'; await flush()
  expect(flow.querySelectorAll('button')).toHaveLength(1)
  flow.querySelector('button')!.click(); expect(open).toHaveBeenCalledWith('w')
  expect(flow.querySelector('a')!.textContent).toBe('Worker')
  document.querySelector('main')!.innerHTML = '<div data-slot="conversation.chat.flow"><p>Worker</p></div>'
  await flush(); expect(document.querySelector('button')?.textContent).toBe('Worker')
  stop(); expect(document.querySelector('button')).toBeNull()
})

it('pauses display reads while hidden, resumes immediately, and never overlaps slow reads', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const show = (value: boolean) => { hidden.mockReturnValue(!value); document.dispatchEvent(new Event('visibilitychange')) }
  let done!: () => void
  const read = vi.fn(() => new Promise<void>(resolve => { done = resolve }))
  const stop = visiblePoll(read, 1000); cleanups.push(stop)
  await vi.advanceTimersByTimeAsync(5000); expect(read).not.toHaveBeenCalled()
  show(true); show(false); show(true); await vi.advanceTimersByTimeAsync(5000); expect(read).toHaveBeenCalledTimes(1)
  done(); await vi.advanceTimersByTimeAsync(1000); expect(read).toHaveBeenCalledTimes(2)
  show(false); done(); await vi.advanceTimersByTimeAsync(5000); expect(read).toHaveBeenCalledTimes(2)
  show(true); expect(read).toHaveBeenCalledTimes(3); stop(); done(); await vi.advanceTimersByTimeAsync(5000)
  expect(read).toHaveBeenCalledTimes(3)
})

it('reads the master and session rows together with one catalog request', async () => {
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('router-sessions')
    ? { masterId: 'current', items: [{ sessionId: 'current' }] } : { masterId: 'old', router: { paused: false } }))
  vi.stubGlobal('fetch', fetch)
  const snapshot = loadRouterSnapshot()
  expect((await loadRouterState(snapshot)).masterId).toBe('current')
  expect((await snapshot).items[0]?.sessionId).toBe('current'); expect(fetch).toHaveBeenCalledTimes(2)
})
