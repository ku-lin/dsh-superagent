/** Runtime-local admission for Router-created workers. Tickets retain their own executor and slot accounting. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { overlaps, under } from '../core/claims.ts'
import { key } from '../core/index.ts'
import { completedWorkerTurn, workerIsBusy } from './watch-host.ts'
import { isArchived } from './archive-admission.ts'
import { meaningfulWorkerAnswer } from './worker-completion.ts'
import type { Sessions } from './sessions.ts'

type Assignment = Parameters<Sessions['createDirectWorker']>[1] & {
  depends_on?: string[] | undefined; writes?: string[] | undefined
}
type Started = { delivered: boolean; session: string; title: string; link: string; replayed: boolean }
type Refusal = { refused: string }
type Result = Started | Refusal
type Launch = () => Promise<Result & { worker?: Agent; from?: number }>
type Job = {
  id: string; request: string; signature: string; paths: string[]; parents: string[]
  owner: Agent; launch: Launch; deferred: boolean; reason: string
  receipt?: Promise<Result>; worker?: Agent; from?: number
}

// Resolve the existing prefix too: a new file below a junction must contend with its real path.
function canonical(file: string): string {
  const suffix: string[] = []
  for (let path = resolve(file); ; path = dirname(path)) {
    try { return resolve(realpathSync.native(path), ...suffix) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
      suffix.unshift(basename(path))
    }
  }
}
function scopes(directory: string, writes: string[]) {
  if (!writes.length) return []
  if (!isAbsolute(directory)) throw Error('Write scopes require an absolute workspace')
  const root = canonical(directory)
  return writes.map(raw => {
    if (/[?*\[\]\x00]/.test(raw)) throw Error('Use literal write paths, not patterns')
    const path = canonical(resolve(root, raw.replaceAll('\\', '/')))
    if (!under(path, root)) throw Error('Write scope outside workspace')
    return path
  })
}

/** Shared across batches, single creates and Router tool redecoration. Reserve before the first async launch step. */
export class DirectDispatch {
  private readonly jobs = new Map<string, Job>()
  private readonly finished = new Map<string, boolean>()
  private readonly starting = new Set<Promise<Result>>()
  private timer?: ReturnType<typeof setTimeout> | undefined
  constructor(private readonly ctx: Context, private readonly lifetime: AbortSignal,
    private readonly limit: () => number, private readonly paused: () => boolean,
    private readonly allowed: (router: Agent) => boolean,
    private readonly notify: (router: Agent, request: string, reason: string) => void) {
    lifetime.addEventListener('abort', () => { clearTimeout(this.timer); this.jobs.clear() }, { once: true })
  }
  async drain() { await Promise.allSettled(this.starting) }

  async submit(router: Agent, tasks: Assignment[], workspace: string, launch: (task: Assignment) => ReturnType<Launch>) {
    const id = (request: string) => key(router.id, request)
    const batch = new Map(tasks.map(task => [id(task.request_id), task]))
    const seen = new Set<string>(), visiting = new Set<string>()
    const visit = (name: string): void => {
      if (seen.has(name)) return
      if (visiting.has(name)) throw Error('Dependency cycle')
      const task = batch.get(name)
      if (!task && !this.jobs.has(name) && !this.finished.has(name)) throw Error('Unknown dependency')
      visiting.add(name)
      for (const parent of task?.depends_on ?? []) visit(id(parent))
      visiting.delete(name); seen.add(name)
    }
    // No partial launch for an invalid graph. Existing jobs cannot depend on a future submission.
    for (const name of batch.keys()) visit(name)
    const entries = tasks.map(task => {
      const name = id(task.request_id)
      const directory = task.directory || workspace || router.session.header.cwd || ''
      const paths = scopes(directory, task.writes ?? [])
      const parents = (task.depends_on ?? []).map(id)
      const signature = key(directory, task.title, task.text, task.role_card_id ?? '', JSON.stringify(task.model ?? null),
        JSON.stringify(task.routing ?? null), JSON.stringify(paths), JSON.stringify(parents))
      const prior = this.jobs.get(name)
      const job: Job = { id: name, request: task.request_id, signature, paths, parents, owner: router,
        launch: () => launch(task), deferred: false, reason: 'capacity' }
      return { job: prior ?? job, replayed: !!prior, conflict: !!prior && prior.signature !== signature }
    })
    for (const { job, replayed } of entries) if (!replayed) {
      this.finished.delete(job.id)
      this.jobs.set(job.id, job)
    }
    this.pump()
    return Promise.all(entries.map(async ({ job, replayed, conflict }) => {
      const request_id = job.request
      if (conflict) return { request_id, refused: 'This request_id already names a different task or role card' }
      if (!job.receipt) {
        job.deferred = true
        return { request_id, stage: 'queued', queued: true, delivered: false, replayed, reason: job.reason }
      }
      const result = await job.receipt
      if ('refused' in result) return { request_id, ...result }
      if (replayed && isArchived(this.ctx, result.session)) return { request_id, refused: 'This worker is archived' }
      return { request_id, ...result, stage: 'started', replayed: replayed || result.replayed }
    }))
  }

