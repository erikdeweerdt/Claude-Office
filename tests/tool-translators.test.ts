/** Tool translators — each other AI tool's hook payload becomes the office's existing events (server/tools). */

import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { translateFor, TOOLS } from '../server/tools/index.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/tools/', import.meta.url))
const fixture = (tool: string, name: string) => JSON.parse(readFileSync(join(FIXTURES, tool, `${name}.json`), 'utf8'))
// The event name the relay passes along (the payload's own hook_event_name when it has one)
const run = (tool: string, name: string, event?: string) => {
  const payload = fixture(tool, name)
  return translateFor(tool, payload, event ?? payload.hook_event_name) as any[]
}

describe('translateFor', () => {
  it('is null for a tool it does not know', () => {
    expect(translateFor('nope', {}, 'SessionStart')).toBeNull()
  })

  it('is empty for a payload it does not understand', () => {
    expect(translateFor('codex', 'garbage', 'SessionStart')).toEqual([])
    expect(translateFor('codex', {}, 'SessionStart')).toEqual([])
    expect(translateFor('codex', fixture('codex', 'session-start'), 'NoSuchEvent')).toEqual([])
  })

  it('labels every tool it knows', () => {
    for (const [id, mod] of Object.entries(TOOLS) as [string, any][]) {
      expect(mod.id).toBe(id)
      expect(mod.label).toBeTruthy()
    }
  })
})

