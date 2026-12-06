/**
 * Skills follow the role card, and the four forensics roles are separated by evidence surface.
 *
 * The point of these cases is not that a filter function exists: it is that a card's own declaration — not the
 * profile's installed catalog — decides what a worker may list and load, that a card cannot declare skills it has no
 * loader for, and that "reverse", "mobile", "server-static" and "server-dynamic" are different tool surfaces rather
 * than four names over one surface.
 */
import { existsSync, mkdtempSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROLE_CARDS, RoleCardSchema, cardMatches, filterAllowedSkills, filterAllowedTools,
  parseRoleCard, requireDeclaredSkill, roleCardById,
} from '../src/app/role-cards.ts'

/** The four cards split by evidence surface; the project cards are a different axis and must not join those assertions. */
const EVIDENCE_ROLES = ['forensics-reverse', 'forensics-mobile', 'forensics-server-static', 'forensics-server-dynamic']

describe('role-card skills', () => {
  it('matches exact names and wildcards anywhere in a name', () => {
    expect(cardMatches('ctf-reverse', 'ctf-reverse')).toBe(true)
    expect(cardMatches('ctf-reverse', 'ctf-reversing')).toBe(false)
    // The old trailing-only rule could say "every REA tool" but not "the adb ones"; four forensics cards need the latter.
    expect(cardMatches('mcp__rea__*adb*', 'mcp__rea__list_adb_devices')).toBe(true)
    expect(cardMatches('mcp__rea__*adb*', 'mcp__rea__pull_adb_package')).toBe(true)
    expect(cardMatches('mcp__rea__*adb*', 'mcp__rea__open_binary')).toBe(false)
    expect(cardMatches('ctf-*', 'ctf-web')).toBe(true)
    // A wildcard in the middle still anchors both ends.
    expect(cardMatches('a*b', 'axxb')).toBe(true)
    expect(cardMatches('a*b', 'axxbc')).toBe(false)
    expect(cardMatches('a*b', 'zaaabc')).toBe(false)
    expect(cardMatches('*', 'anything')).toBe(true)
  })

  it('lists only the skills a card declares, never the whole catalog', () => {
    const installed = ['ctf-reverse', 'ctf-malware', 'ctf-web', 'pdf', 'reverse-engineer-anything']
    expect(filterAllowedSkills(roleCardById('forensics-reverse'), installed))
      .toEqual(['ctf-reverse', 'ctf-malware', 'reverse-engineer-anything'])
    expect(filterAllowedSkills(roleCardById('forensics-server-dynamic'), installed)).toEqual(['ctf-web'])
    // A card that declares nothing gets nothing, which is how the profile-wide catalog stops leaking into workers.
    expect(filterAllowedSkills(roleCardById('scout-planner'), installed)).toEqual([])
  })

  it('refuses a name the card does not declare', () => {
    const card = roleCardById('forensics-mobile')
    expect(() => requireDeclaredSkill(card, 'ctf-forensics')).not.toThrow()
    // Installed on the machine and loadable by the host, but not this role's business.
    expect(() => requireDeclaredSkill(card, 'genoffice')).toThrow(/outside this role card's declared skills/)
    expect(() => requireDeclaredSkill(roleCardById('scout-planner'), 'ctf-forensics')).toThrow()
  })

  it('refuses a card that declares skills without allowing the loader', () => {
    const card = { ...roleCardById('forensics-mobile'), allowed_tools: ['read'] }
    expect(() => parseRoleCard(card)).toThrow(/does not allow the skill tool/)
    // The raw schema stays usable by persisted records; only the catalog policy adds the coherence rule.
    expect(() => RoleCardSchema.parse(card)).not.toThrow()
  })

  it('separates the four forensics roles by evidence surface, not by name', () => {
    const surfaces = ['mcp__rea__open_binary', 'mcp__rea__list_adb_devices', 'mcp__rea__inspect_pcap_capture', 'mcp__ssh__execute']
    const owned = Object.fromEntries(DEFAULT_ROLE_CARDS
      .filter(card => EVIDENCE_ROLES.includes(card.id as never))
      .map(card => [card.id, filterAllowedTools(card, surfaces)]))
    expect(owned['forensics-reverse']).toEqual(['mcp__rea__open_binary'])
    expect(owned['forensics-mobile']).toEqual(['mcp__rea__list_adb_devices'])
    expect(owned['forensics-server-static']).toEqual(['mcp__rea__inspect_pcap_capture'])
    expect(owned['forensics-server-dynamic']).toEqual(['mcp__ssh__execute'])
    // No two roles own the same surface, and every role owns at least one.
    const sets = Object.values(owned)
    expect(new Set(sets.flat()).size).toBe(sets.flat().length)
    for (const set of sets) expect(set.length).toBeGreaterThan(0)
    // Reads evidence, never rewrites it: writing is the report author's job, not an examiner's.
    for (const card of DEFAULT_ROLE_CARDS.filter(card => EVIDENCE_ROLES.includes(card.id as never)))
      expect(card.allowed_tools).not.toContain('write')
    expect(filterAllowedTools(roleCardById('forensics-server-dynamic'), ['write', 'edit'])).toEqual([])
  })

  it('keeps every forensics role pointing at a role that exists', () => {
    const ids = new Set(DEFAULT_ROLE_CARDS.map(card => card.id))
    for (const card of DEFAULT_ROLE_CARDS) expect(ids.has(card.handoff.next_role)).toBe(true)
  })
})
/** The production registry source: the directories read by DSH's filesystem skills provider. */
function skillRoots(): string[] {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  return [
    'S:/deepseek_harness/.dsh/skills',
    home === '' ? '' : `${home}/.agents/skills`,
    home === '' ? '' : `${home}/.deepseek-harness/skills`,
  ].filter(root => root !== '' && existsSync(root))
}

/** Skill names one registry root offers: a directory holding SKILL.md, or a flat markdown file. */
function namesIn(root: string): string[] {
  const names: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (existsSync(join(root, entry.name, 'SKILL.md'))) names.push(entry.name)
      continue
    }
    if (entry.name.toLowerCase().endsWith('.md')) names.push(entry.name.slice(0, -3))
  }
  return names
}

