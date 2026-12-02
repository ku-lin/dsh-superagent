/**
 * Cross-check the skills each role card declares against the skills this machine actually has.
 *
 * A card naming a skill nobody installed is a silent hole: the loader answers "outside this card" or "unknown",
 * and the worker is told to use a capability that does not exist. This reads the skill roots DSH's filesystem
 * provider uses, plus the built card catalog, and reports every declared name with where it resolved.
 *
 * Read-only: no host, no restart, no network.
 *
 *   node scripts/verify-role-card-skills.mjs [dshHome]
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const ROOT = path.resolve(HERE, '..')
const DSH_HOME = process.argv[2] ?? process.env.DSH_HOME ?? 'S:/deepseek_harness/.dsh'

const { DEFAULT_ROLE_CARDS } = await import(pathToFileURL(path.join(ROOT, 'lib/index.js')).href)

/** Skill roots in the order DSH's provider consults them: project, custom, user, bundled. */
function roots() {
  return [
    path.join(DSH_HOME, 'skills'),
    path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.agents', 'skills'),
    path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.deepseek-harness', 'skills'),
  ].filter(dir => dir && fs.existsSync(dir))
}

/** Skill names one root offers: a directory holding SKILL.md, or a flat markdown file. */
function namesIn(dir) {
  const names = new Set()
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))) names.add(entry.name)
      continue
    }
    if (entry.name.toLowerCase().endsWith('.md')) names.add(entry.name.slice(0, -3))
  }
  return names
}

const available = new Map()
for (const dir of roots()) for (const name of namesIn(dir)) if (!available.has(name)) available.set(name, dir)

const matches = (pattern, name) => {
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const parts = pattern.split('*').filter(Boolean)
  let at = 0
  for (const [index, part] of parts.entries()) {
    const found = name.indexOf(part, at)
    if (found < 0) return false
    if (index === 0 && !pattern.startsWith('*') && found !== 0) return false
    at = found + part.length
  }
  return pattern.endsWith('*') || at === name.length
}

let missing = 0
let declared = 0
console.log(`skill roots: ${roots().join(' | ')}\ninstalled: ${available.size} skills\n`)
for (const card of DEFAULT_ROLE_CARDS) {
  if (card.skills.length === 0) {
    console.log(`${card.id}: declares no skills (no loader is installed for this card)`)
    continue
  }
  const resolved = []
  for (const pattern of card.skills) {
    declared++
    const hits = [...available.keys()].filter(name => matches(pattern, name)).sort()
    if (hits.length === 0) {
      missing++
      resolved.push(`MISSING ${pattern}`)
    } else resolved.push(`${pattern} -> ${hits.join(',')}`)
  }
  console.log(`${card.id}: ${resolved.join(' | ')}`)
}
console.log(`\n${declared - missing}/${declared} declared patterns resolve to an installed skill`)
if (missing > 0) {
  console.log('A pattern that resolves to nothing is a card promising a capability this machine cannot load.')
  process.exitCode = 1
}