describe('devin', () => {
  const SID = 'devin:quiet-meadow'

  it('carries a title on every event, falling back to and clamping the native session id', () => {
    const title = 'Neutral session title'
    const cases: [string, object][] = [
      ['SessionStart', {}],
      ['SessionEnd', {}],
      ['UserPromptSubmit', { prompt: 'Neutral prompt' }],
      ['PreToolUse', { tool_name: 'read', tool_input: { file_path: 'note.txt' } }],
      ['PostToolUse', { tool_name: 'read', tool_response: { success: true, output: 'done' } }],
      ['ContextInput', { text: '<subagent_completion_notification>\n[Background subagent with agent_id=worker-18 completed]\n\nNeutral report\n</subagent_completion_notification>' }],
      ['PermissionRequest', { tool_name: 'read', tool_input: { file_path: 'note.txt' } }],
      ['Stop', { last_assistant_message: 'Neutral reply' }],
      ['PreCompact', { trigger: 'auto' }],
      ['PostCompact', { trigger: 'auto' }],
    ]
    for (const [event, fields] of cases) {
      const events = translateFor('devin', { session_id: 'quiet-meadow', title, ...fields }, event) as any[]
      expect(events.length, event).toBeGreaterThan(0)
      for (const translated of events) expect(translated.title, event).toBe(title)
    }

    const [fallback] = translateFor('devin', { session_id: 'quiet-meadow' }, 'SessionStart') as any[]
    expect(fallback.title).toBe('quiet-meadow')
    const [clamped] = translateFor('devin', { session_id: 'quiet-meadow', title: 'x'.repeat(200) }, 'SessionStart') as any[]
    expect(clamped.title).toBe('x'.repeat(120))
  })

  it('starts and ends a session with the project supplied by the relay', () => {
    expect(run('devin', 'session-start')[0]).toMatchObject({
      type: 'session_started',
      sessionId: SID,
      client: 'devin',
      project: 'demo-app',
      cwd: '/home/user/projects/demo-app',
      source: 'startup',
    })
    expect(run('devin', 'session-end')[0]).toMatchObject({ type: 'session_ended', reason: 'other' })
    expect(translateFor('devin', { session_id: 'quiet-meadow' }, 'SessionStart')?.[0]).toMatchObject({ source: 'startup' })
    expect(translateFor('devin', { session_id: 'quiet-meadow' }, 'SessionEnd')?.[0]).toMatchObject({ reason: 'other' })
  })

  it('passes prompts and turn replies on', () => {
    expect(run('devin', 'user-prompt')[0]).toMatchObject({ type: 'session_prompt', text: 'Review the project files and summarize the next step.' })
    expect(run('devin', 'stop')[0]).toMatchObject({ type: 'session_turn_end', text: 'The task is complete.' })
  })

  it('shows tool-specific work statuses', () => {
    expect(run('devin', 'pre-tool-exec')[0]).toMatchObject({ type: 'agent_working', status: 'running: ls', tool: 'exec' })
    const status = (tool_name: string, tool_input: object) => translateFor('devin', {
      hook_event_name: 'PreToolUse',
      session_id: 'quiet-meadow',
      tool_name,
      tool_input,
      cwd: '/home/user/projects/demo-app',
    }) as any[]
    expect(status('glob', { pattern: 'src/**' })[0]).toMatchObject({ status: 'finding files: src/**', tool: 'glob' })
    expect(status('skill', { skill: 'deploy' })[0]).toMatchObject({ status: 'using /deploy', tool: 'skill' })
    expect(status('mcp_call_tool', { server_name: 'workspace' })[0]).toMatchObject({ status: 'using workspace', tool: 'mcp_call_tool' })
    expect(status('skill', {})[0]).toMatchObject({ status: 'using skill', tool: 'skill' })
    expect(status('mcp_call_tool', {})[0]).toMatchObject({ status: 'using mcp_call_tool', tool: 'mcp_call_tool' })
    expect(status('read', { file_path: '/home/user/projects/demo-app/README.md' })[0]).toMatchObject({ status: 'reading README.md', tool: 'read' })
  })

  it('raises a permission hand with a stable call key and does not claim it is answerable', () => {
    const [permission] = run('devin', 'permission-request')
    const post = {
      ...fixture('devin', 'permission-request'),
      hook_event_name: 'PostToolUse',
      tool_response: { success: true, output: '', error: null },
    }
    const [done] = translateFor('devin', post) as any[]
    expect(permission).toMatchObject({ type: 'session_needs_you', kind: 'permission', toolName: 'write', summary: 'result.txt' })
    expect(permission.callKey).toMatch(/^[a-f0-9]{16}$/)
    expect(done).toMatchObject({ type: 'session_tool_done', toolName: 'write', callKey: permission.callKey })
    expect(permission.answerable).toBeUndefined()
    expect(permission.nonce).toBeUndefined()
    const [execPermission] = translateFor('devin', {
      hook_event_name: 'PermissionRequest',
      session_id: 'quiet-meadow',
      tool_name: 'exec',
      tool_input: { command: 'make test\ncheck results' },
    }) as any[]
    expect(execPermission.summary).toBe('make test check results')
  })

  it('normalizes an exec exit code failure and always marks the call done', () => {
    expect(run('devin', 'post-tool-exec')[0]).toMatchObject({ type: 'session_tool_done', toolName: 'exec' })
    expect(run('devin', 'post-tool-exec-failed')).toEqual([
      expect.objectContaining({ type: 'agent_working', status: 'failed: exec (exit code 1)', failed: true, tool: 'exec' }),
      expect.objectContaining({ type: 'session_tool_done', toolName: 'exec' }),
    ])
    const [failed, done] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'read',
      tool_use_id: 'read:0#0123456789abcdef0123456789abcdef',
      tool_response: { success: false, output: '', error: 'permission denied\ntry again' },
      cwd: '/home/user/projects/demo-app',
    }) as any[]
    expect(failed).toMatchObject({ type: 'agent_working', status: 'failed: read: permission denied try again', failed: true })
    expect(done).toMatchObject({ type: 'session_tool_done', toolName: 'read' })
    const [largeOutputFailure] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'exec',
      tool_response: { success: true, output: `${'x'.repeat(100 * 1024)}\nExit code: 1` },
    }) as any[]
    expect(largeOutputFailure).toMatchObject({ type: 'agent_working', status: 'failed: exec (exit code 1)', failed: true })
  })

  it('spawns a subagent with a role derived from the profile and completes the foreground call', () => {
    const [spawned] = run('devin', 'pre-tool-run-subagent')
    expect(spawned).toMatchObject({
      type: 'agent_spawned',
      agent: {
        id: 'devin:run_subagent:0#00112233445566778899aabbccddeeff',
        name: 'Explore project files',
        role: 'Explore',
        task: 'Explore project files',
        agentType: 'plugin:subagent_explore',
        background: false,
      },
    })
    const [completed, done] = run('devin', 'post-tool-run-subagent')
    expect(completed).toMatchObject({
      type: 'agent_completed',
      agentId: spawned.agent.id,
      result: 'Reviewed the project structure.',
    })
    expect(done).toMatchObject({ type: 'session_tool_done', toolName: 'run_subagent' })
    expect(done.callKey).toMatch(/^[a-f0-9]{16}$/)
    const [reviewer] = translateFor('devin', {
      hook_event_name: 'PreToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: 'run_subagent:1#0123456789abcdef0123456789abcdef',
      tool_input: { profile: 'plugin:code-reviewer', task: 'Review the changes' },
    }) as any[]
    expect(reviewer.agent).toMatchObject({ name: 'Devin agent', role: 'code-reviewer', task: 'Review the changes' })
    const [background] = translateFor('devin', {
      hook_event_name: 'PreToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: 'run_subagent:2#0123456789abcdef0123456789abcdef',
      tool_input: { title: 'Background task', profile: 'general', is_background: true },
    }) as any[]
    expect(background.agent).toMatchObject({ name: 'Background task', role: 'general-purpose', background: true })
  })

  it('does not invent a subagent id when Devin omits tool_use_id', () => {
    const [working] = translateFor('devin', {
      hook_event_name: 'PreToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_input: { title: 'Explore project files', profile: 'subagent_explore' },
    }) as any[]
    expect(working).toMatchObject({ type: 'agent_working', status: 'using run_subagent', tool: 'run_subagent' })
    expect(working.agent).toBeUndefined()

    expect(translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_input: {},
      tool_response: { success: true, output: 'Subagent worker-18 completed successfully: done' },
    })).toEqual([expect.objectContaining({ type: 'session_tool_done', toolName: 'run_subagent' })])
  })

  it('reports failed foreground subagents and clamps successful results', () => {
    const failed = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: 'run_subagent:0#0123456789abcdef0123456789abcdef',
      tool_input: {},
      tool_response: { success: false, output: '', error: 'agent stopped' },
    }) as any[]
    expect(failed[0]).toMatchObject({ type: 'agent_completed', result: 'failed: agent stopped' })
    const [clamped] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: 'run_subagent:3#0123456789abcdef0123456789abcdef',
      tool_response: { success: true, output: `Subagent agent_id=worker-19 completed successfully:\n\n${'x'.repeat(150)}` },
    }) as any[]
    expect(clamped.result).toHaveLength(120)
    const backgroundFailure = translateFor('devin', {
      ...fixture('devin', 'post-tool-run-subagent-background'),
      tool_response: { success: false, output: '', error: 'could not start worker' },
    }) as any[]
    expect(backgroundFailure).toEqual([
      expect.objectContaining({ type: 'agent_completed', result: 'failed: could not start worker' }),
      expect.objectContaining({ type: 'agent_working', status: 'failed: run_subagent: could not start worker', failed: true }),
      expect.objectContaining({ type: 'session_tool_done', toolName: 'run_subagent' }),
    ])
  })

  it('links background workers and completes them from ContextInput or read_subagent', () => {
    const [linked, done] = run('devin', 'post-tool-run-subagent-background')
    expect(linked).toMatchObject({
      type: 'agent_linked',
      agentId: 'devin:run_subagent:0#ffeeddccbbaa99887766554433221100',
      subagentId: 'devin:worker-18',
    })
    expect(done).toMatchObject({ type: 'session_tool_done', toolName: 'run_subagent' })

    expect(run('devin', 'context-input-subagent-completion')[0]).toMatchObject({
      type: 'agent_completed',
      agentId: 'devin:worker-18',
      result: 'Found it. The note contains one neutral line.',
    })
    const failure = {
      ...fixture('devin', 'context-input-subagent-completion'),
      text: '<subagent_completion_notification>\n[Background subagent with agent_id=worker-19 failed]\n\nThe worker could not inspect the note.\n</subagent_completion_notification>',
    }
    expect(translateFor('devin', failure, 'ContextInput')?.[0]).toMatchObject({
      type: 'agent_completed',
      agentId: 'devin:worker-19',
      result: 'failed: The worker could not inspect the note.',
    })
    expect(translateFor('devin', {
      ...fixture('devin', 'context-input-subagent-completion'),
      text: 'Ordinary context with no completion notification.',
    }, 'ContextInput')).toEqual([])
    const longReport = {
      ...fixture('devin', 'context-input-subagent-completion'),
      text: `<subagent_completion_notification>\n[Background subagent with agent_id=worker-20 completed]\n\n${'x'.repeat(1500)}\n</subagent_completion_notification>`,
    }
    expect(translateFor('devin', longReport, 'ContextInput')?.[0].result).toHaveLength(120)
    const malformed = {
      ...fixture('devin', 'context-input-subagent-completion'),
      text: `<subagent_completion_notification>\n[Background subagent with agent_id=worker-18 completed]\n${' '.repeat(3000)}`,
    }
    const started = performance.now()
    expect(translateFor('devin', malformed, 'ContextInput')).toEqual([])
    expect(performance.now() - started).toBeLessThan(200)

    const [readCompleted, readDone] = run('devin', 'post-tool-read-subagent')
    expect(readCompleted).toMatchObject({ type: 'agent_completed', agentId: 'devin:worker-18', result: 'done' })
    expect(readDone).toMatchObject({ type: 'session_tool_done', toolName: 'read_subagent' })
    const parsedReadId = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'read_subagent',
      tool_input: {},
      tool_response: { success: true, output: 'Subagent agent_id=worker-22 completed successfully.' },
    }) as any[]
    expect(parsedReadId[0]).toMatchObject({ type: 'agent_completed', agentId: 'devin:worker-22', result: 'done' })
    const stillRunning = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'read_subagent',
      tool_input: { agent_id: 'worker-18' },
      tool_response: { success: true, output: 'The subagent is still running.' },
    }) as any[]
    expect(stillRunning).toEqual([expect.objectContaining({ type: 'session_tool_done', toolName: 'read_subagent' })])
  })

  it('bounds generated subagent ids while keeping spawn and completion ids identical', () => {
    const toolUseId = 'x'.repeat(500)
    const expected = `devin:${toolUseId.slice(0, 120)}`
    const [spawned] = translateFor('devin', {
      hook_event_name: 'PreToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: toolUseId,
      tool_input: { title: 'Long id probe', profile: 'subagent_explore' },
    }) as any[]
    const [completed] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: toolUseId,
      tool_input: {},
      tool_response: { success: true, output: 'A short result.' },
    }) as any[]
    expect(spawned.agent.id).toBe(expected)
    expect(completed.agentId).toBe(expected)
    expect(spawned.agent.id.length).toBeLessThanOrEqual('devin:'.length + 120)

    const [linked] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: toolUseId,
      tool_input: { is_background: true },
      tool_response: { success: true, output: `agent_id=${'s'.repeat(500)}` },
    }) as any[]
    expect(linked.agentId).toBe(expected)
    expect(linked.subagentId).toBe(`devin:${'s'.repeat(120)}`)

    const [failed] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'run_subagent',
      tool_use_id: toolUseId,
      tool_input: { is_background: true },
      tool_response: { success: false, error: 'start failed' },
    }) as any[]
    expect(failed.agentId).toBe(expected)

    const [readCompleted] = translateFor('devin', {
      hook_event_name: 'PostToolUse',
      session_id: 'quiet-meadow',
      tool_name: 'read_subagent',
      tool_input: { agent_id: 'r'.repeat(500) },
      tool_response: { success: true, output: 'Subagent worker-18 completed.' },
    }) as any[]
    expect(readCompleted.agentId).toBe(`devin:${'r'.repeat(120)}`)
  })

  it('marks compaction, ignores unknown events and requires a session id', () => {
    expect(translateFor('devin', { session_id: 'quiet-meadow', trigger: 'auto' }, 'PreCompact')?.[0]).toMatchObject({ type: 'session_compact', phase: 'pre', trigger: 'auto' })
    expect(translateFor('devin', { session_id: 'quiet-meadow', trigger: 'auto' }, 'PostCompact')?.[0]).toMatchObject({ type: 'session_compact', phase: 'post', trigger: 'auto' })
    expect(translateFor('devin', {}, 'SessionStart')).toEqual([])
    expect(translateFor('devin', { session_id: 'quiet-meadow' }, 'UnknownEvent')).toEqual([])
  })

  it('tags all captured fixture events with Devin and a prefixed session id', () => {
    expectTagged('devin', [
      'session-start', 'user-prompt', 'pre-tool-exec', 'post-tool-exec', 'post-tool-exec-failed',
      'pre-tool-run-subagent', 'post-tool-run-subagent', 'post-tool-run-subagent-background',
      'post-tool-read-subagent', 'context-input-subagent-completion', 'permission-request', 'stop', 'session-end',
    ], name => run('devin', name))
  })
})

