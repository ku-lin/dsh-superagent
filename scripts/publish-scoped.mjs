#!/usr/bin/env node
/**
 * Build (and optionally publish) the scoped npm package `@kulin/dsh-superagent` from a clean git tree.
 *
 * Why this exists: the repository keeps the package name `dsh-superagent`, because a running DSH deployment links
 * it into a profile by that name (dependency key, `dsh.profile.bundles`, and the bundle's own self-references). The
 * npm package is scoped (`@kulin/dsh-superagent`) so it can live in the owner's scope. Rather than rename the working
 * repository (which would desync a live profile until its next restart), this script exports an exact commit with
 * `git archive`, applies the rename inside that throwaway copy only, builds, packs, and publishes — so the published
 * artifact is fully reproducible from a tag and the live deployment is untouched.
 *
 * Transformations applied inside the copy (each replacement fails loudly if its anchor is missing, so drift is caught):
 *   1. `package.json` `name` → `@<scope>/dsh-superagent`.
 *   2. `cordis.patch.yml` plugin self-references (`name: dsh-superagent`, `.../github-watch`, `.../feishu-watch`).
 *   3. `README.md` / `docs/006-deployment.md` install commands → the scoped package.
 *
 * Usage:
 *   node scripts/publish-scoped.mjs --ref v1.3.0 [--scope @kulin] [--registry https://registry.npmjs.org]
 *   node scripts/publish-scoped.mjs --ref v1.3.0 --publish
 *
 * `--publish` performs the real `npm publish <tarball> --access public`; without it the script stops after `npm pack`
 * and prints the package identity (name, version, files, shasum) so a caller can verify before uploading.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'

const args = process.argv.slice(2)
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i < 0 ? def : args[i + 1] }
const flag = name => args.includes(`--${name}`)
const ref = arg('ref', 'v1.3.0')
const scope = arg('scope', '@kulin')
const registry = arg('registry', 'https://registry.npmjs.org')
const doPublish = flag('publish')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const run = (command, argv, options = {}) => {
  const result = spawnSync(command, argv, { stdio: 'inherit', shell: true, ...options })
  if (result.status !== 0) throw new Error(`${command} ${argv.join(' ')} exited ${result.status}${result.error ? ` (${String(result.error)})` : ''}`)
  return result
}
/** Run a command and return its stdout; shell so `npm.cmd` resolves on Windows. */
const capture = (command, argv, options = {}) => {
  const result = spawnSync(command, argv, { encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024, ...options })
  if (result.status !== 0) throw new Error(`${command} ${argv.join(' ')} exited ${result.status}${result.error ? ` (${String(result.error)})` : ''}`)
  return result.stdout
}
/** Replace exactly one occurrence of `find`, or fail: a silent miss would publish a package that still points at the old name. */
const replaceOnce = (text, find, replace, label) => {
  const first = text.indexOf(find)
  if (first < 0) throw new Error(`publish-scoped: anchor not found in ${label}: ${JSON.stringify(find.slice(0, 60))}`)
  if (text.indexOf(find, first + find.length) >= 0) throw new Error(`publish-scoped: anchor appears more than once in ${label}`)
  return text.slice(0, first) + replace + text.slice(first + find.length)
}
const editFile = (path, label, edit) => {
  const before = readFileSync(path, 'utf8')
  const after = edit(before, label)
  if (after === before) throw new Error(`publish-scoped: ${label} unchanged (anchor drift)`)
  writeFileSync(path, after)
}

const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const sha = execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repoRoot, encoding: 'utf8' }).trim()
console.log(`publish-scoped: exporting ${ref} (${sha}) from ${repoRoot}`)

