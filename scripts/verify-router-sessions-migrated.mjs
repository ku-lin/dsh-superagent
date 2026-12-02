/**
 * Verify (read-only) that the three heldBack Sessions really are where docs/009 claims they are not.
 *
 * Reads the live DSH home but writes nothing: bucket, header.cwd, projcache identity, and the workspace record's
 * session list. Run it any time; it never starts or stops a host.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const DSH = 'S:/deepseek_harness/.dsh'
const IDS = [
  'session-41781a8d-7fc6-41c0-8101-4ded3b9a8312',
  'session-5bffd5aa-b9cb-4d20-8bd9-6f20f690b485',
  'session-53768d05-9280-4a3b-a111-160f566512bc',
]
const TARGET = 'S:\\share\\dsh_work_place\\dsh_superagent'

function firstFrame(logPath) {
  const buf = fs.readFileSync(logPath)
  const out = zlib.zstdDecompressSync(buf)
  const text = out.toString('utf8').split('\n').filter(Boolean)
  return JSON.parse(text[0])
}

const workspaces = JSON.parse(fs.readFileSync(path.join(DSH, 'storages/workspace.json'), 'utf8'))
const records = Object.entries(workspaces.tables.workspaces).map(([id, value]) => ({ id, ...value }))
const byId = new Map(records.map(w => [w.id, w]))
const target = records.find(w => w.path.replace(/\//g, '\\').toLowerCase() === TARGET.toLowerCase())

const checks = []
const check = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id} ${name}${detail ? '  — ' + detail : ''}`)
}

check('H1', 'the Router workspace record exists for the target path', target !== undefined, target?.id)
for (const id of IDS) {
  const buckets = fs.readdirSync(path.join(DSH, 'sessions')).filter(b => fs.existsSync(path.join(DSH, 'sessions', b, id)))
  check(`H2 ${id.slice(8, 16)}`, 'lives in exactly the target bucket', buckets.length === 1 && buckets[0] === '--S-share-dsh_work_place-dsh_superagent--', buckets.join('|'))
  if (buckets.length === 1) {
    const header = firstFrame(path.join(DSH, 'sessions', buckets[0], id, 'session.v4.jsonl.zstd'))
    check(`H3 ${id.slice(8, 16)}`, 'header.cwd is the target', header.cwd?.toLowerCase() === TARGET.toLowerCase(), header.cwd)
  }
  const proj = path.join(DSH, 'storages/session_projcache/sessions', `${id}.json`)
  let cache = undefined
  if (fs.existsSync(proj)) cache = JSON.parse(fs.readFileSync(proj, 'utf8')).record
  check(`H4 ${id.slice(8, 16)}`, 'projcache identity and working directory are the target',
    cache?.identity?.cwd?.toLowerCase() === TARGET.toLowerCase() && cache?.rows?.workingDirectory?.val?.toLowerCase() === TARGET.toLowerCase(),
    cache ? JSON.stringify({ cwd: cache.identity?.cwd, wd: cache.rows?.workingDirectory?.val }) : 'no projcache file')
  check(`H5 ${id.slice(8, 16)}`, 'is a member of the target workspace', target?.sessionIds.includes(id) === true)
  const holders = [...byId.values()].filter(w => w.sessionIds.includes(id) && w.id !== target?.id)
  check(`H6 ${id.slice(8, 16)}`, 'no other workspace still lists it', holders.length === 0, holders.map(w => w.id).join(','))
}

const failed = checks.filter(c => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length) process.exitCode = 1