describe('codex', () => {
  const SID = 'codex:019a-codex-sess-1'

  it('starts a session, prefixed and tagged, named after the folder', () => {
    const [e] = run('codex', 'session-start')
    expect(e).toMatchObject({ type: 'session_started', sessionId: SID, client: 'codex', project: 'demo-app', cwd: '/Users/someone/demo-app', model: 'gpt-5-codex' })
  })

  it('passes the prompt on', () => {
    expect(run('codex', 'user-prompt')[0]).toMatchObject({ type: 'session_prompt', text: 'add a test for the parser' })
  })

  it('shows the main thread working, with the tool name', () => {
    const [e] = run('codex', 'pre-tool-bash')
    expect(e).toMatchObject({ type: 'agent_working', tool: 'Bash', status: 'running: npm test' })
    expect(e.agentId).toBeUndefined()
  })

  it('marks the tool call done', () => {
    expect(run('codex', 'post-tool-bash')[0]).toMatchObject({ type: 'session_tool_done', toolName: 'Bash' })
  })

  it('raises a hand on a permission request, which the office cannot answer', () => {
    const [e] = run('codex', 'permission-request')
    expect(e).toMatchObject({ type: 'session_needs_you', kind: 'permission', toolName: 'Bash' })
    expect(e.answerable).not.toBe(true)
  })

  it('ends the turn', () => {
    expect(run('codex', 'stop')[0]).toMatchObject({ type: 'session_turn_end', text: 'Added the test.' })
  })

  it('ends the session', () => {
    expect(run('codex', 'session-end')[0]).toMatchObject({ type: 'session_ended', reason: 'exit' })
  })

  it('gives a subagent its office role from its agent_type, and completes the same agent', () => {
    const [start] = run('codex', 'subagent-start')
    expect(start).toMatchObject({ type: 'agent_spawned', agent: { id: 'codex:sub-7', role: 'code-reviewer' } })
    const [stop] = run('codex', 'subagent-stop')
    expect(stop).toMatchObject({ type: 'agent_completed', agentId: 'codex:sub-7' })
  })

  it('tags every event from every fixture with the tool and a prefixed session id', () => {
    for (const name of ['session-start', 'user-prompt', 'pre-tool-bash', 'post-tool-bash', 'permission-request', 'stop', 'session-end', 'subagent-start', 'subagent-stop']) {
      const events = run('codex', name)
      expect(events.length, name).toBeGreaterThan(0)
      for (const e of events) {
        expect(e.client, name).toBe('codex')
        expect(e.sessionId, name).toMatch(/^codex:/)
      }
    }
  })
})

