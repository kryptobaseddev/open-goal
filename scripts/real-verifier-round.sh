#!/bin/sh
# T462: one real verifier round through the built command, on a small made-up project. It starts the real `claude` or `codex` once,
# which spends model use, so it does nothing without OCGOAL_REAL_VERIFIER=1. Usage: real-verifier-round.sh claude|codex
set -eu
[ "${OCGOAL_REAL_VERIFIER:-}" = 1 ] || { echo "set OCGOAL_REAL_VERIFIER=1: this starts one real model run" >&2; exit 2; }
case "${1:-}" in
  claude) provider=claude-code; variable=CLAUDE_CODE_SESSION_ID ;;
  codex) provider=codex; variable=CODEX_THREAD_ID ;;
  *) echo "usage: $0 claude|codex" >&2; exit 2 ;;
esac
cli=$(cd "$(dirname "$0")/.." && pwd)/dist/cli.js
work=$(mktemp -d)
cd "$work"
# The sign-in of the harness is used, never an API key; and nothing of the session this is started from.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID
export CLEO_HOOK_PROVIDER=$provider "$variable=real-round" OCGOAL_LINEAGE="$work.state/lineage.json" OCGOAL_REGISTRY="$work.state/registry.json" OCGOAL_CLEO_BIN=/usr/bin/false
mkdir -p "$work.state" .cleo/goals/real-round
printf '.cleo/\n' > .gitignore
printf 'status: the migration is explained for every behaviour change\n' > proof.txt
cat > .cleo/goals/real-round/goal.yaml <<'GOAL'
schema: goal/v1
id: real-round
title: one real verifier round
intent: {verbatim: see one real round through a Stop}
outcome: proof.txt says the migration is explained
non_goals: [anything else]
criteria:
  - {id: C1, statement: proof.txt is there, check: {kind: file, path: proof.txt}}
  - {id: C2, statement: proof.txt says the migration is explained, check: {kind: verifier, ask: "Does proof.txt say that the migration is explained?"}}
GOAL
git init -q && git add -A && git -c user.name=t -c user.email=t@example.test commit -q -m start
node "$cli" start real-round --session real-round --json
node "$cli" claim --summary "wrote proof.txt" --evidence C1=proof.txt --evidence C2=proof.txt
stop() { printf '{"hook_event_name":"Stop","session_id":"real-round","cwd":"%s"}' "$work" | node "$cli" tick; }
state() { node "$cli" status real-round --json | grep -o '"status":"[a-z_]*"' | head -1; }
stop
# The claim stays open while the verifier works: wait as a worker is told to, then stop again. No new claim, so no second run.
for try in 1 2 3; do
  [ "$(state)" = '"status":"running"' ] || break
  node "$cli" verdict real-round
  stop
done
echo
echo "result: $(state) (expected \"status\":\"complete\"); rounds started: $(grep -c '"type":"verifier-transcript"' .cleo/goals/real-round/ledger.jsonl || true); everything lies in $work"
[ "$(state)" = '"status":"complete"' ]
