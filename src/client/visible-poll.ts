/** Display-only reads: skip hidden tabs, avoid overlap and refresh on return. */
export function visiblePoll(read: () => Promise<void>, interval: number | (() => number)): () => void {
  let disposed = false
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = (): void => {
    clearTimeout(timer)
    if (disposed || document.hidden || running) return
    running = true
    const done = (): void => {
      running = false
      if (!disposed && !document.hidden) timer = setTimeout(run, typeof interval === 'function' ? interval() : interval)
    }
    void read().then(done, done)
  }
  document.addEventListener('visibilitychange', run)
  run()
  return () => { disposed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', run) }
}
