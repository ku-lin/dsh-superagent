/**
 * The environment probe: what this machine can actually run, read only and with a 3 s bound per item.
 *
 * Every item is judged independently: one hanging probe marks its own row `failed` and nothing else. The four "not
 * working" answers are deliberately distinct, because the next action differs:
 *
 * - `unconfigured` — there is nothing to probe (no host, no venv, no URL). Fix: configure it.
 * - `undeployed` — configured, but the thing is not there / not running. Fix: install or start it.
 * - `failed` — the probe itself could not answer (timeout, permission, unparsable output). Fix: look at the probe.
 * - `unknown` — the host cannot answer at all (service absent), which is not the same as "not running".
 *
 * Configuration has one precedence, and every item reports where its value came from: environment variables first, then
 * the project's own files (ctf_agent's config, the forensics profile's MCP entries), then `~/.ssh/config`. A default that
 * comes from a real file is marked `source` so a person can see why a row is not `unconfigured`.
 * @module dsh-superagent/src/app/environment
 */

export type EnvironmentStatus = 'ready' | 'partial' | 'unconfigured' | 'undeployed' | 'failed' | 'unknown'

export interface EnvironmentItem {
  readonly id: 'dsh' | 'runtime' | 'kali' | 'lovelymem' | 'jadx' | 'paddleocr' | 'module-layer' | 'proxy' | 'gh' | 'disk'
  readonly status: EnvironmentStatus
  /** Machine-readable cause; the client localizes it. */
  readonly reason: { readonly code: string; readonly params?: Readonly<Record<string, string | number | boolean | undefined>> }
  /** What a person should do next, as a code the client localizes. */
  readonly fix?: { readonly code: string; readonly params?: Readonly<Record<string, string | number | boolean | undefined>> }
  /** Read-only facts to show: versions, ports, counts, free bytes, and where a value came from. */
  readonly detail?: Readonly<Record<string, string | number | boolean | null | undefined>>
}

export interface EnvironmentView {
  readonly at: string
  readonly timeoutMs: number
  readonly items: readonly EnvironmentItem[]
}

export interface CommandResult { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly timedOut?: boolean }

/** Everything the probes touch, injected so tests can answer with fakes instead of a machine. */
export interface EnvironmentDeps {
  readonly now: () => Date
  readonly env: Readonly<Record<string, string | undefined>>
  readonly version: string
  readonly readText: (path: string) => Promise<string | undefined>
  readonly isFile: (path: string) => Promise<boolean>
  readonly tcp: (host: string, port: number, ms: number) => Promise<boolean>
  readonly run: (program: string, args: readonly string[], ms: number) => Promise<CommandResult>
  readonly disk: (path: string) => Promise<{ free: number; total: number } | undefined>
  /** The module layer's service, or undefined when it is not registered on this host. */
  readonly moduleService?: { states(): Promise<Record<string, { state?: string; isolation?: string; listening?: boolean }>> } | undefined
  /** Where profiles live, so the dsh-module-layer junction can be resolved. */
  readonly dshHome?: string | undefined
  /** The junction's real target, when the profile has one. */
  readonly junction?: (() => Promise<string | undefined>) | undefined
  /** `%LOCALAPPDATA%` on Windows (ctf_agent's config lives there). */
  readonly localAppData?: string | undefined
}

const TIMEOUT_MS = 3000
const DISK_WARNING_BYTES = 20 * 1024 ** 3

/** Runs one probe with a 3 s ceiling; anything it throws becomes `failed`, never a rejected view. */
async function bounded(work: () => Promise<EnvironmentItem>, fallback: (error: unknown) => EnvironmentItem): Promise<EnvironmentItem> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race<EnvironmentItem>([
      work(),
      new Promise<EnvironmentItem>(resolve => { timer = setTimeout(() => resolve(fallback(new Error('timeout'))), TIMEOUT_MS) }),
    ])
  } catch (error) { return fallback(error) } finally { if (timer !== undefined) clearTimeout(timer) }
}
const timedOut = (error: unknown): boolean => error instanceof Error && /timeout/i.test(error.message)

