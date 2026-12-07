/**
 * Every route needs a token (server/index.js, "Every route needs a token").
 *
 * The table is the Express router itself: every route the loopback app has,
 * the ones server/status.js, permissions.js, sessions.js, tasks.js and
 * health.js mount included, so a route added later is in it without anyone
 * listing it. Each one answers 401 without a token and a wrong one, gets past
 * the token check with the office token, and with the UI token too unless it
 * is one of the routes that take the office token alone (FILE_TOKEN_ROUTES).
 * The exceptions are GET /health, the built UI's static files and, without a
 * build, GET /. Then the WebSocket (the office token or a 1008 close) and the
 * Vite dev origin, which only dev mode lets in.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import WebSocket from 'ws'
import { listen, loadOffice, officeProtocols, removeOffice, type Office, type OfficeServer } from './helpers'

type Method = 'get' | 'post'

/** Every route of the loopback app, from its router: [method, path] with `:params` filled in. */
function routesOf(server: OfficeServer): Array<[Method, string]> {
  const stack = (server.app as unknown as { _router: { stack: Array<{ route?: { path: unknown; methods: Record<string, boolean> } }> } })._router.stack
  const out: Array<[Method, string]> = []
  for (const layer of stack) {
    if (!layer.route) continue
    const path = layer.route.path
    // The CORS preflight (app.options('*')) answers before the token check: checked on its own below
    if (path === '*' && layer.route.methods.options) continue
    // Every route is a plain string path today; anything else would need a sample URL here
    expect(typeof path, String(path)).toBe('string')
    for (const method of Object.keys(layer.route.methods)) {
      expect(['get', 'post'], `${method} ${path}`).toContain(method)
      out.push([method as Method, (path as string).replace(/:[A-Za-z]+/g, 'x')])
    }
  }
  return out
}

/** method + router path, the way the tables below name a route. */
const key = (method: Method, path: string) => `${method.toUpperCase()} ${path}`

// Routes that need the office token itself: the UI token gets past the door but not their own guard
const FILE_TOKEN_ROUTES = new Set([
  'POST /event', 'POST /hook/x', 'POST /status', 'GET /permission/x',
  'POST /chat/reply', 'POST /chat/inbox/read', 'POST /chat/seen', 'POST /chat/react', 'POST /chat/video-mode', 'POST /a2a',
])
// The open ones (GET / is open only without a build: it is the "build the UI" 404)
const OPEN_ROUTES = new Set(['GET /health'])

const INDEX_HTML = '<!DOCTYPE html><html><body><div id="root"></div></body></html>'

function send(server: OfficeServer, method: Method, path: string, token?: string) {
  let req = request(server.app)[method](path)
  if (token !== undefined) req = req.set('Authorization', `Bearer ${token}`)
  return method === 'post' ? req.send({}) : req
}

describe('every route needs a token: the router is the table', () => {
  let office: Office
  let uiDir: string
  let routes: Array<[Method, string]>

  beforeAll(async () => {
    uiDir = mkdtempSync(join(tmpdir(), 'agent-office-require-token-ui-'))
    mkdirSync(join(uiDir, 'sprites'), { recursive: true })
    writeFileSync(join(uiDir, 'index.html'), INDEX_HTML)
    writeFileSync(join(uiDir, 'sprites', 'a.png'), 'png')
    office = await loadOffice({ env: { AGENT_OFFICE_UI_DIR: uiDir } })
    routes = routesOf(office.server)
  })
  afterAll(() => {
    removeOffice(office)
    rmSync(uiDir, { recursive: true, force: true })
  })

  it('the table holds the routes the modules mount, not only index.js\'s own', () => {
    const names = routes.map(([m, p]) => key(m, p))
    for (const name of ['GET /status', 'POST /status', 'GET /permissions', 'GET /permission/x', 'POST /permission/x', 'GET /registry', 'GET /tasks', 'GET /health', 'GET /config', 'GET /chat', 'POST /chat', 'POST /a2a']) {
      expect(names, name).toContain(name)
    }
    // Every route the tables name is a real one (a renamed route must not leave a stale entry behind)
    for (const name of [...FILE_TOKEN_ROUTES, ...OPEN_ROUTES]) expect(names, name).toContain(name)
  })

  it('without a token, or with a wrong one, every route but the open ones answers 401', async () => {
    for (const [method, path] of routes) {
      if (OPEN_ROUTES.has(key(method, path))) continue
      for (const token of [undefined, 'f'.repeat(64), 'not-a-token']) {
        const res = await send(office.server, method, path, token)
        expect(res.status, `${key(method, path)} with ${token ?? 'no token'}`).toBe(401)
        expect(res.headers['www-authenticate'], key(method, path)).toBe('Bearer realm="agent-office"')
      }
    }
  })

  it('with the office token every route gets past the token check', async () => {
    for (const [method, path] of routes) {
      const res = await send(office.server, method, path, office.server.AUTH_TOKEN)
      expect(res.status, key(method, path)).not.toBe(401)
    }
  })

  it('with the UI token every route but those that take the office token alone gets past it', async () => {
    for (const [method, path] of routes) {
      const res = await send(office.server, method, path, office.server.UI_TOKEN)
      if (FILE_TOKEN_ROUTES.has(key(method, path))) expect(res.status, key(method, path)).toBe(401)
      else expect(res.status, key(method, path)).not.toBe(401)
    }
  })

  it('GET /health and the built UI\'s files stay open; the preflight answers before the token check', async () => {
    const health = await request(office.server.app).get('/health')
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({ status: 'ok', uiAvailable: true })
    const page = await request(office.server.app).get('/')
    expect(page.status).toBe(200)
    expect(page.text).toBe(INDEX_HTML)
    expect((await request(office.server.app).get('/sprites/a.png')).status).toBe(200)
    expect((await request(office.server.app).options('/agents').set('Origin', `http://127.0.0.1:${office.server.PORT}`)).status).toBe(204)
  })

  it('a path no route or file has is a 401 without a token too, so a route added later starts protected', async () => {
    expect((await request(office.server.app).get('/a-route-from-the-future')).status).toBe(401)
    expect((await request(office.server.app).post('/a-route-from-the-future').send({})).status).toBe(401)
    expect((await request(office.server.app).get('/a-route-from-the-future').set('Authorization', `Bearer ${office.server.AUTH_TOKEN}`)).status).toBe(404)
  })
})

