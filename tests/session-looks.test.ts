import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Character from '../src/components/Character'
import { createAgent } from '../src/agentManager'
import { ROLE_TO_CHAR } from '../src/config'
import { MAIN_ROOM } from '../src/officeReducer'
import { mainId } from '../src/mainState'
import { castKey, loadSessionLooks, saveSessionLooks, SESSION_LOOKS, spriteOf } from '../src/sessionLooks'
import type { Agent } from '../src/types'

class FakeStorage {
  private values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
}

const LOOKS_KEY = 'agent-office-session-looks'

describe('session looks', () => {
  beforeEach(() => {
    ;(globalThis as any).localStorage = new FakeStorage()
  })
  afterEach(() => {
    delete (globalThis as any).localStorage
  })

  it('builds a sprite and a cast key from role and look', () => {
    expect(castKey('assistant', 'Claude-1')).toBe('assistant')
    expect(castKey('assistant', 'dev-2')).toBe('assistant:dev-2')
    expect(castKey('debugger')).toBe('debugger')
    expect(spriteOf({ role: 'assistant' })).toBe('Claude-1')
    expect(spriteOf({ role: 'assistant', look: 'dev-2' })).toBe('dev-2')
    expect(spriteOf({ role: 'unknown-role' })).toBe('employee-3')
  })

  it('lists each non-boss role sprite once in session order', () => {
    expect(new Set(SESSION_LOOKS).size).toBe(SESSION_LOOKS.length)
    expect(new Set(SESSION_LOOKS)).toEqual(new Set(Object.values(ROLE_TO_CHAR).filter(look => look !== ROLE_TO_CHAR.boss)))
  })

  it('round-trips saved looks and filters unknown and non-string values', () => {
    saveSessionLooks({ s1: 'dev-2', s2: 'Claude-1' })
    expect(loadSessionLooks()).toEqual({ s1: 'dev-2', s2: 'Claude-1' })
    ;(globalThis as any).localStorage.setItem(LOOKS_KEY, '{"s1":"dev-2","bad":"unknown","number":3}')
    expect(loadSessionLooks()).toEqual({ s1: 'dev-2' })
    ;(globalThis as any).localStorage.setItem(LOOKS_KEY, '[]')
    expect(loadSessionLooks()).toEqual({})
    ;(globalThis as any).localStorage.setItem(LOOKS_KEY, '{')
    expect(loadSessionLooks()).toEqual({})
  })

  it('caps remembered looks at 64 entries', () => {
    const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`s${i}`, SESSION_LOOKS[i % SESSION_LOOKS.length]]))
    ;(globalThis as any).localStorage.setItem(LOOKS_KEY, JSON.stringify(many))
    expect(Object.keys(loadSessionLooks())).toHaveLength(64)
  })

  it('handles storage that throws or is unavailable', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem() { throw new Error('blocked') },
        setItem() { throw new Error('blocked') },
      },
    })
    expect(loadSessionLooks()).toEqual({})
    expect(() => saveSessionLooks({ s1: 'dev-2' })).not.toThrow()
  })

  it('renders a session character with its look and the role sprite without one', () => {
    const agentFor = (look?: string): Agent => {
      const agent = createAgent({
        id: mainId('s1'), name: 'Claude', role: 'assistant',
        spot: MAIN_ROOM.agentSpots[0], hiredAt: 1,
      })
      return { ...agent, sessionId: 's1', statusText: undefined, ...(look ? { look } : {}) }
    }
    const withLook = renderToStaticMarkup(React.createElement(Character, { agent: agentFor('dev-2') }))
    const defaultLook = renderToStaticMarkup(React.createElement(Character, { agent: agentFor() }))
    expect(withLook).toContain('/sprites/characters/dev-2-')
    expect(defaultLook).toContain('/sprites/characters/Claude-1-')
  })

  it('uses a session look for chat avatars', async () => {
    const { getAvatarSrc } = await import('../src/components/SlackChat')
    expect(getAvatarSrc('assistant', 'dev-2')).toContain('/dev-2-front-right')
    expect(getAvatarSrc('assistant')).toContain('/Claude-1-front-right')
  })

  it('keeps separate Office casts and names for Claude and session looks', async () => {
    vi.resetModules()
    const theme = await import('../src/theme')
    theme.setTheme('office')
    const { getAvatarSrc } = await import('../src/components/SlackChat')
    const jim = getAvatarSrc('assistant')
    const look = getAvatarSrc('assistant', 'dev-2')
    expect(jim).toContain('jim-halpert')
    expect(look).not.toContain('jim-halpert')
    expect(look).not.toContain('michael-scott')
    expect(getAvatarSrc('assistant', 'dev-2')).toBe(look)
    const name = theme.themedDisplayName(castKey('assistant', 'dev-2'), 'Devin')
    expect(name).toBe(look.split('/').pop()!.replace(/-front-right\.png$/, '').split('-').map(s => s[0].toUpperCase() + s.slice(1)).join(' '))
  })
})