// Every event a tool's fixtures produce carries the tool and a prefixed session id
function expectTagged(tool: string, names: string[], events: (name: string) => any[]) {
  for (const name of names) {
    const out = events(name)
    expect(out.length, `${tool}/${name}`).toBeGreaterThan(0)
    for (const e of out) {
      expect(e.client, name).toBe(tool)
      expect(e.sessionId, name).toMatch(new RegExp(`^${tool}:`))
    }
  }
}

describe('gemini', () => {
  const SID = 'gemini:gem-sess-1'

  it('starts and ends a session', () => {
    expect(run('gemini', 'session-start')[0]).toMatchObject({ type: 'session_started', sessionId: SID, project: 'demo-app', source: 'startup' })
    expect(run('gemini', 'session-end')[0]).toMatchObject({ type: 'session_ended', reason: 'exit' })
  })

  it('takes the prompt from BeforeAgent and the reply from AfterAgent', () => {
    expect(run('gemini', 'before-agent')[0]).toMatchObject({ type: 'session_prompt', text: 'fix the flaky test' })
    expect(run('gemini', 'after-agent')[0]).toMatchObject({ type: 'session_turn_end', text: 'Fixed it.' })
  })

  it('shows tool calls, and a failed one as failed', () => {
    expect(run('gemini', 'before-tool')[0]).toMatchObject({ type: 'agent_working', tool: 'run_shell_command', status: 'running: npm test' })
    expect(run('gemini', 'after-tool')[0]).toMatchObject({ type: 'session_tool_done', toolName: 'run_shell_command' })
    expect(run('gemini', 'after-tool-error')[0]).toMatchObject({ type: 'agent_working', failed: true, tool: 'run_shell_command' })
  })

  it('raises a hand on a ToolPermission notification, unanswerable', () => {
    const [e] = run('gemini', 'notification-permission')
    expect(e).toMatchObject({ type: 'session_needs_you', kind: 'permission', toolName: 'run_shell_command' })
    expect(e.answerable).not.toBe(true)
  })

  it('marks compaction, and ignores model events', () => {
    expect(run('gemini', 'pre-compress')[0]).toMatchObject({ type: 'session_compact', phase: 'pre' })
    expect(run('gemini', 'before-model')).toEqual([])
  })

  it('tags every event', () => {
    expectTagged('gemini', ['session-start', 'before-agent', 'before-tool', 'after-tool', 'after-tool-error', 'after-agent', 'notification-permission', 'pre-compress', 'session-end'], n => run('gemini', n))
  })
})