describe('without a build', () => {
  let office: Office
  beforeAll(async () => {
    office = await loadOffice({ env: { AGENT_OFFICE_UI_DIR: join(mkdtempSync(join(tmpdir(), 'agent-office-require-token-noui-')), 'dist') } })
  })
  afterAll(() => removeOffice(office))

  it('GET / is the open "build the UI" 404, and every other route still needs a token', async () => {
    const res = await request(office.server.app).get('/')
    expect(res.status).toBe(404)
    expect(res.body.error).toMatch(/npm run build/)
    expect((await request(office.server.app).get('/index.html')).status).toBe(401)
    for (const [method, path] of routesOf(office.server)) {
      if (OPEN_ROUTES.has(key(method, path)) || key(method, path) === 'GET /') continue
      expect((await send(office.server, method, path)).status, key(method, path)).toBe(401)
    }
  })
})

// ---------------------------------------------------------------------------
// The WebSocket
// ---------------------------------------------------------------------------

type Outcome = { messages: Array<Record<string, any>>; code?: number; reason?: string }

/** Open /ws, collect what arrives for a moment (or until the server closes it). */
function handshake(url: string, protocols: string[], headers: Record<string, string> = {}): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, { headers })
    const messages: Array<Record<string, any>> = []
    ws.on('message', raw => {
      messages.push(JSON.parse(raw.toString()))
      if (messages.some(m => m.type === 'snapshot')) { ws.terminate(); resolve({ messages }) }
    })
    ws.once('close', (code, reason) => resolve({ messages, code, reason: reason.toString() }))
    ws.once('error', reject)
  })
}

describe('the WebSocket on loopback: the office token or nothing', () => {
  let office: Office
  let url: string
  beforeAll(async () => {
    office = await loadOffice()
    url = `ws://127.0.0.1:${await listen(office.server.httpServer)}/ws`
  })
  afterAll(async () => {
    await new Promise<void>(res => office.server.wss.close(() => res()))
    await new Promise<void>(res => office.server.httpServer.close(() => res()))
    removeOffice(office)
  })

  it('without the office token (none, a wrong one, the UI token) it is closed with 1008 before anything is sent', async () => {
    for (const protocols of [[], ['agent-office'], officeProtocols(office.server, 'f'.repeat(64)), officeProtocols(office.server, office.server.UI_TOKEN)]) {
      expect(await handshake(url, protocols), JSON.stringify(protocols)).toEqual({ messages: [], code: 1008, reason: 'Office token required' })
    }
  })

  it('with it: `auth` trusted, then the snapshot with the UI token', async () => {
    const { messages, code } = await handshake(url, officeProtocols(office.server))
    expect(code).toBeUndefined()
    expect(messages[0]).toEqual({ type: 'auth', trusted: true })
    expect(messages[1]).toMatchObject({ type: 'snapshot', uiToken: office.server.UI_TOKEN })
  })
})

// ---------------------------------------------------------------------------
// The Vite dev origin: dev mode only
// ---------------------------------------------------------------------------

