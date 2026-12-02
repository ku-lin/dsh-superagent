/**
 * Skills follow the role card, and the four forensics roles are separated by evidence surface.
 *
 * The point of these cases is not that a filter function exists: it is that a card's own declaration — not the
 * profile's installed catalog — decides what a worker may list and load, that a card cannot declare skills it has no
 * loader for, and that "reverse", "mobile", "server-static" and "server-dynamic" are different tool surfaces rather
 * than four names over one surface.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROLE_CARDS, RoleCardSchema, cardMatches, filterAllowedSkills, filterAllowedTools,
  parseRoleCard, requireDeclaredSkill, roleCardById,
} from '../src/app/role-cards.ts'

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
      .filter(card => card.id.startsWith('forensics-'))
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
    for (const card of DEFAULT_ROLE_CARDS.filter(card => card.id.startsWith('forensics-')))
      expect(card.allowed_tools).not.toContain('write')
    expect(filterAllowedTools(roleCardById('forensics-server-dynamic'), ['write', 'edit'])).toEqual([])
  })

  it('keeps every forensics role pointing at a role that exists', () => {
    const ids = new Set(DEFAULT_ROLE_CARDS.map(card => card.id))
    for (const card of DEFAULT_ROLE_CARDS) expect(ids.has(card.handoff.next_role)).toBe(true)
  })
})