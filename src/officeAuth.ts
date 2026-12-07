/**
 * officeAuth.ts - The Authorization header for the page's own fetches.
 *
 * The office server answers nothing but GET /health and the built UI's
 * files without a token (server/index.js, "Every route needs a token"), on
 * loopback and through an HTTPS proxy name (`tailscale serve`, a name in the
 * server's AGENT_OFFICE_ALLOWED_HOSTS) alike. So the page sends one:
 *
 *   the UI token     once the WebSocket snapshot handed it over — for every
 *                    request, the token the page is meant to act with
 *   the office token before that, on reads only (GET /config at start-up):
 *                    a POST never carries the file token, so a `/clear`
 *                    typed in the chat stays refused
 *
 * A page that holds neither (opened from a bare address) sends nothing, and
 * the server refuses it: the page shows the "open the link" notice instead.
 * A plain-HTTP page off loopback (the watch-only LAN listener, which has no
 * API route) never sends either token: it would cross the Wi-Fi in clear.
 *
 * A phone-full page (https on the private Wi-Fi address, the full-mode LAN
 * listener: src/phoneSecret.ts) is a third case: it sends the phone secret
 * on every request, GET or POST, and never either of the two tokens above —
 * that listener refuses them, and the office token has no business on the
 * Wi-Fi at all.
 */

import { getOfficeToken } from './officeToken'
import { getUiToken } from './permissions'
import { getPhoneSecret, isPhoneFullLocation } from './phoneSecret'
import { mayCarryOfficeToken } from './viewerKey'

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** True when the page came through an HTTPS proxy name rather than loopback (or the LAN listener's plain HTTP). */
export function isProxiedPage(loc: { protocol: string; hostname: string }): boolean {
  return loc.protocol === 'https:' && !LOOPBACK_NAMES.has(loc.hostname)
}

/**
 * Headers to spread into a fetch to the office server: `{ Authorization:
 * 'Bearer …' }` on a loopback or proxied page that holds a token, and on a
 * phone-full page that holds the phone secret; `{}` otherwise.
 * @param opts.method the request's method; only GET may fall back to the office token
 * @param opts.loc the page location (tests pass a fake)
 * @param opts.uiToken / opts.officeToken the tokens (tests pass them)
 * @param opts.phoneSecret the phone secret (tests pass it)
 * @returns headers for fetch
 */
export function officeAuthHeaders(opts: {
  method?: 'GET' | 'POST'
  loc?: { protocol: string; hostname: string }
  uiToken?: string | null
  officeToken?: string | null
  phoneSecret?: string | null
} = {}): Record<string, string> {
  const loc = opts.loc ?? (typeof window !== 'undefined' ? window.location : { protocol: 'http:', hostname: '127.0.0.1' })
  // Why first, and why it returns either way: on the full-mode listener's
  // page the phone secret is the only credential that may leave the page.
  // Falling through to the token rules below would offer the office token to
  // a listener that refuses it (and counts it as a wrong secret).
  if (isPhoneFullLocation(loc)) {
    const phone = opts.phoneSecret !== undefined ? opts.phoneSecret : getPhoneSecret()
    return phone ? { Authorization: `Bearer ${phone}` } : {}
  }
  if (!mayCarryOfficeToken(loc)) return {}
  const ui = opts.uiToken !== undefined ? opts.uiToken : getUiToken()
  const office = opts.officeToken !== undefined ? opts.officeToken : getOfficeToken()
  const token = ui ?? ((opts.method ?? 'GET') === 'GET' ? office : null)
  return token ? { Authorization: `Bearer ${token}` } : {}
}

type PageLoc = { protocol: string; hostname: string }

/**
 * Whether this page may queue a prompt for a session from the chat
 * (`@<session> <prompt>`, server/prompt-queue.js): the office page on this
 * machine's loopback holding the UI token from its trusted snapshot. A phone
 * or a page through a proxy name never may; the server refuses them too.
 * @param opts.loc the page location (tests pass a fake)
 * @param opts.uiToken the snapshot's UI token (tests pass it)
 * @returns true when the page holds what the server asks for
 */
export function canQueuePrompts(opts: { loc?: PageLoc; uiToken?: string | null } = {}): boolean {
  const loc = opts.loc ?? (typeof window !== 'undefined' ? window.location : { protocol: 'http:', hostname: '127.0.0.1' })
  if (isPhoneFullLocation(loc) || isProxiedPage(loc)) return false
  const ui = opts.uiToken !== undefined ? opts.uiToken : getUiToken()
  return !!ui
}

/**
 * Headers for POST /chat: officeAuthHeaders, which on the loopback office
 * page is the UI token once it has one, and that is what lets `@<session>
 * <prompt>` queue a prompt (on a plain line it is just the token every route
 * asks for). Never the file token.
 * @param opts as canQueuePrompts
 * @returns headers for fetch
 */
export function chatPostHeaders(opts: { loc?: PageLoc; uiToken?: string | null } = {}): Record<string, string> {
  const base = officeAuthHeaders({ method: 'POST', ...opts })
  if (base.Authorization || !canQueuePrompts(opts)) return base
  const ui = opts.uiToken !== undefined ? opts.uiToken : getUiToken()
  return ui ? { Authorization: `Bearer ${ui}` } : base
}