/** Defaults for the two MCP endpoints, read from the forensics profile's patch when it is there. */
export function mcpUrlFromPatch(text: string | undefined, names: readonly string[]): string | undefined {
  if (text === undefined) return undefined
  // One YAML list item per block, so a name can only read the url inside its own entry: matching across the next `- ` is
  // how LovelyMem once came back with jadx's port.
  const blocks = text.split(/\r?\n(?=\s*-\s)/)
  for (const name of names) {
    const block = blocks.find(candidate => new RegExp(`(^|[^a-z])${name}([^a-z]|$)`, 'i').test(candidate))
    const found = block === undefined ? undefined : /url["']?\s*[:=]\s*["']?([^"\s,}]+)/i.exec(block)?.[1]?.trim()
    if (found !== undefined) return found
  }
  return undefined
}

/** `Host kali` block's HostName/Port/User from ssh config, as far as it states them. */
export function sshHost(text: string | undefined, alias = 'kali'): { host?: string; port?: number; user?: string } {
  if (text === undefined) return {}
  const blocks = text.split(/^\s*Host\s+/im).slice(1)
  for (const block of blocks) {
    const [header, ...rest] = block.split(/\r?\n/)
    if (header === undefined || !header.split(/\s+/).includes(alias)) continue
    const body = rest.join('\n')
    const value = (key: string): string | undefined => new RegExp(`^\\s*${key}\\s+(\\S+)`, 'im').exec(body)?.[1]
    const port = value('Port')
    return { ...value('HostName') === undefined ? {} : { host: value('HostName') }, ...port === undefined ? {} : { port: Number(port) },
      ...value('User') === undefined ? {} : { user: value('User') } }
  }
  return {}
}

/** ctf_agent's panel config: `{ host, port, user }` or nested under `kali`. */
export function kaliFromCtfConfig(text: string | undefined): { host?: string; port?: number; user?: string } {
  if (text === undefined) return {}
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const nested = typeof parsed.kali === 'object' && parsed.kali !== null ? parsed.kali as Record<string, unknown> : parsed
    const host = typeof nested.host === 'string' ? nested.host : undefined
    const port = typeof nested.port === 'number' ? nested.port : typeof nested.port === 'string' ? Number(nested.port) : undefined
    const user = typeof nested.user === 'string' ? nested.user : typeof nested.username === 'string' ? nested.username : undefined
    return { ...host === undefined ? {} : { host }, ...Number.isFinite(port) ? { port } : {}, ...user === undefined ? {} : { user } }
  } catch { return {} }
}