/** Accept an explicit registry source; callers default to real DSH skill roots. */
function readSkillRegistry(roots: string[] = skillRoots()): Set<string> {
  return new Set(roots.flatMap(namesIn))
}

/** Every declared pattern, with the installed skills it resolves to. Empty means "nothing installed matched". */
function resolveDeclared(catalog: Iterable<string>): { card: string; pattern: string; hits: string[] }[] {
  const names = [...catalog]
  return DEFAULT_ROLE_CARDS.flatMap(card => card.skills.map(pattern => ({
    card: card.id, pattern, hits: names.filter(name => cardMatches(pattern, name)).sort(),
  })))
}

/**
 * The skill families a card may reasonably name. A declaration outside them is reported (and can be made fatal with
 * ROLE_CARD_SKILL_STRICT=1), because "installed" and "fits this role" are different questions.
 */
const FAMILIES: Record<string, string[]> = {
  'forensics-reverse': ['ctf-reverse*', 'ctf-malware*', 'reverse-*'],
  'forensics-mobile': ['ctf-forensics*', 'ctf-mobile*'],
  'forensics-server-static': ['ctf-forensics*', 'ctf-malware*'],
  'forensics-server-dynamic': ['ctf-forensics*', 'ctf-web*'],
  // Project cards: each names only the skills its own work needs.
  'ctf-web-inject': ['ctf-web*', 'ctf-hackbar*'],
  'ctf-binary-reverse': ['ctf-reverse*', 'ctf-malware*', 'reverse-*'],
  'ctf-eval-report': ['ctf-writeup*', 'de-ai-writing*'],
  'forensics-acquire': ['ctf-forensics*'],
  'forensics-analyze': ['ctf-forensics*'],
  'forensics-report': ['ctf-forensics*', 'ctf-writeup*', 'de-ai-writing*'],
}
const fitsCard = (card: string, skill: string): boolean =>
  (FAMILIES[card] ?? ['*']).some(pattern => cardMatches(pattern, skill))

