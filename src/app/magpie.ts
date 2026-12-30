import { watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

const protocols = new Map([
  ['magpie', 'openai-completions'], ['magpie-responses', 'openai-responses'], ['magpie-anthropic', 'anthropic-messages'],
])
interface Profile { provider: string; ns: string; ref: string; baseURL: string; api: string }
interface Credentials { describe(ref: string): Promise<{ configured: boolean; source?: string }> }
interface OptionalEvents {
  on(name: 'credentials/reference-updated', listener: (ref: string) => void): () => void
  on(name: 'loader/volatile-update', listener: () => void): () => void
}
type Observation = { provider: string; revision: number }
type Result = 'response' | 'unauthorized' | 'forbidden' | 'missing' | 'failed'

/** Only host-owned, local Magpie routes may use the host's authenticated discovery. */
function profiles(ctx: Context): Profile[] {
  try {
    const routes = ctx.llm.listConfigurableProviders().filter(p => protocols.has(p.provider))
    if (!routes.length) return []
    const namespaces = ctx.get('settings')?.describe({ redactSecrets: true }) ?? []
    return routes.flatMap(({ provider, settingsNs: ns, settingsPath }) => {
      let value: unknown = namespaces.find(row => row.ns === ns)?.value
      for (const key of settingsPath) value = value && typeof value === 'object' ? Reflect.get(value, key) : undefined
      if (!value || typeof value !== 'object') return []
      const { apiKeyEnv: ref, baseURL, api } = value as Record<string, unknown>
      if (typeof ref !== 'string' || !ref || typeof api !== 'string' || protocols.get(provider) !== api
        || typeof baseURL !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):3425(?:\/v1)?\/?$/.test(baseURL)
        || (api !== 'anthropic-messages' && !/\/v1\/?$/.test(baseURL))) return []
      return [{ provider, ns, ref, baseURL, api }]
    })
  } catch { return [] }
}

/** Never resolve a secret here. The adapter resolves it at the actual request boundary. */
export class MagpieState {
  private revision = 0
  private readonly changes = new Map<string, string>()
  private readonly results = new Map<string, { result: Result; at: string }>()
  private readonly disposeListeners: (() => void)[] = []
  private watcher?: FSWatcher
  constructor(private readonly ctx: Context, private readonly lifetime: AbortSignal, private readonly invalidate: () => void) {}

  private changed(kind: string) {
    this.revision++
    this.results.clear()
    this.changes.set(kind, new Date().toISOString())
    this.invalidate()
  }

  install(directory = join(homedir(), '.config', 'magpie')) {
    if (this.disposeListeners.length) return
    const events = this.ctx as unknown as OptionalEvents
    const monitor = (routes: Profile[]) => {
      if (this.watcher || !routes.length) return
      try {
        // Watch directory entries so atomic replacements work. Never open Magpie's secret files.
        this.watcher = watch(directory, { persistent: false }, (_event, name) => {
          if (name === 'providers.json') this.changed('providers')
          if (name === 'gateway.json' || name === 'caller-keys.json') this.changed('gateway')
        })
        this.watcher.on('error', () => { this.watcher?.close(); delete this.watcher })
      } catch { /* Optional desktop integration. Live reads still work. */ }
    }
    this.disposeListeners.push(events.on('credentials/reference-updated', ref => {
      if (profiles(this.ctx).some(p => p.ref === ref)) this.changed('credential')
    }), this.ctx.on('llm/adapters-updated', () => { this.changed('adapters'); if (!this.watcher) monitor(profiles(this.ctx)) }))
    const initial = profiles(this.ctx)
    let previous = JSON.stringify(initial)
    this.disposeListeners.push(events.on('loader/volatile-update', () => {
      const routes = profiles(this.ctx)
      const current = JSON.stringify(routes)
      if (previous !== current) { previous = current; this.changed('profile'); monitor(routes) }
    }))
    monitor(initial)
  }

  dispose() {
    for (const dispose of this.disposeListeners.splice(0)) dispose()
    this.watcher?.close()
    delete this.watcher
  }

  begin(provider: string): Observation | undefined {
    return protocols.has(provider) ? { provider, revision: this.revision } : undefined
  }

  finish(attempt: Observation | undefined, failure?: { status?: number; code?: string }) {
    if (!attempt || attempt.revision !== this.revision) return
    const result = !failure ? 'response' : failure.status === 401 ? 'unauthorized' : failure.status === 403 ? 'forbidden'
      : failure.code === 'MISSING_CREDENTIAL' ? 'missing' : 'failed'
    this.results.set(attempt.provider, { result, at: new Date().toISOString() })
  }

  async status() {
    const revision = this.revision
    const routes = profiles(this.ctx)
    const credentials = this.ctx.get('credentials') as Credentials | undefined
    const descriptions = new Map<string, { configured: boolean | null; source?: string | undefined }>()
    await Promise.all([...new Set(routes.map(p => p.ref))].map(async ref => {
      descriptions.set(ref, { configured: null })
      try {
        const info = await credentials?.describe(ref)
        if (info) descriptions.set(ref, { configured: info.configured,
          source: ['file', 'env', 'project-env', 'user-env'].includes(info.source ?? '') ? info.source : 'other' })
      } catch { /* Do not forward credential-service diagnostics. */ }
    }))
    if (revision !== this.revision) return { retry: 'configuration_changed' }
    return { revision, changes: Object.fromEntries(this.changes), watching_magpie: !!this.watcher,
      routes: routes.map(p => ({ provider: p.provider, credential: descriptions.get(p.ref),
        last_request: this.results.get(p.provider) ?? null, live: `magpie/${p.provider}` })) }
  }

  async discover(provider: string, signal?: AbortSignal) {
    const profile = profiles(this.ctx).find(p => p.provider === provider)
    if (!profile) return { listing: 'unsupported' as const }
    const revision = this.revision
    const { ns, baseURL, api } = profile
    const stop = AbortSignal.any([AbortSignal.timeout(4000), this.lifetime, ...(signal ? [signal] : [])])
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(new Error('aborted'))
    try {
      stop.throwIfAborted()
      stop.addEventListener('abort', abort, { once: true })
      const [rows, registered] = await Promise.race([cancelled.promise, Promise.all([
        this.ctx.llm.discoverModels(ns, { provider, baseURL, api }, stop), this.ctx.llm.listModels(provider),
      ])])
      if (revision !== this.revision) return { listing: 'configuration_changed' as const }
      const local = new Set(registered.map(m => m.id))
      const items = rows.map(({ id }) => ({ id, registered: local.has(id) }))
      return { listing: 'ok' as const, revision, items, listed: items.length, registered_here: items.filter(m => m.registered).length }
    } catch (error) {
      const e = error as { code?: string; message?: string }
      const listing = revision !== this.revision ? 'configuration_changed' : stop.aborted ? 'aborted'
        : e?.code === 'MISSING_CREDENTIAL' ? 'missing' : /answered (401|403)\b/.test(e?.message ?? '') ? 'denied' : 'unavailable'
      return { listing }
    } finally { stop.removeEventListener('abort', abort) }
  }
}