  private finish(job: Job, ok: boolean, refusal?: string) {
    if (this.jobs.get(job.id) !== job) return
    this.jobs.delete(job.id)
    this.finished.set(job.id, ok)
    if (refusal && job.deferred) this.notify(job.owner, job.request, refusal)
    queueMicrotask(() => this.pump())
  }
  private observe(job: Job) {
    const worker = job.worker!
    if (this.lifetime.aborted || this.jobs.get(job.id) !== job) return
    if (this.ctx.agents.get(worker.id) !== worker) return this.finish(job, false)
    if (worker.status !== 'idle') {
      // whenIdle can refer to an earlier turn. Never spin on a resolved promise if a new turn is running.
      void worker.whenIdle().then(() => {
        if (worker.status === 'idle') this.observe(job)
        else this.wakeLater()
      }, () => this.finish(job, false))
      return
    }
    // A turn ending is not sufficient while inbox items or background jobs are still outstanding.
    if (workerIsBusy(this.ctx, worker)) { this.wakeLater(); return }
    let ok = false
    try {
      const end = completedWorkerTurn(worker.session.snapshotEvents(), job.from!)
      ok = !!end && meaningfulWorkerAnswer(end.answer)
    } catch { /* Missing evidence cannot unlock a dependency. */ }
    this.finish(job, ok)
  }
  private wakeLater() {
    if (this.timer || this.lifetime.aborted) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      for (const job of this.jobs.values()) if (job.worker?.status === 'idle') this.observe(job)
      this.pump()
    }, 500)
    this.timer.unref?.()
  }
  private pump() {
    if (this.lifetime.aborted || !this.jobs.size) return
    const active = [...this.jobs.values()].filter(job => job.receipt)
    const max = this.limit()
    // Map order is FIFO among ready jobs. Do not let a dependency block its own prerequisite.
    for (const job of this.jobs.values()) {
      if (job.receipt) continue
      const reject = (refused: string) => {
        job.receipt = Promise.resolve({ refused }); this.finish(job, false, refused)
      }
      if (!this.allowed(job.owner)) { reject('Router no longer active'); continue }
      if (job.parents.some(parent => this.finished.get(parent) === false)) { reject('Dependency did not complete'); continue }
      if (job.parents.some(parent => !this.finished.get(parent))) { job.reason = 'dependency'; continue }
      if (this.paused()) { job.reason = 'paused'; this.wakeLater(); continue }
      if (active.length >= max) { job.reason = 'capacity'; this.wakeLater(); continue }
      if (active.some(other => other.paths.some(a => job.paths.some(b => overlaps(a, b))))) { job.reason = 'write-conflict'; continue }
      active.push(job)
      const receipt = this.run(job)
      job.receipt = receipt
      this.starting.add(receipt)
      void receipt.then(() => this.starting.delete(receipt))
    }
  }
  private async run(job: Job): Promise<Result> {
    try {
      const { worker, from, ...result } = await job.launch()
      if ('refused' in result) { this.finish(job, false, result.refused); return result }
      job.worker = worker!; job.from = from!
      this.observe(job)
      return result
    } catch (error) {
      const refused = error instanceof Error ? error.message : String(error)
      this.finish(job, false, refused)
      return { refused }
    }
  }
}