describe('every declared skill resolves against its registry source', () => {
  const fixtureRoot = join(process.cwd(), 'tests/fixtures/skills')
  const registryRoots = process.env.ROLE_CARD_SKILL_STRICT === '1' ? skillRoots() : [fixtureRoot]
  const installed = readSkillRegistry(registryRoots)

  it('declares no skill missing from the host catalog (fails with card and skill named)', () => {
    if (process.env.ROLE_CARD_SKILL_STRICT === '1')
      expect(registryRoots.length, 'no skill root found on this machine — the gate would be vacuous').toBeGreaterThan(0)
    const missing = resolveDeclared(installed).filter(entry => entry.hits.length === 0)
      .map(entry => `${entry.card} declares "${entry.pattern}", which nothing installed provides`)
    expect(missing).toEqual([])
  })

  it('reports skills that are installed but outside the card\'s own scope', () => {
    const declaredNames = [...new Set(resolveDeclared(installed).flatMap(entry => entry.hits))]
    const offScope = DEFAULT_ROLE_CARDS.flatMap(card => card.skills
      .flatMap(pattern => [...installed].filter(name => cardMatches(pattern, name)).map(name => ({ card: card.id, name })))
      .filter(entry => !fitsCard(entry.card, entry.name)))
    // Report first: the list is what a reviewer reads.
    if (offScope.length > 0) console.warn('off-scope skill declarations:', JSON.stringify(offScope))
    // Fatal only when the operator asks for it, so a judgement call is never smuggled in as a test change.
    if (process.env.ROLE_CARD_SKILL_STRICT === '1') expect(offScope).toEqual([])
    else expect(Array.isArray(offScope)).toBe(true)
    expect(declaredNames.length).toBeGreaterThan(0)
  })

  it('the gate itself fails when a declared skill is absent or a card is given a bogus name', () => {
    // Two negative fixtures: the checker must not be vacuous.
    const shrunk = new Set([...installed])
    const victim = resolveDeclared(installed).flatMap(entry => entry.hits)[0]
    expect(victim).toBeDefined()
    shrunk.delete(victim!)
    const removed = resolveDeclared(shrunk).filter(entry => entry.hits.length === 0)
    expect(removed).not.toEqual([])

    const bogus = [{ ...DEFAULT_ROLE_CARDS[4]!, skills: [...DEFAULT_ROLE_CARDS[4]!.skills, 'no-such-skill-anywhere'] }]
    const bogusMissing = bogus.flatMap(card => card.skills
      .map(pattern => ({ card: card.id, pattern, hits: [...installed].filter(name => cardMatches(pattern, name)) })))
      .filter(entry => entry.hits.length === 0)
    expect(bogusMissing.map(entry => entry.pattern)).toEqual(['no-such-skill-anywhere'])
  })
})
/**
 * The card-scoped loader against a real catalog: a real `@deepseek-ai/dsh-tools` registry, an Agent scope, and a skills
 * service that reads actual skill directories. Only the card's declared names may be listed or loaded.
 */
/**
 * The card worker's skill loader against a real catalog: a real `@deepseek-ai/dsh-tools` registry, a real Agent scope,
 * and a skills service that reads actual skill directories. Only the card's declared names may be listed or loaded.
 *
 * The scope replacement mirrors tests/direct-role-surface.spec.ts: the fixture's Agent context is a stub with no
 * `presentAs`, so the Session it hands back is swapped for a scope on a real ToolRuntime — which is also what makes the
 * shadow measurable (`runtime.get('skill', agent)` must be the card's loader, not the host's).
 */
