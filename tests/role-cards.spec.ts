import { describe, expect, it } from 'vitest'
import { DEFAULT_ROLE_CARDS, filterAllowedTools, nextRound, parseRoleCard, roleCardById } from '../src/app/role-cards.ts'

describe('role cards', () => {
  it('ships a bounded, parseable role catalog', () => {
    expect(DEFAULT_ROLE_CARDS).toHaveLength(14)
    for (const card of DEFAULT_ROLE_CARDS) expect(parseRoleCard(card)).toEqual(card)
    expect(roleCardById('router').forbidden_tools).toContain('rea.*')
    // A card that declares skills must allow the loader those skills arrive through.
    for (const card of DEFAULT_ROLE_CARDS) {
      if (card.skills.length > 0) expect(card.allowed_tools).toContain('skill')
      expect(new Set(card.skills).size).toBe(card.skills.length)
    }
  })

  it('exposes only the role allow-list and wildcard families', () => {
    expect(filterAllowedTools(roleCardById('router'), ['read', 'skill', 'rea.open_binary', 'genoffice.create_docx', 'unknown']))
      .toEqual(['read', 'skill'])
    // Deny wins even if an allow pattern matches.
    expect(filterAllowedTools({ ...roleCardById('router'), allowed_tools: ['rea.*'] }, ['rea.open_binary', 'genoffice.create_docx']))
      .toEqual([])
    expect(filterAllowedTools({ ...roleCardById('router'), allowed_tools: ['rea.*'], forbidden_tools: [] }, ['rea.open_binary', 'genoffice.create_docx']))
      .toEqual(['rea.open_binary'])
    expect(filterAllowedTools(roleCardById('verifier'), ['read', 'write', 'edit', 'pwsh', 'bash', 'read'])).toEqual(['read'])
  })

  it('rejects malformed cards and isolates returned policy copies', () => {
    expect(() => parseRoleCard({ ...roleCardById('router'), tool_override: '*' })).toThrow()
    expect(() => roleCardById('unknown')).toThrow('unknown role card')
    const copy = roleCardById('router')
    copy.allowed_tools.push('write')
    expect(roleCardById('router').allowed_tools).not.toContain('write')
    expect(Object.isFrozen(DEFAULT_ROLE_CARDS)).toBe(true)
    expect(Object.isFrozen(DEFAULT_ROLE_CARDS[0]?.allowed_tools)).toBe(true)
  })

  it('enforces the persisted round budget', () => {
    const state = { planId: 'p', generation: 'g1', revision: 1, round: 1, maxRounds: 2, roleId: 'router', status: 'ready' as const }
    expect(nextRound(state)).toMatchObject({ round: 2, status: 'running' })
    expect(() => nextRound({ ...state, round: 2 })).toThrow('round budget exceeded')
  })
})

// Deny wins over allow, and the pair is real: this is the card that grants REA but must not hand over the phone or
// capture families. A card whose lists only ever agree would never exercise the precedence at all.
it('lets forbidden_tools win over a matching allow pattern', () => {
  const binary = roleCardById('ctf-binary-reverse')
  const available = ['mcp__rea__open_binary', 'mcp__rea__decompile_jeb_item', 'mcp__rea__list_adb_devices', 'mcp__rea__inspect_pcap_capture', 'read']
  expect(filterAllowedTools(binary, available))
    .toEqual(['mcp__rea__open_binary', 'mcp__rea__decompile_jeb_item', 'read'])
  // The same precedence applies at call time: the guard asks filterAllowedTools too.
  expect(filterAllowedTools(binary, ['mcp__rea__pull_adb_package'])).toEqual([])
  // …and a web card forbids the whole REA family while allowing nothing from it.
  const web = roleCardById('ctf-web-inject')
  expect(filterAllowedTools(web, available)).toEqual(['read'])
})