describe('antigravity', () => {
  // Antigravity payloads carry no event name: the relay passes it along
  const agy = (name: string, event: string) => run('antigravity', name, event)
  const SID = 'antigravity:agy-conv-1'

  it('starts a session in the first workspace folder', () => {
    expect(agy('session-start', 'SessionStart')[0]).toMatchObject({ type: 'session_started', sessionId: SID, project: 'demo-app', model: 'gemini-3-pro' })
  })

  it('shows tool calls, and a failed one as failed', () => {
    expect(agy('pre-tool', 'PreToolUse')[0]).toMatchObject({ type: 'agent_working', tool: 'run_command' })
    expect(agy('post-tool', 'PostToolUse')[0]).toMatchObject({ type: 'session_tool_done', toolName: 'run_command' })
    expect(agy('post-tool-error', 'PostToolUse')[0]).toMatchObject({ type: 'agent_working', failed: true })
  })

  it('shows thinking when an invocation starts, and ends the turn on Stop', () => {
    expect(agy('pre-invocation', 'PreInvocation')[0]).toMatchObject({ type: 'agent_working', status: 'thinking' })
    expect(agy('stop', 'Stop')[0]).toMatchObject({ type: 'session_turn_end' })
  })

  it('has nothing to say without an event name', () => {
    expect(translateFor('antigravity', fixture('antigravity', 'stop'), undefined)).toEqual([])
  })

  it('tags every event', () => {
    const pairs: Record<string, string> = { 'session-start': 'SessionStart', 'pre-tool': 'PreToolUse', 'post-tool': 'PostToolUse', 'pre-invocation': 'PreInvocation', stop: 'Stop' }
    expectTagged('antigravity', Object.keys(pairs), n => agy(n, pairs[n]))
  })
})

