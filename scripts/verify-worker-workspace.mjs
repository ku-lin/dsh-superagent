/**
 * Verify `executor.workspace` took effect, from outside the host.
 *
 * The setting is panel-only by design (`Settings.save`'s guard refuses a non-panel origin), so this script never writes
 * it: it reads the committed value, then proves the effect on the next Worker launch — the Worker's stored `header.cwd`
 * must be that directory and the Session must be a member of that directory's Workspace.
 *
 * Usage: node scripts/verify-worker-workspace.mjs [--base http://127.0.0.1:3080] [--home <DSH_HOME>] [--expect <dir>]
 *
 * Exit: 0 verified, 2 the setting is still empty (nothing to verify yet), 1 a mismatch.
 */
import { readdirSync, readFileSync, realpathSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1] }
const base = (arg('base') ?? 'http://127.0.0.1:3080').replace(/\/$/, '')
const home = resolve(arg('home') ?? process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '~', '.dsh'))
const expected = arg('expect')
/**
 * The committed value, when the caller already knows it. `--workspace` exists for two honest uses: checking a host
 * whose management API is not reachable, and self-testing this script against a synthetic home.
 */
const supplied = arg('workspace')

const same = (left, right) => {
  const norm = value => { try { return realpathSync.native(value).replace(/[\\/]+$/, '').toLowerCase() } catch { return resolve(value).replace(/[\\/]+$/, '').toLowerCase() } }
  return norm(left) === norm(right)
}

const call = async path => {
  const response = await fetch(`${base}/orchestrator/api/${path}`, {
    headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${path} ${response.status}`)
  return await response.json()
}

const configured = supplied ?? (await call('settings'))?.blocks?.executor?.value?.workspace ?? ''
console.log(`executor.workspace = ${configured === '' ? '(empty)' : configured}`)
if (configured === '') {
  console.log('Nothing to verify yet: the panel has not written executor.workspace.')
  process.exit(2)
}
if (expected !== undefined && !same(expected, configured)) {
  console.error(`Mismatch: expected ${expected}, the host holds ${configured}`)
  process.exit(1)
}

/** The header of one Session log, decoded frame by frame because a log is concatenated Zstd frames. */
const headerOf = dir => {
  const file = readdirSync(dir).find(name => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name))
  if (file === undefined) return undefined
  const raw = readFileSync(join(dir, file))
  const starts = []
  for (let i = 0; i < raw.length - 4; i++) if (raw[i] === 0x28 && raw[i + 1] === 0xb5 && raw[i + 2] === 0x2f && raw[i + 3] === 0xfd) starts.push(i)
  if (starts.length === 0) return undefined
  const text = zstdDecompressSync(raw.subarray(starts[0], starts[1] ?? raw.length)).toString('utf8')
  const line = text.split('\n').find(entry => entry.trim().startsWith('{'))
  return line === undefined ? undefined : JSON.parse(line)
}

const sessions = join(home, 'sessions')
/** Every Session log on disk, indexed by id, so a task-board row can be resolved to its header. */
const onDisk = new Map()
if (existsSync(sessions)) {
  for (const bucket of readdirSync(sessions)) {
    const bucketPath = join(sessions, bucket)
    let entries
    try { entries = readdirSync(bucketPath, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const header = headerOf(join(bucketPath, entry.name))
      if (header?.id !== undefined) onDisk.set(String(header.id), { sessionId: String(header.id), bucket, cwd: header.cwd })
    }
  }
}

// Which Sessions are Workers: the ones this Router published (its task board names the Session it created — that id is
// `session-<uuid>`, not `worker-`), plus the ticket Executor's own `worker-<ticketId>` naming. Reading the board first is
// what keeps this honest: a directory scan alone would miss every Router-published Worker.
let published = []
try {
  const board = supplied === undefined ? await call('tasks') : undefined
  published = (board?.projects ?? []).flatMap(project => project.tasks ?? [])
    .map(task => task.sessionId).filter(sessionId => typeof sessionId === 'string')
} catch { published = [] }
const candidates = new Set([...published, ...[...onDisk.keys()].filter(id => id.startsWith('worker-'))])
const found = [...candidates].map(id => onDisk.get(id)).filter(worker => worker !== undefined)

// The Workspace that accounts for the directory: the registry's own answer, not a guess.
const registry = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
const workspace = Object.entries(registry.tables.workspaces).find(([, record]) => record.path !== undefined && same(record.path, configured))

const failures = []
if (workspace === undefined) failures.push(`no Workspace is registered for ${configured}`)
const members = workspace === undefined ? new Set() : new Set(workspace[1].sessionIds ?? [])
const workers = found.filter(worker => worker.cwd !== undefined)
const matching = workers.filter(worker => same(worker.cwd, configured))
console.log(`worker Sessions on disk: ${workers.length}; landing in ${configured}: ${matching.length}`)
for (const worker of matching.slice(-5)) {
  const member = members.has(worker.sessionId)
  console.log(`  ${member ? 'ok  ' : 'FAIL'} ${worker.sessionId} cwd=${worker.cwd} bucket=${worker.bucket}`)
  if (!member) failures.push(`${worker.sessionId} is not a member of the Workspace at ${configured}`)
}
if (matching.length === 0) failures.push(`no Worker Session landed in ${configured} yet — launch one, then re-run`)

if (failures.length > 0) { for (const failure of failures) console.error(`FAIL ${failure}`); process.exit(1) }
console.log(`VERIFIED executor.workspace -> ${configured}`)