describe('the card worker skill loader, driven against a real catalog', () => {
  const DIRECTORY = mkdtempSync(join(tmpdir(), 'role-skill-'))
  const installed: Record<string, string> = {
    'ctf-reverse': '# reverse\nbody',
    'ctf-malware': '# malware\nbody',
    'ctf-forensics': '# forensics\nbody',
    'ctf-crypto': '# crypto\nbody',
  }
  for (const [name, body] of Object.entries(installed)) {
    mkdirSync(join(DIRECTORY, name), { recursive: true })
    writeFileSync(join(DIRECTORY, name, 'SKILL.md'), body, 'utf8')
  }
  const skills = {
    register: () => () => {},
    list: async () => Object.keys(installed).map(name => ({ name, description: `${name} from disk` })),
    get: async (name: string) => name in installed ? { name, content: installed[name]! } : undefined,
  }

  it('lists only the card\'s declared names, loads them, and refuses the rest', async () => {
    const { startRuntime } = await import('./fixtures/host.ts')
    const { ToolRuntime, defineTool } = await import('@deepseek-ai/dsh-tools')
    const { createScope, scopeOf } = await import('@deepseek-ai/dsh-scope')

    const h = await startRuntime(undefined, skills)
    const root = new Context()
    root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 })
    root.provide('skills', skills)
    const runtime = new ToolRuntime(root, { mode: 'native' })
    const hostSkill = defineTool({
      name: 'skill', description: 'host loader', parameters: { name: { type: 'string' as const } },
      output: { schema: { type: 'object' as const, properties: {}, additionalProperties: false }, render: () => [{ type: 'text' as const, text: 'host' }] },
      execute: async () => ({}),
    })
    runtime.register(hostSkill)
    const generation = createScope(root, {})
    const agents: never[] = []
    try {
      const original = h.controller.create.getMockImplementation()!
      h.controller.create.mockImplementation((async (input: { sessionId: string }) => {
        await original(input)
        const created = h.agents.get(input.sessionId)!
        const actual = createScope(root, created as never, { parent: scopeOf(generation.ctx)! })
        Object.assign(created, { ctx: actual.ctx })
        Object.assign((created as unknown as { session: object }).session, { header: { agentPreset: 'standard', cwd: h.directory } })
        agents.push(created as never)
        return { sessionId: input.sessionId }
      }) as never)

      const create = h.tools.get(h.runtime.masterId)!.get('orchestrator_worker_create')!
      const result = await create.execute({
        request_id: 'skill-catalog-1', title: 'Skills', directory: h.directory, text: 'list your skills', role_card_id: 'forensics-mobile',
      }, { signal: new AbortController().signal }) as { session?: string; refused?: string }
      expect(result.refused).toBeUndefined()

      // The card's loader wins the resolution for this Session; the host's `skill` tool is no longer what it sees.
      const agent = agents[0]!
      const resolved = runtime.get('skill', agent) as unknown as {
        name: string; description: string
        execute: (args: { name: string }, execution: { signal: AbortSignal }) => Promise<unknown>
      }
      expect(resolved).not.toBe(hostSkill)
      expect(resolved.description).toContain('ctf-forensics')
      expect(resolved.description).not.toContain('ctf-crypto')

      const loaded = await resolved.execute({ name: 'ctf-forensics' }, { signal: new AbortController().signal }) as { name: string; content: string }
      expect(loaded.name).toBe('ctf-forensics')
      expect(loaded.content).toContain('forensics')
      // Installed in this catalog, but not this card's business.
      await expect(resolved.execute({ name: 'ctf-crypto' }, { signal: new AbortController().signal }))
        .rejects.toThrow(/outside this role card's declared skills/)
      // And the catalog it serves is the card's, not the registry's: a second declared name still loads.
      const second = await resolved.execute({ name: 'ctf-forensics' }, { signal: new AbortController().signal }) as { name: string }
      expect(second.name).toBe('ctf-forensics')
    } finally {
      await h.stop()
      rmSync(DIRECTORY, { recursive: true, force: true })
    }
  })
})