const tmp = mkdtempSync(join(tmpdir(), 'dsh-publish-scoped-'))
try {
  // 1. Clean export of the exact commit (no working-tree edits, no ignored files such as lib/ or node_modules/).
  const archive = execFileSync('git', ['archive', '--format=tar', sha], { cwd: repoRoot, maxBuffer: 512 * 1024 * 1024 })
  const untar = spawnSync('tar', ['-xf', '-', '-C', tmp], { input: archive })
  if (untar.status !== 0) throw new Error(`tar extraction failed: ${String(untar.stderr ?? '')}`)

  const pkgText = readFileSync(join(tmp, 'package.json'), 'utf8')
  const baseName = JSON.parse(pkgText).name
  if (typeof baseName !== 'string' || baseName !== 'dsh-superagent') throw new Error(`publish-scoped: unexpected package name ${JSON.stringify(baseName)}`)
  const scoped = `${scope}/${baseName}`
  const version = JSON.parse(pkgText).version

  // 2. package.json name → scoped (targeted, keeps every other byte).
  editFile(join(tmp, 'package.json'), 'package.json', text => replaceOnce(text, `"name": "${baseName}"`, `"name": "${scoped}"`, 'package.json'))

  // 3. cordis.patch.yml plugin self-references → scoped (ids stay, only the module specifiers change).
  editFile(join(tmp, 'cordis.patch.yml'), 'cordis.patch.yml', (text, label) => {
    let next = replaceOnce(text, `name: ${baseName}/github-watch`, `name: '${scoped}/github-watch'`, label)
    next = replaceOnce(next, `name: ${baseName}/feishu-watch`, `name: '${scoped}/feishu-watch'`, label)
    next = replaceOnce(next, `name: ${baseName}\n`, `name: '${scoped}'\n`, label)
    return next
  })

  // 4. Install commands and the "not published" note in the copy's docs. Idempotent: a tree that already carries
  //    the published wording (a later tag) is only version-normalised, so the same script reproduces every tag.
  const scopedVersionRef = `${scoped}@${version}`
  const scopedPattern = scoped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const normalizeVersions = text => text.replace(new RegExp(`${scopedPattern}@[0-9A-Za-z._-]+`, 'g'), scopedVersionRef)
  const writeIfChanged = (path, before, after) => { if (after !== before) writeFileSync(path, after) }
  const publishedNote = `> **Published to npm as \`${scoped}\`.** Install it from the registry: \`npm install ${scopedVersionRef}\`. This repository keeps the name \`${baseName}\`, so the source repository and the published package intentionally differ; see *Package name and the local link* below. The local build/link steps remain for development, and a deployment switches from \`link:${baseName}\` to the scoped package at its next DSH restart.`
  const readmePath = join(tmp, 'README.md')
  {
    const before = readFileSync(readmePath, 'utf8'); let next = before
    const oldNote = '> **Not published to npm.** This repository is distributed as source; `npm install dsh-superagent` will not work. The steps below build it locally and link it into a dedicated DSH profile.'
    if (next.includes(oldNote)) next = replaceOnce(next, oldNote, publishedNote, 'README.md')
    else if (!next.includes(`> **Published to npm as \`${scoped}\`.**`)) throw new Error('publish-scoped: README.md has neither the original nor the published install note')
    if (!next.includes(`add "${scoped}@`)) next = replaceOnce(next, 'dsh plugin --profile superagent add "link:$PWD"', `dsh plugin --profile superagent add "${scopedVersionRef}"   # from npm\n# or, to run this checkout during development:\ndsh plugin --profile superagent add "link:$PWD"`, 'README.md')
    next = normalizeVersions(next)
    writeIfChanged(readmePath, before, next)
  }
  const deployDoc = join(tmp, 'docs/006-deployment.md')
  if (existsSync(deployDoc)) {
    const before = readFileSync(deployDoc, 'utf8'); let next = before
    if (!next.includes(`add "${scoped}@`)) next = replaceOnce(next, 'dsh plugin --profile superagent add "link:$PWD"', `dsh plugin --profile superagent add "${scopedVersionRef}"   # from npm\n# or, to run this checkout during development:\ndsh plugin --profile superagent add "link:$PWD"`, 'docs/006-deployment.md')
    next = normalizeVersions(next)
    writeIfChanged(deployDoc, before, next)
  }

  // 5. Build in the copy. The exported tree has no lib/ (ignored) and no node_modules, so reuse the caller's
  //    dependencies through a link, and let the package's own `build` script produce lib/ exactly as `prepublishOnly` would.
  const modules = join(repoRoot, 'node_modules')
  if (existsSync(modules)) {
    try { (await import('node:fs')).symlinkSync(modules, join(tmp, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir') }
    catch (error) { throw new Error(`publish-scoped: could not link node_modules into the copy: ${String(error)}`) }
  }
  run(npm, ['run', 'build'], { cwd: tmp, env: { ...process.env, PATH: `${join(tmp, 'node_modules', '.bin')}${delimiter}${process.env.PATH ?? ''}` } })

  // 6. Pack a real tarball (not a dry run) and read its identity.
  const packJson = capture(npm, ['pack', '--json'], { cwd: tmp })
  const packed = JSON.parse(packJson)[0]
  const tarball = join(tmp, packed.filename)
  const summary = { name: scoped, baseName, version, files: packed.entryCount, size: packed.size, unpackedSize: packed.unpackedSize, shasum: packed.shasum, integrity: packed.integrity, tarball, ref: sha }
  console.log('publish-scoped: ' + JSON.stringify(summary, null, 2))

  if (doPublish) {
    console.log(`publish-scoped: npm publish ${packed.filename} --registry ${registry} --access public`)
    run(npm, ['publish', tarball, '--registry', registry, '--access', 'public'], { cwd: tmp })
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
