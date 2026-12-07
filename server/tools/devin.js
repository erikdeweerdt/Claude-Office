/**
 * devin.js - Devin CLI hook payloads -> office events.
 *
 * Devin runs Claude-format command hooks (~/.config/devin/config.json, under
 * `hooks`). Every payload has hook_event_name, session_id and (after the first
 * prompt) prompt_id; tool events add tool_name, tool_input and tool_use_id (the
 * same id on a call's PreToolUse, PermissionRequest and PostToolUse), and
 * PostToolUse adds tool_response { success, output, error }. There is no cwd
 * (hooks/office-relay.py adds it from DEVIN_PROJECT_DIR) and no agent id: a
 * subagent's tool calls arrive as the session's own. Events: SessionStart,
 * SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest,
 * Stop, PreCompact, PostCompact, and ContextInput, which relays a background
 * subagent's completion notice. Captured from Devin CLI 3000.16.16.
 */

import { createHash } from 'node:crypto'
import { safely, sessionBase, short, toolStatus } from './common.js'

export const id = 'devin'
export const label = 'Devin'

function officeAgentId(value) {
  const nativeId = short(value, 120)
  return nativeId ? `${id}:${nativeId}` : undefined
}

function roleFor(profile) {
  const name = typeof profile === 'string' ? profile.split(':').pop() : ''
  const normalized = name.toLowerCase()
  if (normalized === 'subagent_explore') return 'Explore'
  if (normalized.includes('review')) return 'code-reviewer'
  return 'general-purpose'
}

function statusFor(tool, input) {
  switch (tool) {
    case 'exec': return toolStatus('Bash', input)
    case 'glob': return `finding files: ${short(input?.pattern, 40) || ''}`
    case 'skill': {
      const skill = short(input?.skill)
      return skill ? `using /${skill}` : toolStatus(tool, input)
    }
    case 'mcp_call_tool': {
      const server = short(input?.server_name, 40)
      return server ? `using ${server}` : toolStatus(tool, input)
    }
    default: return toolStatus(tool, input)
  }
}

function resultFor(response) {
  if (response?.success === false) {
    const error = short(response.error, 110) || 'unknown error'
    return `failed: ${error}`
  }
  const output = short(response?.output, 10000) || ''
  const report = output.replace(/^Subagent agent_id=\S+ completed successfully:\s*/, '')
  return short(report, 120) || 'done'
}

function permissionSummary(tool, input) {
  if (tool === 'exec') {
    const command = typeof input?.command === 'string' ? input.command.replace(/[\r\n]+/g, ' ') : ''
    return short(command, 80) || tool
  }
  if (['read', 'write', 'edit', 'notebook_edit'].includes(tool)) {
    const path = typeof input?.file_path === 'string' ? input.file_path : ''
    return path.split(/[\\/]/).pop() || tool
  }
  return tool
}

/**
 * @param {object} p the raw hook payload
 * @param {string} [event] the hook event name
 * @returns {object[]} office events
 */
