/** scripts/install-tool-hooks.mjs — connects other AI tools to the office by editing their own config, and takes it back out exactly. */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { install, status, targetFile, TOOL_IDS, uninstall } from '../scripts/install-tool-hooks.mjs'

const HOOKS_DIR = '/opt/office/hooks'
let home: string
const opts = (extra: Record<string, unknown> = {}) => ({ home, hooksDir: HOOKS_DIR, ...extra })
const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const read = (file: string) => readFileSync(file, 'utf8')
// The folder whose presence says the tool is installed
const TOOL_DIRS: Record<string, string> = { codex: '.codex', gemini: '.gemini', antigravity: '.gemini/antigravity-cli', kimi: '.kimi', opencode: '.config/opencode', devin: '.config/devin' }

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'tool-hooks-')); delete process.env.KIMI_SHARE_DIR })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('every tool', () => {
  it('knows the six tools', () => {
    expect([...TOOL_IDS].sort()).toEqual(['antigravity', 'codex', 'devin', 'gemini', 'kimi', 'opencode'])
  })

  for (const tool of ['codex', 'gemini', 'antigravity', 'kimi', 'opencode', 'devin']) {
    describe(tool, () => {
      beforeEach(() => mkdirSync(join(home, TOOL_DIRS[tool]), { recursive: true }))

      it('says not-installed without the tool, then not-connected, then connected', () => {
        rmSync(join(home, TOOL_DIRS[tool]), { recursive: true, force: true })
        if (tool === 'antigravity') rmSync(join(home, '.gemini'), { recursive: true, force: true })
        expect(status(tool, { home })).toBe('not-installed')
        mkdirSync(join(home, TOOL_DIRS[tool]), { recursive: true })
        expect(status(tool, { home })).toBe('not-connected')
        install(tool, opts())
        expect(status(tool, { home })).toBe('connected')
      })

      it('creates a missing config file, and uninstall removes it again', () => {
        const file = targetFile(tool, home)
        expect(existsSync(file)).toBe(false)
        install(tool, opts())
        expect(existsSync(file)).toBe(true)
        uninstall(tool, { home })
        expect(existsSync(file)).toBe(false)
      })

      it('is idempotent', () => {
        install(tool, opts())
        const once = read(targetFile(tool, home))
        install(tool, opts())
        expect(read(targetFile(tool, home))).toBe(once)
      })

      it('refuses to write through a symlink', () => {
        const real = join(home, 'elsewhere.txt')
        writeFileSync(real, tool === 'kimi' ? '' : '{}')
        mkdirSync(dirname(targetFile(tool, home)), { recursive: true })
        symlinkSync(real, targetFile(tool, home))
        expect(() => install(tool, opts())).toThrow(/symlink/i)
        expect(read(real)).toBe(tool === 'kimi' ? '' : '{}')
      })
    })
  }
})

