import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import Character from '../src/components/Character'
import { createAgent } from '../src/agentManager'
import { mainId } from '../src/mainState'
import { MAIN_ROOM } from '../src/officeReducer'

describe('Character session label', () => {
  it('shows a shortened title and keeps the whole title in its tooltip', () => {
    const title = 'N'.repeat(50)
    const base = createAgent({
      id: mainId('devin:quiet-meadow'),
      name: 'Devin',
      role: 'assistant',
      spot: MAIN_ROOM.agentSpots[0],
      hiredAt: 1,
    })
    const agent = { ...base, sessionId: 'devin:quiet-meadow', project: 'code', title, statusText: undefined, state: 'idle' as const }
    const html = renderToStaticMarkup(React.createElement(Character, { agent, showProject: true }))

    expect(html).toContain(`class="char-project">${'N'.repeat(39)}…</div>`)
    expect(html).toContain(`title="Devin ${title}"`)
    expect(html).not.toContain('char-project">code')
  })
})