describe('kimi', () => {
  const SID = 'kimi:kimi-sess-1'

  it('starts a session in its folder, and ends it', () => {
    expect(run('kimi', 'session-start')[0]).toMatchObject({ type: 'session_started', sessionId: SID, source: 'startup', project: 'demo-app' })
    expect(run('kimi', 'session-end')[0]).toMatchObject({ type: 'session_ended', reason: 'exit' })
  })

  it('passes the prompt on and ends the turn', () => {
    expect(run('kimi', 'user-prompt')[0]).toMatchObject({ type: 'session_prompt', text: 'add a test for the parser' })
    expect(run('kimi', 'stop')[0]).toMatchObject({ type: 'session_turn_end' })
  })

  // Why: Kimi's StopFailure sends error_type / error_message, not error
  it('reports a failed turn with its error message', () => {
    expect(run('kimi', 'stop-failure')[0]).toMatchObject({ type: 'session_error', detail: 'rate_limit: rate limited' })
  })

  it("shows Kimi's Shell tool calls and failures", () => {
    expect(run('kimi', 'pre-tool')[0]).toMatchObject({ type: 'agent_working', tool: 'Shell', status: 'running: npm test' })
    expect(run('kimi', 'post-tool')[0]).toMatchObject({ type: 'session_tool_done', toolName: 'Shell' })
    expect(run('kimi', 'post-tool-failure')[0]).toMatchObject({ type: 'agent_working', failed: true })
  })

  // Why: Kimi has no permission hook event; nothing may claim "needs you"
  it('never says needs-you (Kimi has no permission event)', () => {
    expect(translateFor('kimi', { hook_event_name: 'PermissionRequest', session_id: 's', cwd: '/x', tool_name: 'Shell' })).toEqual([])
  })

  // Why: Kimi's subagent events carry agent_name (the subagent type), no id
  it('spawns and completes a subagent by its name', () => {
    expect(run('kimi', 'subagent-start')[0]).toMatchObject({ type: 'agent_spawned', agent: { id: 'kimi:kimi-sess-1:coder', name: 'coder' } })
    expect(run('kimi', 'subagent-stop')[0]).toMatchObject({ type: 'agent_completed', agentId: 'kimi:kimi-sess-1:coder' })
  })

  it('tags every event', () => {
    expectTagged('kimi', ['session-start', 'user-prompt', 'pre-tool', 'post-tool', 'post-tool-failure', 'stop', 'stop-failure', 'subagent-start', 'subagent-stop', 'session-end'], n => run('kimi', n))
  })

  it('understands nothing from an empty payload', () => {
    for (const tool of ['gemini', 'antigravity', 'kimi']) expect(translateFor(tool, {}, 'SessionStart'), tool).toEqual([])
  })
})