describe('JSON configs keep what is not ours', () => {
  const cases: [string, string, (cfg: any) => void][] = [
    ['codex', '{\n    "hooks": {\n        "Stop": [{ "hooks": [{ "type": "command", "command": "my-own-hook" }] }]\n    },\n    "other": 1\n}\n', cfg => {
      expect(cfg.other).toBe(1)
      expect(JSON.stringify(cfg.hooks.Stop)).toContain('my-own-hook')
    }],
    ['gemini', '{ "theme": "dark", "hooks": { "BeforeTool": [{ "matcher": "x", "hooks": [{ "type": "command", "command": "mine" }] }] } }', cfg => {
      expect(cfg.theme).toBe('dark')
      expect(JSON.stringify(cfg.hooks.BeforeTool)).toContain('"mine"')
    }],
    ['devin', '{ "model": "example", "permissions": { "mode": "ask" }, "hooks": { "Stop": [{ "matcher": "custom", "hooks": [{ "type": "command", "command": "mine" }] }] } }', cfg => {
      expect(cfg.model).toBe('example')
      expect(cfg.permissions.mode).toBe('ask')
      expect(JSON.stringify(cfg.hooks.Stop)).toContain('"mine"')
    }],
    ['antigravity', '{ "someone-else": { "Stop": [{ "type": "command", "command": "theirs" }] } }', cfg => {
      expect(cfg['someone-else'].Stop[0].command).toBe('theirs')
    }],
  ]

  for (const [tool, original, check] of cases) {
    it(`${tool}: install keeps other entries, backs up once, and uninstall restores the file byte for byte`, () => {
      const file = targetFile(tool, home)
      write(file, original)
      install(tool, opts())
      const cfg = JSON.parse(read(file))
      check(cfg)
      expect(read(file)).toContain('office-relay.py')
      expect(read(`${file}.claude-office.bak`)).toBe(original)
      install(tool, opts())
      expect(read(`${file}.claude-office.bak`)).toBe(original)
      uninstall(tool, { home })
      expect(read(file)).toBe(original)
      expect(existsSync(`${file}.claude-office.bak`)).toBe(false)
    })

    it(`${tool}: uninstall keeps a hook the user added after install`, () => {
      const file = targetFile(tool, home)
      write(file, original)
      install(tool, opts())
      const cfg = JSON.parse(read(file))
      cfg['added-later'] = { note: 'mine' }
      writeFileSync(file, JSON.stringify(cfg))
      uninstall(tool, { home })
      const after = JSON.parse(read(file))
      expect(after['added-later']).toEqual({ note: 'mine' })
      expect(read(file)).not.toContain('office-relay.py')
      expect(existsSync(`${file}.claude-office.bak`)).toBe(false)
      check(after)
    })
  }

  it('keeps a user handler that shares a Codex or Gemini group with ours', () => {
    for (const tool of ['codex', 'gemini']) {
      const file = targetFile(tool, home)
      const event = tool === 'codex' ? 'Stop' : 'BeforeTool'
      const userHandler = { type: 'command', command: 'mine' }
      const officeHandler = { type: 'command', command: `python3 -I "${HOOKS_DIR}/office-relay.py" ${tool}` }
      const group = tool === 'codex'
        ? { hooks: [officeHandler, userHandler] }
        : { matcher: 'custom', hooks: [officeHandler, userHandler] }
      write(file, JSON.stringify({ hooks: { [event]: [group] } }))

      install(tool, opts())
      const installed = JSON.parse(read(file))
      expect(installed.hooks[event].some((entry: any) => entry.hooks.some((hook: any) => hook.command === 'mine'))).toBe(true)
      uninstall(tool, { home })
      const after = JSON.parse(read(file))
      expect(after.hooks[event]).toEqual([tool === 'codex'
        ? { hooks: [userHandler] }
        : { matcher: 'custom', hooks: [userHandler] }])
    }
  })

  it('removes a stale backup when uninstall finds no office handler', () => {
    const file = targetFile('codex', home)
    const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'mine' }] }] } })
    write(file, original)
    write(`${file}.claude-office.bak`, 'stale backup')
    expect(uninstall('codex', { home }).changed).toEqual([])
    expect(read(file)).toBe(original)
    expect(existsSync(`${file}.claude-office.bak`)).toBe(false)
  })

  it('keeps the backup when the JSON config is missing during uninstall', () => {
    const file = targetFile('codex', home)
    const original = JSON.stringify({ model: 'example' })
    write(file, original)
    install('codex', opts())
    rmSync(file)
    expect(uninstall('codex', { home }).changed).toEqual([])
    expect(read(`${file}.claude-office.bak`)).toBe(original)
  })

  it('refuses a symlinked backup and leaves it untouched', () => {
    const file = targetFile('codex', home)
    const original = JSON.stringify({ model: 'example' })
    const target = join(home, 'backup-target')
    write(file, original)
    write(target, 'keep this')
    symlinkSync(target, `${file}.claude-office.bak`)
    expect(() => install('codex', opts())).toThrow(/symlink/i)
    expect(read(file)).toBe(original)
    expect(lstatSync(`${file}.claude-office.bak`).isSymbolicLink()).toBe(true)
    expect(read(target)).toBe('keep this')
  })

  it('ignores a stale temporary file from another process', () => {
    const file = targetFile('codex', home)
    const stale = `${file}.claude-office.${process.pid + 1}.tmp`
    write(stale, 'keep this')
    expect(() => install('codex', opts())).not.toThrow()
    expect(read(file)).toContain('office-relay.py')
    expect(read(stale)).toBe('keep this')
  })

  it('codex: tells the person to approve the hook with /hooks', () => {
    mkdirSync(join(home, '.codex'), { recursive: true })
    expect(install('codex', opts()).notes.join('\n')).toMatch(/\/hooks/)
  })

  // Why Codex too: nobody on the project has run it live yet (Task 8 was skipped)
  it('every tool is labelled experimental, with the issue link', () => {
    for (const tool of ['codex', 'gemini', 'antigravity', 'kimi', 'opencode', 'devin']) {
      mkdirSync(join(home, TOOL_DIRS[tool]), { recursive: true })
      expect(install(tool, opts()).notes.join('\n'), tool).toContain('experimental — tell us if it works')
    }
  })

  it('points each command at the relay with the tool id', () => {
    mkdirSync(join(home, '.codex'), { recursive: true })
    install('codex', opts())
    expect(read(targetFile('codex', home))).toContain(`python3 -I \\"${HOOKS_DIR}/office-relay.py\\" codex`)
  })

  it('passes Antigravity the event name, since its payload has none', () => {
    mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true })
    install('antigravity', opts())
    expect(read(targetFile('antigravity', home))).toContain('antigravity PreToolUse')
  })

  it('installs Devin hooks into shared config without changing other settings or hooks', () => {
    const file = targetFile('devin', home)
    const original = JSON.stringify({
      model: 'example',
      permissions: { mode: 'ask' },
      hooks: { Stop: [{ matcher: 'custom', hooks: [{ type: 'command', command: 'mine' }] }] },
    })
    write(file, original)
    install('devin', opts())
    const cfg = JSON.parse(read(file))
    expect(cfg.model).toBe('example')
    expect(cfg.permissions).toEqual({ mode: 'ask' })
    expect(cfg.hooks.Stop[0]).toMatchObject({ matcher: 'custom', hooks: [{ command: 'mine' }] })
    const events = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'PreCompact', 'PostCompact', 'ContextInput']
    for (const event of events) {
      const groups = cfg.hooks[event]
      const officeHooks = groups.flatMap((group: any) => group.hooks).filter((hook: any) => hook.command.includes('office-relay.py'))
      expect(officeHooks).toHaveLength(1)
      const officeGroup = groups.find((group: any) => group.hooks.includes(officeHooks[0]))
      expect(officeGroup.matcher).toBe('')
      expect(officeGroup.hooks).toHaveLength(1)
      expect(officeHooks[0]).toMatchObject({
        type: 'command',
        command: `python3 -I "${HOOKS_DIR}/office-relay.py" devin || true`,
        timeout: 2,
      })
      expect(officeHooks[0].async).toBeUndefined()
    }
    expect(read(`${file}.claude-office.bak`)).toBe(original)
    const once = read(file)
    install('devin', opts())
    expect(read(file)).toBe(once)
    expect(read(`${file}.claude-office.bak`)).toBe(original)
    uninstall('devin', { home })
    expect(read(file)).toBe(original)
  })

  it('guards a previously installed Devin command on re-install', () => {
    const file = targetFile('devin', home)
    write(file, JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: '',
          hooks: [{
            type: 'command',
            command: `python3 -I "${HOOKS_DIR}/office-relay.py" devin`,
            timeout: 2,
          }],
        }],
      },
    }))
    install('devin', opts())
    const cfg = JSON.parse(read(file))
    expect(cfg.hooks.PreToolUse[0].hooks).toEqual([{
      type: 'command',
      command: `python3 -I "${HOOKS_DIR}/office-relay.py" devin || true`,
      timeout: 2,
    }])
  })

  it('targets Devin config in APPDATA on Windows', () => {
    const appdata = join(home, 'Roaming')
    expect(targetFile('devin', home, { APPDATA: appdata }, 'win32')).toBe(join(appdata, 'devin', 'config.json'))
  })
})

