// The module gate's judgement, and what the task view does when the module layer cannot answer.
import { describe, expect, it } from 'vitest'
import { moduleOfWorkspace, moduleStateOf } from '../src/client/module-state.ts'

describe('moduleStateOf — one judgement, written once', () => {
  it('treats a scope module as loaded only when it is running', () => {
    expect(moduleStateOf({ id: 'm', isolation: 'scope', state: 'running' })).toEqual({ state: 'running', loaded: true })
    expect(moduleStateOf({ id: 'm', isolation: 'scope', state: 'loading' })).toEqual({ state: 'loading', loaded: false })
    expect(moduleStateOf({ id: 'm', isolation: 'scope', state: 'degraded' })).toEqual({ state: 'degraded', loaded: false })
    expect(moduleStateOf({ id: 'm', isolation: 'scope', state: 'not-loaded' })).toEqual({ state: 'not-loaded', loaded: false })
    expect(moduleStateOf({ id: 'm', isolation: 'scope', state: 'failed' })).toEqual({ state: 'failed', loaded: false })
  })

  it('never expects a process module to say running: its port answering is the fact', () => {
    expect(moduleStateOf({ id: 'p', isolation: 'process', listening: true })).toEqual({ state: 'running', loaded: true })
    expect(moduleStateOf({ id: 'p', isolation: 'process', listening: false })).toEqual({ state: 'not-loaded', loaded: false })
  })

  it('says unknown — and stays open — when there is no answer to judge', () => {
    expect(moduleStateOf(undefined)).toEqual({ state: 'unknown', loaded: true })
    expect(moduleStateOf({ id: 'm', isolation: 'scope' })).toEqual({ state: 'unknown', loaded: true })
    expect(moduleStateOf({ id: 'm', isolation: 'invalid', state: 'running' })).toEqual({ state: 'unknown', loaded: true })
  })
})

describe('moduleOfWorkspace — only an unambiguous owner is used', () => {
  it('takes the one module that owns the workspace, and refuses to guess otherwise', () => {
    expect(moduleOfWorkspace(['m1'])).toBe('m1')
    expect(moduleOfWorkspace([])).toBeUndefined()
    expect(moduleOfWorkspace(undefined)).toBeUndefined()
    expect(moduleOfWorkspace(['m1', 'm2'])).toBeUndefined()
  })
})