export function translate(p, event) {
  return safely(() => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return []
    const sid = short(p.session_id)
    if (!sid) return []
    const name = event || p.hook_event_name
    const base = { ...sessionBase(id, sid, p.cwd), title: short(p.title, 120) || sid }
    const tool = short(p.tool_name, 80) || ''
    const input = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {}
    const callKey = typeof p.tool_use_id === 'string' && p.tool_use_id
      ? createHash('sha256').update(p.tool_use_id).digest('hex').slice(0, 16)
      : undefined
    const out = (type, fields = {}) => ({ ...base, type, ...fields })
    const call = fields => ({ ...fields, ...(callKey ? { callKey } : {}) })

    switch (name) {
      case 'SessionStart':
        return [out('session_started', { source: short(p.source, 20) || 'startup' })]
      case 'SessionEnd':
        return [out('session_ended', { reason: short(p.reason, 40) || 'other' })]
      case 'UserPromptSubmit':
        return [out('session_prompt', { text: short(p.prompt, 2000) })]
      case 'PreToolUse':
        if (tool === 'run_subagent' && officeAgentId(p.tool_use_id)) {
          const profile = short(input.profile, 80)
          const title = short(input.title, 40)
          return [out('agent_spawned', {
            agent: {
              id: officeAgentId(p.tool_use_id),
              name: title || 'Devin agent',
              role: roleFor(profile),
              task: short(input.title || input.task, 80),
              agentType: profile || 'general-purpose',
              background: input.is_background === true,
            },
          })]
        }
        return [out('agent_working', { status: statusFor(tool, input), tool })]
      case 'PostToolUse': {
        const events = []
        const response = p.tool_response && typeof p.tool_response === 'object' ? p.tool_response : {}
        const callAgentId = officeAgentId(p.tool_use_id)
        if (tool === 'run_subagent' && input.is_background === true) {
          if (response.success === false) {
            if (callAgentId) {
              events.push(out('agent_completed', {
                agentId: callAgentId,
                result: resultFor(response),
              }))
            }
          } else {
            const subagent = typeof response.output === 'string'
              ? response.output.match(/agent_id=([A-Za-z0-9_-]+)/)
              : null
            const linkedSubagentId = subagent && officeAgentId(subagent[1])
            if (callAgentId && linkedSubagentId) {
              events.push(out('agent_linked', {
                agentId: callAgentId,
                subagentId: linkedSubagentId,
              }))
            }
          }
        } else if (tool === 'run_subagent' && callAgentId) {
          events.push(out('agent_completed', {
            agentId: callAgentId,
            result: resultFor(response),
          }))
        } else if (tool === 'read_subagent' && typeof response.output === 'string') {
          const completed = response.output.match(/^Subagent (?:agent_id=)?([A-Za-z0-9_-]+) completed\b/)
          if (completed) {
            const nativeId = officeAgentId(input.agent_id) || officeAgentId(completed[1])
            if (nativeId) events.push(out('agent_completed', { agentId: nativeId, result: 'done' }))
          }
        }
        const exit = tool === 'exec' && typeof response.output === 'string'
          ? response.output.slice(-256).match(/Exit code: (\d+)\s*$/)
          : null
        if (exit && Number(exit[1]) !== 0) {
          events.push(out('agent_working', { status: `failed: exec (exit code ${exit[1]})`, failed: true, tool }))
        } else if (response.success === false) {
          const error = (short(typeof response.error === 'string' ? response.error.replace(/[\r\n]+/g, ' ') : '', 60) || '')
          events.push(out('agent_working', { status: `failed: ${tool}: ${error}`, failed: true, tool }))
        }
        events.push(out('session_tool_done', call({ toolName: tool })))
        return events
      }
      case 'ContextInput': {
        const open = typeof p.text === 'string'
          ? p.text.match(/<subagent_completion_notification>\s*\[Background subagent with agent_id=([A-Za-z0-9_-]{1,100}) ([a-z]{1,40})[^\]]{0,200}\]/)
          : null
        if (!open) return []
        const bodyStart = open.index + open[0].length
        const closeAt = p.text.indexOf('</subagent_completion_notification>', bodyStart)
        if (closeAt === -1) return []
        const [, nativeId, status] = open
        const report = p.text.slice(bodyStart, Math.min(closeAt, bodyStart + 1000)).trim()
        const agentId = officeAgentId(nativeId)
        if (!agentId) return []
        const text = status === 'completed'
          ? short(report.trim(), 120) || 'done'
          : short(`${status}: ${report.trim()}`, 120)
        return [out('agent_completed', { agentId, result: text })]
      }
      case 'PermissionRequest':
        return [out('session_needs_you', call({
          kind: 'permission',
          toolName: tool,
          summary: permissionSummary(tool, input),
        }))]
      case 'Stop':
        return [out('session_turn_end', { text: short(p.last_assistant_message, 2000) })]
      case 'PreCompact': case 'PostCompact':
        return [out('session_compact', { phase: name === 'PreCompact' ? 'pre' : 'post', trigger: short(p.trigger, 20) })]
      default:
        return []
    }
  })
}

export default { id, label, translate }
