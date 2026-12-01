/**
 * Self-test for scripts/verify-worker-workspace.mjs: builds a synthetic DSH_HOME (a Workspace record plus a real
 * Zstd-framed Session log) and checks the verifier's three answers 鈥?verified, not-a-member, empty setting.
 *
 * Usage: node scripts/verify-worker-workspace.test.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

const script = new URL('./verify-worker-workspace.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const dir = mkdtempSync(join(tmpdir(), 'verify-worker-workspace-'))
const target = join(dir, 'dsh_superagent')
const worker = 'worker-selftest'
const frame = Buffer.from(JSON.stringify({ version: 4, id: worker, createdAt: 1, cwd: target,
  delegationDepth: 0, agentPreset: 'dsh-superagent-worker' }) + '\n', 'utf8')

const layout = ({ member, cwd }) => {
  rmSync(join(dir, 'sessions'), { recursive: true, force: true })
  const sessionDir = join(dir, 'sessions', '--bucket--', worker)
  mkdirSync(sessionDir, { recursive: true })
  const header = zstdCompressSync(Buffer.from(JSON.stringify({ ...JSON.parse(frame.toString()), cwd }), 'utf8'))
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.concat([header, Buffer.from('')]))
  mkdirSync(join(dir, 'storages'), { recursive: true })
  writeFileSync(join(dir, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 2 },
    global: { workspaceIds: ['ws-1'], archivedSessionIds: [] },
    tables: { workspaces: { 'ws-1': { path: target, title: 'Router', sessionIds: member ? [worker] : [] } } } }, null, 2))
}
const run = (...extra) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, '--home', dir, ...extra], { encoding: 'utf8', stdio: 'pipe' }) }
  } catch (error) { return { code: error.status ?? 1, out: String(error.stdout ?? '') + String(error.stderr ?? '') } }
}

const failures = []
try {
  mkdirSync(target, { recursive: true })

  layout({ member: true, cwd: target })
  const ok = run('--workspace', target)
  if (ok.code !== 0 || !ok.out.includes('VERIFIED')) failures.push(`expected VERIFIED, got ${ok.code}: ${ok.out}`)

  layout({ member: false, cwd: target })
  const notMember = run('--workspace', target)
  if (notMember.code !== 1 || !notMember.out.includes('not a member')) failures.push(`expected not-a-member, got ${notMember.code}: ${notMember.out}`)

  layout({ member: true, cwd: join(dir, 'elsewhere') })
  const wrongCwd = run('--workspace', target)
  if (wrongCwd.code !== 1 || !wrongCwd.out.includes('no Worker Session landed')) failures.push(`expected no-landing, got ${wrongCwd.code}: ${wrongCwd.out}`)

  const empty = run('--workspace', '')
  if (empty.code !== 2) failures.push(`expected exit 2 for an empty setting, got ${empty.code}: ${empty.out}`)

  const mismatch = run('--workspace', target, '--expect', join(dir, 'other'))
  if (mismatch.code !== 1 || !mismatch.out.includes('Mismatch')) failures.push(`expected a mismatch, got ${mismatch.code}: ${mismatch.out}`)
} finally { rmSync(dir, { recursive: true, force: true }) }

if (failures.length > 0) { for (const failure of failures) console.error(`FAIL ${failure}`); process.exit(1) }
console.log('verify-worker-workspace self-test: 5/5 answers as designed')