describe('the Vite dev origin is let in only in dev mode', () => {
  const VITE = ['http://localhost:3333', 'http://127.0.0.1:3333', 'http://localhost:3400']

  /** An office whose page may sit on Vite's port: AGENT_OFFICE_UI_PORT=3400, and dev mode or not. */
  async function office(how: 'plain' | 'env' | 'argv') {
    if (how === 'argv') process.argv.push('--dev')
    try {
      return await loadOffice({ env: { AGENT_OFFICE_UI_PORT: '3400', ...(how === 'env' ? { AGENT_OFFICE_DEV: '1' } : {}) } })
    } finally {
      if (how === 'argv') process.argv.splice(process.argv.lastIndexOf('--dev'), 1)
    }
  }

  async function check(o: Office, allowed: boolean) {
    const url = `ws://127.0.0.1:${await listen(o.server.httpServer)}/ws`
    try {
      for (const origin of VITE) {
        const res = await request(o.server.app).get('/agents').set('Origin', origin).set('Authorization', `Bearer ${o.server.UI_TOKEN}`)
        expect(res.status, origin).toBe(allowed ? 200 : 403)
        expect(res.headers['access-control-allow-origin'], origin).toBe(allowed ? origin : undefined)
        const ws = await handshake(url, officeProtocols(o.server), { Origin: origin })
        if (allowed) expect(ws.messages[1], origin).toMatchObject({ type: 'snapshot' })
        else expect(ws, origin).toEqual({ messages: [], code: 1008, reason: 'Forbidden origin' })
      }
      // The server's own origin is allowed either way
      const own = `http://127.0.0.1:${o.server.PORT}`
      expect((await request(o.server.app).get('/health').set('Origin', own)).status).toBe(200)
    } finally {
      await new Promise<void>(res => o.server.wss.close(() => res()))
      await new Promise<void>(res => o.server.httpServer.close(() => res()))
      removeOffice(o)
    }
  }

  it('without --dev or AGENT_OFFICE_DEV=1: refused (403, a 1008 close), the server\'s own origin still allowed', async () => {
    const o = await office('plain')
    expect(o.server.DEV_MODE).toBe(false)
    await check(o, false)
  })

  it('with AGENT_OFFICE_DEV=1: allowed', async () => {
    const o = await office('env')
    expect(o.server.DEV_MODE).toBe(true)
    await check(o, true)
  })

  it('with `node server/index.js --dev`: allowed', async () => {
    const o = await office('argv')
    expect(o.server.DEV_MODE).toBe(true)
    await check(o, true)
  })

  it('what starts the server next to Vite passes --dev: npm run dev:all, start-office.sh and the desktop app\'s dev window', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    expect(pkg.scripts['dev:all']).toContain('node server/index.js --dev')
    expect(readFileSync(join(root, 'scripts', 'start-office.sh'), 'utf8')).toMatch(/^\s*spawn node server\/index\.js --dev$/m)
    expect(readFileSync(join(root, 'electron', 'main.cjs'), 'utf8')).toContain("const args = packaged ? [SERVER_ENTRY] : [SERVER_ENTRY, '--dev']")
  })
})

// ---------------------------------------------------------------------------
// The desktop app's tray: signed GETs, never the token itself
// ---------------------------------------------------------------------------

describe('the tray signs its reads (electron/helpers.cjs signedGetHeaders)', () => {
  const h = createRequire(import.meta.url)('../electron/helpers.cjs')
  let office: Office
  beforeAll(async () => { office = await loadOffice() })
  afterAll(() => removeOffice(office))

  it('a signed GET /agents and /sessions get past the token check; the headers never carry the token', async () => {
    for (const path of ['/agents', '/sessions']) {
      const headers = h.signedGetHeaders(office.server.AUTH_TOKEN, path)
      expect(Object.keys(headers).sort()).toEqual(['X-Office-Signature', 'X-Office-Timestamp'])
      expect(JSON.stringify(headers)).not.toContain(office.server.AUTH_TOKEN)
      const res = await request(office.server.app).get(path).set(headers)
      expect(res.status, path).toBe(200)
    }
    // Signed for another path, or with another token: refused
    expect((await request(office.server.app).get('/sessions').set(h.signedGetHeaders(office.server.AUTH_TOKEN, '/agents'))).status).toBe(401)
    expect((await request(office.server.app).get('/agents').set(h.signedGetHeaders('0'.repeat(64), '/agents'))).status).toBe(401)
    // No token, no headers
    expect(h.signedGetHeaders(null, '/agents')).toEqual({})
    expect(h.signedGetHeaders('not-a-token', '/agents')).toEqual({})
  })
})