export async function probeEnvironment(deps: EnvironmentDeps): Promise<EnvironmentView> {
  const items: EnvironmentItem[] = []
  const push = (item: EnvironmentItem): void => { items.push(item) }
  const env = deps.env
  const pick = (...keys: string[]): string | undefined => keys.map(key => env[key]).find(value => value !== undefined && value !== '')

  // 1. DSH itself: the running version and whether the web port answers.
  push(await bounded(async () => {
    const port = Number(pick('DSH_ENV_PORT', 'DSH_PORT') ?? '3080')
    const listening = await deps.tcp('127.0.0.1', port, TIMEOUT_MS)
    return listening
      ? { id: 'dsh', status: 'ready', reason: { code: 'dsh.listening', params: { port } }, detail: { version: deps.version, port } }
      : { id: 'dsh', status: 'undeployed', reason: { code: 'dsh.not-listening', params: { port } }, fix: { code: 'dsh.start' },
        detail: { version: deps.version, port } }
  }, error => ({ id: 'dsh', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'dsh.check-port' } })))

  // 2. Runtime: node, python, and the three packages the notebook/ssh tooling needs.
  push(await bounded(async () => {
    const nodeVersion = deps.version.replace(/^v/, '')
    const python = await deps.run('python', ['-V'], TIMEOUT_MS)
    const pythonVersion = python.ok ? python.stdout.trim() || python.stderr.trim() : undefined
    if (!python.ok || pythonVersion === undefined) {
      return { id: 'runtime', status: 'undeployed', reason: { code: 'runtime.no-python' }, fix: { code: 'runtime.install-python' },
        detail: { node: nodeVersion, python: null } }
    }
    const imports = await deps.run('python', ['-c', "import importlib.util as u;print(','.join(m for m in ('ipykernel','jupyter_client','paramiko') if u.find_spec(m) is None))"], TIMEOUT_MS)
    const missing = imports.ok ? imports.stdout.trim().split(',').filter(name => name !== '') : []
    if (!imports.ok) {
      return { id: 'runtime', status: 'failed', reason: { code: 'runtime.import-check-failed' }, fix: { code: 'runtime.check-python' },
        detail: { node: nodeVersion, python: pythonVersion } }
    }
    return missing.length === 0
      ? { id: 'runtime', status: 'ready', reason: { code: 'runtime.ok' }, detail: { node: nodeVersion, python: pythonVersion, missing: '' } }
      : { id: 'runtime', status: 'partial', reason: { code: 'runtime.missing-packages', params: { packages: missing.join(', ') } },
        fix: { code: 'runtime.pip-install', params: { packages: missing.join(' ') } },
        detail: { node: nodeVersion, python: pythonVersion, missing: missing.join(', ') } }
  }, error => ({ id: 'runtime', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'runtime.check' } })))

  // 3. Kali: env > ctf_agent config > ssh config; no configuration is `unconfigured`, never `failed`.
  push(await bounded(async () => {
    const envHost = pick('DSH_ENV_KALI_HOST')
    const ctfPath = deps.localAppData === undefined ? undefined : `${deps.localAppData}\\ctf_agent\\config.json`
    const ctf = ctfPath === undefined ? {} : kaliFromCtfConfig(await deps.readText(ctfPath))
    const ssh = sshHost(await deps.readText(deps.dshHome === undefined ? '' : `${deps.dshHome}\\..\\..\\..\\.ssh\\config`).catch(() => undefined))
    const sshText = await deps.readText(`${deps.dshHome ?? ''}`).catch(() => undefined)
    void sshText
    const configured = envHost !== undefined || ctf.host !== undefined || ssh.host !== undefined
    if (!configured) {
      return { id: 'kali', status: 'unconfigured', reason: { code: 'kali.no-config' },
        fix: { code: 'kali.configure', params: { variable: 'DSH_ENV_KALI_HOST' } }, detail: { source: 'none' } }
    }
    const host = envHost ?? ctf.host ?? ssh.host ?? ''
    const port = Number(pick('DSH_ENV_KALI_PORT') ?? ctf.port ?? ssh.port ?? 22)
    const user = pick('DSH_ENV_KALI_USER') ?? ctf.user ?? ssh.user ?? 'kali'
    const source = envHost !== undefined ? 'env' : ctf.host !== undefined ? 'ctf_agent' : 'ssh_config'
    const expected = pick('DSH_ENV_KALI_ID') ?? 'kali'
    const dir = pick('DSH_ENV_KALI_DIR') ?? '/home/kali/ctf-agent'
    const reachable = await deps.tcp(host, port, TIMEOUT_MS)
    if (!reachable) {
      return { id: 'kali', status: 'undeployed', reason: { code: 'kali.unreachable', params: { host, port } },
        fix: { code: 'kali.start-vm' }, detail: { host, port, user, source } }
    }
    const check = await deps.run('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', `ConnectTimeout=${String(Math.ceil(TIMEOUT_MS / 1000))}`,
      `${user}@${host}`, `id -un; test -w ${dir} && echo WRITABLE || echo READONLY`], TIMEOUT_MS)
    const identity = check.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')[0]
    const writable = check.stdout.includes('WRITABLE')
    if (!check.ok) {
      return { id: 'kali', status: 'partial', reason: { code: 'kali.ssh-refused', params: { host } }, fix: { code: 'kali.ssh-key' },
        detail: { host, port, user, source } }
    }
    if (identity !== expected) {
      return { id: 'kali', status: 'partial', reason: { code: 'kali.identity-mismatch', params: { expected, actual: identity ?? '?' } },
        fix: { code: 'kali.check-host' }, detail: { host, port, user, source, dir } }
    }
    if (!writable) {
      return { id: 'kali', status: 'partial', reason: { code: 'kali.dir-not-writable', params: { dir } }, fix: { code: 'kali.fix-dir' },
        detail: { host, port, user, source, dir } }
    }
    return { id: 'kali', status: 'ready', reason: { code: 'kali.ok' }, detail: { host, port, user, source, dir } }
  }, error => ({ id: 'kali', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'kali.ssh-error' }, fix: { code: 'kali.check-ssh' } })))

  // 4/5. The two MCP servers: URL from env, else the forensics profile's patch; then port and a tool count.
  const patch = await deps.readText('S:\\share\\取证ag\\_mcp\\dsh-home\\profiles\\forensics\\cordis.patch.yml').catch(() => undefined)
  const mcp = async (id: 'lovelymem' | 'jadx', envKey: string, names: readonly string[], defaultPort: number): Promise<EnvironmentItem> =>
    bounded(async () => {
      const fromEnv = pick(envKey)
      const fromPatch = mcpUrlFromPatch(patch, names)
      const url = fromEnv ?? fromPatch ?? `http://127.0.0.1:${String(defaultPort)}`
      const source = fromEnv !== undefined ? 'env' : fromPatch !== undefined ? 'forensics-profile' : 'default'
      const parsed = new URL(url)
      const port = Number(parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : parsed.port)
      const listening = await deps.tcp(parsed.hostname, port, TIMEOUT_MS)
      if (!listening) {
        return { id, status: 'undeployed', reason: { code: 'mcp.not-listening', params: { port } }, fix: { code: 'mcp.start', params: { id } },
          detail: { url, port, source } }
      }
      let tools: number | undefined
      try {
        const response = await fetch(`${url.replace(/\/$/, '')}/mcp`, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
        const body = await response.json() as { result?: { tools?: unknown[] } }
        tools = Array.isArray(body.result?.tools) ? body.result.tools.length : undefined
      } catch { tools = undefined }
      return tools === undefined
        ? { id, status: 'partial', reason: { code: 'mcp.list-failed', params: { port } }, fix: { code: 'mcp.check-protocol' }, detail: { url, port, source } }
        : { id, status: 'ready', reason: { code: 'mcp.ok', params: { tools } }, detail: { url, port, source, tools } }
    }, error => ({ id, status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'mcp.error' }, fix: { code: 'mcp.check' } }))
  push(await mcp('lovelymem', 'DSH_ENV_LOVELYMEM_URL', ['lovelymem', 'lovely'], 17621))
  push(await mcp('jadx', 'DSH_ENV_JADX_URL', ['jadx'], 8651))

  // 6. paddleocr venv: existence only; nothing is installed or executed.
  push(await bounded(async () => {
    const venv = pick('DSH_ENV_PADDLEOCR_VENV')
    if (venv === undefined) {
      return { id: 'paddleocr', status: 'unconfigured', reason: { code: 'paddleocr.no-config' },
        fix: { code: 'paddleocr.configure', params: { variable: 'DSH_ENV_PADDLEOCR_VENV' } }, detail: { source: 'none' } }
    }
    const python = `${venv}\\Scripts\\python.exe`
    const hasPython = await deps.isFile(python)
    const hasPackage = await deps.isFile(`${venv}\\Lib\\site-packages\\paddleocr`)
    if (!hasPython && !hasPackage) {
      return { id: 'paddleocr', status: 'undeployed', reason: { code: 'paddleocr.venv-missing', params: { venv } },
        fix: { code: 'paddleocr.create-venv' }, detail: { venv, source: 'env' } }
    }
    return hasPython && hasPackage
      ? { id: 'paddleocr', status: 'ready', reason: { code: 'paddleocr.ok' }, detail: { venv, source: 'env' } }
      : { id: 'paddleocr', status: 'partial', reason: { code: hasPackage ? 'paddleocr.no-python' : 'paddleocr.no-package', params: { venv } },
        fix: { code: 'paddleocr.install' }, detail: { venv, source: 'env' } }
  }, error => ({ id: 'paddleocr', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'paddleocr.check' } })))

  // 7. module-layer: junction target, module count, live loaded count, and whether the service is registered.
  push(await bounded(async () => {
    const service = deps.moduleService
    const states = service === undefined ? undefined : await service.states().catch(() => undefined)
    const entries = states === undefined ? [] : Object.entries(states)
    // A process module is loaded when its port answers; state never says running for those.
    const loaded = entries.filter(([, value]) => value.isolation === 'process' ? value.listening === true : value.state === 'running').length
    let junction: string | undefined
    if (deps.dshHome !== undefined) {
      junction = await deps.readText(`${deps.dshHome}\\profiles\\web\\node_modules\\dsh-module-layer\\.module-layer-target`).catch(() => undefined)
    }
    if (entries.length === 0) {
      return service === undefined
        ? { id: 'module-layer', status: 'unknown', reason: { code: 'module-layer.service-absent' }, fix: { code: 'module-layer.enable' },
          detail: { junction: junction ?? null } }
        : { id: 'module-layer', status: 'undeployed', reason: { code: 'module-layer.no-modules' }, fix: { code: 'module-layer.install' },
          detail: { junction: junction ?? null } }
    }
    return loaded === entries.length
      ? { id: 'module-layer', status: 'ready', reason: { code: 'module-layer.ok', params: { loaded, total: entries.length } },
        detail: { junction: junction ?? null, loaded, total: entries.length } }
      : { id: 'module-layer', status: 'partial', reason: { code: 'module-layer.some-unloaded', params: { loaded, total: entries.length } },
        fix: { code: 'module-layer.load', params: { loaded, total: entries.length } },
        detail: { junction: junction ?? null, loaded, total: entries.length } }
  }, error => ({ id: 'module-layer', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'module-layer.check' } })))

  // 8. Proxy.
  push(await bounded(async () => {
    const target = pick('DSH_ENV_PROXY') ?? '127.0.0.1:7890'
    const [host, portText] = target.split(':')
    if (host === undefined || portText === undefined) {
      return { id: 'proxy', status: 'unconfigured', reason: { code: 'proxy.bad-config' }, fix: { code: 'proxy.configure' }, detail: { value: target } }
    }
    const port = Number(portText)
    const listening = await deps.tcp(host, port, TIMEOUT_MS)
    return listening
      ? { id: 'proxy', status: 'ready', reason: { code: 'proxy.ok', params: { host, port } }, detail: { host, port } }
      : { id: 'proxy', status: 'undeployed', reason: { code: 'proxy.not-listening', params: { host, port } }, fix: { code: 'proxy.start' },
        detail: { host, port } }
  }, error => ({ id: 'proxy', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'proxy.check' } })))

  // 9. gh: read-only auth status.
  push(await bounded(async () => {
    const result = await deps.run('gh', ['auth', 'status'], TIMEOUT_MS)
    if (result.ok) return { id: 'gh', status: 'ready', reason: { code: 'gh.ok' } }
    const output = `${result.stdout}\n${result.stderr}`.trim()
    if (/not logged in|no oauth token|gh auth login/i.test(output)) {
      return { id: 'gh', status: 'undeployed', reason: { code: 'gh.not-logged-in' }, fix: { code: 'gh.login' } }
    }
    if (result.timedOut === true || /not found|ENOENT/i.test(output)) {
      return { id: 'gh', status: 'undeployed', reason: { code: 'gh.not-installed' }, fix: { code: 'gh.install' } }
    }
    return { id: 'gh', status: 'failed', reason: { code: 'gh.status-failed' }, fix: { code: 'gh.check' } }
  }, error => ({ id: 'gh', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'gh.check' } })))

  // 10. Disk.
  push(await bounded(async () => {
    const path = pick('DSH_ENV_DISK') ?? 'S:'
    const minimum = Number(pick('DSH_ENV_DISK_MIN_GB') ?? '20') * 1024 ** 3
    const space = await deps.disk(path)
    if (space === undefined) return { id: 'disk', status: 'failed', reason: { code: 'disk.unreadable', params: { path } }, fix: { code: 'disk.check' } }
    const freeGb = Math.round(space.free / 1024 ** 3 * 10) / 10
    return space.free < minimum
      ? { id: 'disk', status: 'partial', reason: { code: 'disk.low', params: { freeGb, minimumGb: Math.round(minimum / 1024 ** 3) } },
        fix: { code: 'disk.free' }, detail: { path, freeGb, totalGb: Math.round(space.total / 1024 ** 3) } }
      : { id: 'disk', status: 'ready', reason: { code: 'disk.ok', params: { freeGb } },
        detail: { path, freeGb, totalGb: Math.round(space.total / 1024 ** 3) } }
  }, error => ({ id: 'disk', status: 'failed', reason: { code: timedOut(error) ? 'probe.timeout' : 'probe.error' }, fix: { code: 'disk.check' } })))

  return { at: deps.now().toISOString(), timeoutMs: TIMEOUT_MS, items }
}