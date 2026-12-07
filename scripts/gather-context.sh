#!/usr/bin/env bash
# Gathers current dev context for chat AI prompt enrichment
#
# Git context comes from the first of these that is a git checkout:
#   $AGENT_OFFICE_PROJECT (if set), the current directory, then this repo.
# Every line is optional — missing git, a non-repo cwd or a stopped office
# server just leave it out.
PORT="${AGENT_OFFICE_PORT:-3334}"
SERVER="http://127.0.0.1:$PORT"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
TOKEN_FILE="${AGENT_OFFICE_HOME:-$HOME/.agent-office}/auth-token"

# curl with the office token (the file the server writes once it is up, the
# same one the hook reads): every route but /health needs it. The header goes
# in through a pipe (-H @file), never on curl's command line, which every
# local user can read in `ps`.
office_curl() {
    local token=""
    [ -r "$TOKEN_FILE" ] && token=$(<"$TOKEN_FILE")
    curl -H @<(printf 'Authorization: Bearer %s\n' "$token") "$@"
}

echo "Current context:"

# Git branch
for dir in "${AGENT_OFFICE_PROJECT:-}" "$PWD" "$REPO_DIR"; do
    [ -n "$dir" ] && [ -d "$dir" ] || continue
    BRANCH=$(git -C "$dir" branch --show-current 2>/dev/null)
    if [ -n "$BRANCH" ]; then
        LAST_COMMIT=$(git -C "$dir" log --oneline -1 2>/dev/null)
        echo "- Branch: $BRANCH"
        echo "- Last commit: $LAST_COMMIT"
        RECENT=$(git -C "$dir" diff --name-only HEAD~1 2>/dev/null | head -3 | sed 's/^/- Changed: /')
        [ -n "$RECENT" ] && echo "$RECENT"
        break
    fi
done

# Active agents
AGENTS=$(office_curl -sf "$SERVER/roster" 2>/dev/null | python3 -c "
import sys,json
d=json.load(sys.stdin)
agents=d.get('activeAgents',[])
if agents:
    for a in agents[:5]:
        print(f\"- Agent: {a.get('name','?')} ({a.get('role','?')}) — {a.get('task','')[:40]}\")
else:
    print('- No active agents')
" 2>/dev/null)
[ -n "$AGENTS" ] && echo "$AGENTS"
exit 0
