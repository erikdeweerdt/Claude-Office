/**
 * Shared helpers for the server tests.
 *
 * server/index.js keeps its state at module level (activeAgents, the chat.db
 * connection, the loop budget, ...). `loadOffice()` re-evaluates the module
 * with AGENT_OFFICE_HOME pointed at a fresh temp dir, so every call is a
 * brand-new office that never touches the real ~/.agent-office. Importing
 * the module does not bind port 3334 or write the auth token — only
 * `start()` does — so tests drive the Express app through supertest and
 * call `httpServer.listen(0)` themselves when they need a live socket.
 */

import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import request from 'supertest'
import { vi } from 'vitest'

export type OfficeServer = typeof import('../server/index.js')

export interface Office {
  /** Runtime dir this instance writes to (its AGENT_OFFICE_HOME). */
  dir: string
  server: OfficeServer
}

export interface LoadOptions {
  /** Reuse an existing runtime dir (simulates a server restart). */
  dir?: string
  /** Extra env vars that server/index.js reads at import time. */
  env?: Record<string, string>
}

/** Import a fresh copy of server/index.js against a temp runtime dir. */
export async function loadOffice(opts: LoadOptions = {}): Promise<Office> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'agent-office-test-'))
  process.env.AGENT_OFFICE_HOME = dir
  // The registry roster (server/sessions.js) reads Claude Code's own
  // ~/.claude/sessions when started; a test office reads a (normally absent)
  // directory under its runtime dir instead, so the sessions of whoever runs
  // the suite never turn up in it. A test that wants a registry passes its own.
  // The same for the task board (server/tasks.js): never ~/.claude/tasks.
  const extra = Object.entries({
    AGENT_OFFICE_REGISTRY_DIR: join(dir, 'registry'),
    AGENT_OFFICE_TASKS_DIR: join(dir, 'tasks'),
    // Why: a test office never pops a real desktop banner (chat mentions,
    // failed agents, permission waits): notify.sh is swapped for an empty
    // script. A test that wants to see the arguments passes its own.
    AGENT_OFFICE_NOTIFY_SCRIPT: '/dev/null',
    AGENT_OFFICE_TEAMS_DIR: join(dir, 'teams'),
    ...(opts.env ?? {}),
  })
  for (const [key, value] of extra) process.env[key] = value
  try {
    vi.resetModules()
    const server = await import('../server/index.js')
    return { dir, server }
  } finally {
    for (const [key] of extra) delete process.env[key]
  }
}

/** Remove a temp runtime dir created by loadOffice. */
export function removeOffice(office: Office | undefined) {
  if (!office) return
  try { rmSync(office.dir, { recursive: true, force: true }) } catch {}
}

/**
 * POST a JSON body to a token-protected route (/event, /chat/reply, /a2a,
 * /chat/inbox/read, ...) with the server's own bearer token, or a bad one.
 */
export function postAuthed(server: OfficeServer, path: string, body: unknown, token: string = server.AUTH_TOKEN) {
  return request(server.app)
    .post(path)
    .set('Authorization', `Bearer ${token}`)
    .send(body as object)
}

/**
 * GET a route with a bearer token: the office token by default (what the
 * office scripts send), or pass `server.UI_TOKEN` for what the office page
 * sends. Every route but GET /health and the static UI needs one of the two
 * (server/index.js, "Every route needs a token").
 */
export function getAuthed(server: OfficeServer, path: string, token: string = server.AUTH_TOKEN) {
  return request(server.app)
    .get(path)
    .set('Authorization', `Bearer ${token}`)
}

/** GET a route as the office page does: with the UI token from its snapshot. */
export function getUi(server: OfficeServer, path: string) {
  return getAuthed(server, path, server.UI_TOKEN)
}

/** POST a JSON body as the office page does: with the UI token (POST /chat, /chat/typing, /settings, ...). */
export function postUi(server: OfficeServer, path: string, body: unknown) {
  return postAuthed(server, path, body, server.UI_TOKEN)
}

/**
 * GET a route with a request signature instead of a bearer token, the way
 * the hook proves it holds the office token (server/index.js signatureValid):
 * past the token check, but no bearer for the routes that show more to one.
 */
export function getSigned(server: OfficeServer, path: string, token: string = server.AUTH_TOKEN) {
  const ts = String(Date.now())
  const sig = createHmac('sha256', token).update(`GET\n${path}\n${ts}\n`).digest('hex')
  return request(server.app)
    .get(path)
    .set('X-Office-Timestamp', ts)
    .set('X-Office-Signature', sig)
}

/** POST /event with the server's own bearer token (or a bad one). */
export function postEvent(server: OfficeServer, body: unknown, token: string = server.AUTH_TOKEN) {
  return postAuthed(server, '/event', body, token)
}

/**
 * The WebSocket subprotocols the office page offers when it has the office
 * token (src/officeToken.ts): `new WebSocket(url, officeProtocols(server))`
 * is a trusted connection — prompt / reply text and the UI token included.
 * A client that offers none is closed with 1008 (server/index.js, "The WebSocket").
 */
export function officeProtocols(server: OfficeServer, token: string = server.AUTH_TOKEN): string[] {
  return [server.WS_PROTOCOL, `${server.WS_TOKEN_PROTOCOL_PREFIX}${token}`]
}

/** Bind an http.Server to an ephemeral localhost port and return the port. */
export function listen(httpServer: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject)
      resolve((httpServer.address() as AddressInfo).port)
    })
  })
}

/** Spawn an office agent directly through processEvent (no HTTP). */
export function spawnAgent(server: OfficeServer, agent: Record<string, unknown>) {
  return server.processEvent({ type: 'agent_spawned', agent })
}