describe('opencode', () => {
  const SID = 'opencode:ses_oc1'

  it('starts a session on session.created, and a subagent when it has a parent', () => {
    expect(run('opencode', 'session-created')[0]).toMatchObject({ type: 'session_started', sessionId: SID, project: 'demo-app' })
    expect(run('opencode', 'subagent-created')[0]).toMatchObject({ type: 'agent_spawned', sessionId: SID, agent: { id: 'opencode:ses_child' } })
  })

  it('marks a prompt on a user message only', () => {
    expect(run('opencode', 'user-message')[0]).toMatchObject({ type: 'session_prompt', sessionId: SID })
    expect(run('opencode', 'assistant-message')).toEqual([])
  })

  it('shows tool calls and permission requests', () => {
    expect(run('opencode', 'tool-before')[0]).toMatchObject({ type: 'agent_working', tool: 'bash', status: 'running: npm test' })
    expect(run('opencode', 'tool-after')[0]).toMatchObject({ type: 'session_tool_done', toolName: 'bash' })
    const [hand] = run('opencode', 'permission-asked')
    expect(hand).toMatchObject({ type: 'session_needs_you', kind: 'permission', toolName: 'bash' })
    expect(hand.answerable).not.toBe(true)
  })

  it('ends the turn when idle, and reports errors, compaction and deletion', () => {
    expect(run('opencode', 'session-idle')[0]).toMatchObject({ type: 'session_turn_end' })
    expect(run('opencode', 'session-error')[0]).toMatchObject({ type: 'session_error' })
    expect(run('opencode', 'session-compacted')[0]).toMatchObject({ type: 'session_compact', phase: 'post' })
    expect(run('opencode', 'session-deleted')[0]).toMatchObject({ type: 'session_ended' })
  })

  // Why: a subagent's own events carry the child session id; they belong to the worker in the parent's office
  it("routes a subagent's tool calls to its worker, and completes it when the child goes idle", () => {
    run('opencode', 'subagent-created')
    const child = (type: string, properties: object) => translateFor('opencode', { type, properties: { sessionID: 'ses_child', ...properties }, directory: '/Users/someone/demo-app' })!
    expect(child('tool.execute.before', { tool: 'bash', args: { command: 'npm test' } })[0]).toMatchObject({ type: 'agent_working', sessionId: SID, agentId: 'opencode:ses_child', status: 'running: npm test' })
    expect(child('tool.execute.after', { tool: 'bash' })).toEqual([])
    expect(child('message.updated', { info: { role: 'user', sessionID: 'ses_child' } })).toEqual([])
    expect(child('session.idle', {})[0]).toMatchObject({ type: 'agent_completed', sessionId: SID, agentId: 'opencode:ses_child' })
  })

  it('tags every event', () => {
    expectTagged('opencode', ['session-created', 'subagent-created', 'user-message', 'tool-before', 'tool-after', 'permission-asked', 'session-idle', 'session-error', 'session-compacted', 'session-deleted'], n => run('opencode', n))
  })
})