describe('kimi config.toml', () => {
  beforeEach(() => mkdirSync(join(home, '.kimi'), { recursive: true }))

  it('keeps the backup when config.toml is missing during uninstall', () => {
    const file = targetFile('kimi', home)
    const original = 'api_key = "example"\n'
    write(file, original)
    install('kimi', opts())
    rmSync(file)
    expect(uninstall('kimi', { home }).changed).toEqual([])
    expect(read(`${file}.claude-office.bak`)).toBe(original)
  })

  it('adds a marked block of [[hooks]] tables, and uninstall restores the file byte for byte', () => {
    const file = targetFile('kimi', home)
    const original = 'model = "kimi-k2"\n\n[ui]\ntheme = "dark"'
    writeFileSync(file, original)
    install('kimi', opts())
    const text = read(file)
    expect(text).toContain('# >>> claude-office')
    expect(text).toContain('# <<< claude-office')
    expect(text).toMatch(/\[\[hooks\]\]\nevent = "PreToolUse"\ncommand = ".*office-relay\.py.* kimi"\ntimeout = 2\n/)
    uninstall('kimi', { home })
    expect(read(file)).toBe(original)
    expect(existsSync(`${file}.claude-office.bak`)).toBe(false)
  })

  it('keeps [[hooks]] the user wrote', () => {
    const file = targetFile('kimi', home)
    writeFileSync(file, '[[hooks]]\nevent = "Stop"\ncommand = "mine"\n')
    install('kimi', opts())
    uninstall('kimi', { home })
    expect(read(file)).toBe('[[hooks]]\nevent = "Stop"\ncommand = "mine"\n')
  })

  it('refuses a file that lists hooks inline, and says what to add by hand', () => {
    const file = targetFile('kimi', home)
    const inline = 'hooks = [ { event = "Stop", command = "mine" } ]\n'
    writeFileSync(file, inline)
    const { changed, notes } = install('kimi', opts())
    expect(changed).toEqual([])
    expect(notes.join('\n')).toContain('[[hooks]]')
    expect(read(file)).toBe(inline)
  })

  // Why: Kimi reads $KIMI_SHARE_DIR/config.toml, else ~/.kimi/config.toml (src/kimi_cli/share.py)
  it('writes where Kimi reads: ~/.kimi, or $KIMI_SHARE_DIR when set', () => {
    expect(targetFile('kimi', home)).toBe(join(home, '.kimi', 'config.toml'))
    expect(targetFile('kimi', home, { KIMI_SHARE_DIR: join(home, 'share') })).toBe(join(home, 'share', 'config.toml'))
  })

  // Why: Kimi refuses to start on a hook event outside its fixed list (HookEventType in hooks/config.py)
  it('only registers events Kimi accepts', () => {
    const KIMI_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'Notification']
    install('kimi', opts())
    const events = [...read(targetFile('kimi', home)).matchAll(/^event = "(.*)"$/gm)].map(m => m[1])
    expect(events.length).toBeGreaterThan(0)
    for (const e of events) expect(KIMI_EVENTS).toContain(e)
  })

  // Why: Kimi's save_config rewrites the file with tomlkit, dropping our marker comments
  it('finds and removes its hooks after Kimi rewrote the file without the markers', () => {
    const file = targetFile('kimi', home)
    writeFileSync(file, 'model = "kimi-k2"\n')
    install('kimi', opts())
    const rewritten = read(file).replace('# >>> claude-office\n', '').replace('# <<< claude-office\n', '')
      + '\n[[hooks]]\nevent = "Stop"\ncommand = "mine"\n'
    writeFileSync(file, rewritten)
    expect(status('kimi', { home })).toBe('connected')
    expect(uninstall('kimi', { home }).changed).toEqual([file])
    expect(read(file)).not.toContain('office-relay.py')
    expect(read(file)).toContain('model = "kimi-k2"')
    expect(read(file)).toContain('command = "mine"')
    expect(status('kimi', { home })).toBe('not-connected')
    expect(existsSync(`${file}.claude-office.bak`)).toBe(false)
  })
})

// Why: Kimi's config.toml holds its API key; a rewrite must not widen who can read it
describe('file permissions', () => {
  it('keeps a private config private, and writes the backup private', () => {
    mkdirSync(join(home, '.kimi'), { recursive: true })
    const file = targetFile('kimi', home)
    writeFileSync(file, 'api_key = "secret"\n')
    chmodSync(file, 0o600)
    install('kimi', opts())
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(`${file}.claude-office.bak`).mode & 0o777).toBe(0o600)
    uninstall('kimi', { home })
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })
})

describe('opencode plugin', () => {
  it('copies the plugin and removes only our own file', () => {
    mkdirSync(join(home, '.config/opencode'), { recursive: true })
    const hooksDir = join(home, 'hooks')
    write(join(hooksDir, 'opencode-plugin.js'), '/** opencode-plugin.js - Claude Office\'s OpenCode plugin */\nexport const ClaudeOffice = 1\n')
    install('opencode', { home, hooksDir })
    expect(read(targetFile('opencode', home))).toContain("Claude Office's OpenCode plugin")
    writeFileSync(targetFile('opencode', home), 'someone else wrote this')
    uninstall('opencode', { home })
    expect(read(targetFile('opencode', home))).toBe('someone else wrote this')
  })
})
