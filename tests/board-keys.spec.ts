/**
 * Pins the board's word table: which 37 keys exist, that English is typed against the same set, that the panels
 * which were not ported contribute no keys, and that placeholder substitution leaves an unknown placeholder
 * visible instead of printing a sentence that quietly lost its subject.
 */
import { describe, expect, it } from 'vitest'
import { en, fillParams, zh, type WordKey } from '../src/client/board/keys.ts'
import { TABLES, defaultTranslate } from '../src/client/board/locale.tsx'

const EXPECTED = [
  'state.done', 'state.running', 'state.todo', 'state.shelved', 'state.ready', 'state.next', 'state.unknown',
  'tasks.emptyDoneHint', 'tasks.emptyShowDone', 'tasks.emptyFiltered',
  'gate.manual', 'gate.checkpoint',
  'board.scope.aria', 'board.mode.aria', 'board.mode.map', 'board.mode.detail', 'board.row.go',
  'map.region.aria', 'map.overview.aria', 'map.refresh.aria', 'map.card.aria', 'map.card.go',
  'detail.folded.cells.one', 'detail.folded.cells.other',
  'node.open', 'marks.running.elapsed',
  'deps.owed.head', 'deps.owed.tail',
  'date.today', 'date.yesterday', 'date.before-yesterday', 'date.month-day',
  'span.seconds', 'span.minutes', 'span.minutes-seconds', 'span.hours', 'span.hours-minutes',
  'common.global', 'view.nodes', 'panel.crashed', 'panel.not-enabled',
] as const

describe('keys — 37 words, not the whole panel', () => {
  it('carries exactly the key set the port needs, in both languages', () => {
    expect(Object.keys(zh).sort()).toEqual([...EXPECTED].sort())
    expect(Object.keys(en).sort()).toEqual([...EXPECTED].sort())
    expect(EXPECTED).toHaveLength(41)
  })

  it('says every word in Chinese, and keeps English typed to the same keys', () => {
    for (const key of Object.keys(zh) as WordKey[]) {
      expect(zh[key].length, key).toBeGreaterThan(0)
      expect(typeof en[key], key).toBe('string')
    }
  })

  it('leaves the English prefix empty only where the phrase lives in the tail', () => {
    expect(en['deps.owed.head']).toBe('')
    expect(en['deps.owed.tail']).not.toBe('')
    expect(zh['deps.owed.head'].trim()).toBe('前置节点')
  })

  it('contributes nothing from the panels that were not ported', () => {
    const keys = Object.keys(zh)
    expect(keys.filter(key => /^(failure|overview|brief|config)\./.test(key))).toEqual([])
    expect(keys).not.toContain('cell.stranded')
  })
})

describe('fillParams — one pass, and an unknown placeholder stays visible', () => {
  it('substitutes every placeholder it was given', () => {
    expect(fillParams('{node} 的会话', { node: 'T-1' })).toBe('T-1 的会话')
    expect(fillParams('{a}{b}', { a: 'x', b: 2 })).toBe('x2')
  })

  it('leaves a placeholder with no value standing rather than printing an empty subject', () => {
    expect(fillParams('{missing}', {})).toBe('{missing}')
    expect(fillParams('{missing}')).toBe('{missing}')
    expect(fillParams('没有占位符')).toBe('没有占位符')
  })
})

describe('defaultTranslate — Chinese when no provider is above', () => {
  it('answers from the source table and fills its placeholders', () => {
    expect(defaultTranslate('state.ready')).toBe('可开工')
    expect(defaultTranslate('map.card.aria', { node: 'T-9' })).toBe('T-9 的会话')
    expect(TABLES.en['state.ready']).toBe('Ready')
  })
})
