/** sessionLooks.ts: a look of its own for each session's character (which sprite it wears, the Office theme's cast key for it) and the browser's memory of the looks across a reload. */
import type { Agent } from './types'
import { ROLE_TO_CHAR } from './config'
import { isMainAgent } from './mainState'

// The default cast in the order sessions take it. Why this order: Claude first, so an office with one session looks as before; the last three are what Explore, general-purpose and the reviewers wear, so sessions take those only once the rest are worn
export const SESSION_LOOKS = ['Claude-1', 'dev-2', 'Frontend-dev-1', 'security-audit-1', 'employee-2', 'dev-1', 'employee-1', 'explore-1', 'employee-3'] as const

const SESSION_LOOKS_KEY = 'agent-office-session-looks'

function pageStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** The sprite an agent wears: its look, else its role's (employee-3 for a role the cast does not know). */
export function spriteOf(agent: Pick<Agent, 'role' | 'look'>): string {
  return agent.look ?? ROLE_TO_CHAR[agent.role] ?? 'employee-3'
}

/** The key the Office theme casts an agent by (src/theme.ts): its role, or `role:look` for a look other than the role's own sprite, so every session gets a cast member of its own while Claude's look stays the role's (Jim). */
export function castKey(role: string, look?: string): string {
  return look && look !== ROLE_TO_CHAR[role] ? `${role}:${look}` : role
}

/** The look for a session's new character: the one it had (`remembered`) unless another session's character wears it, else the cast sprite the fewest agents in the office wear, the earliest in SESSION_LOOKS on a tie (Claude-1 for the first session). Agents on their way out do not count. */
export function dealLook(agents: readonly Agent[], remembered?: string): string {
  if (remembered && (SESSION_LOOKS as readonly string[]).includes(remembered)
    && !agents.some(a => isMainAgent(a) && a.state !== 'completed' && spriteOf(a) === remembered)) return remembered

  const counts = new Map<string, number>(SESSION_LOOKS.map(look => [look, 0]))
  for (const agent of agents) {
    if (agent.state === 'completed') continue
    const look = spriteOf(agent)
    if (counts.has(look)) counts.set(look, counts.get(look)! + 1)
  }
  return SESSION_LOOKS.reduce((least, look) => counts.get(look)! < counts.get(least)! ? look : least, SESSION_LOOKS[0])
}

/** The looks remembered from the last page load: known sprites only, at most 64; {} when storage is blocked or holds anything else. */
export function loadSessionLooks(): Record<string, string> {
  try {
    const raw = pageStorage()?.getItem(SESSION_LOOKS_KEY)
    if (raw === null || raw === undefined) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries = Object.entries(parsed).filter(([sessionId, look]) =>
      sessionId.length > 0 && typeof look === 'string' && (SESSION_LOOKS as readonly string[]).includes(look),
    ).slice(0, 64)
    return Object.fromEntries(entries)
  } catch {
    return {}
  }
}

/** Remember the looks for the next page load. */
export function saveSessionLooks(looks: Record<string, string>): void {
  try {
    pageStorage()?.setItem(SESSION_LOOKS_KEY, JSON.stringify(looks))
  } catch { /* storage blocked: the looks last this page only */ }
}
