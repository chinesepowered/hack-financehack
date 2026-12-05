#!/usr/bin/env bash
# Starts a local, self-hosted Coder control plane wired to CapyAP's policy hooks.
# Uses Coder's built-in PostgreSQL unless CODER_PG_CONNECTION_URL is set.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
set -a; . "$ROOT/.env"; set +a

export CODER_HTTP_ADDRESS="${CODER_HTTP_ADDRESS:-127.0.0.1:3000}"
export CODER_ACCESS_URL="${CODER_URL:-http://127.0.0.1:3000}"
# Chat lifecycle hooks are behind an experiment flag in Coder v2.40.
export CODER_EXPERIMENTS="agent-lifecycle-hooks"
export CODER_CHAT_HOOK_URL CODER_CHAT_HOOK_SECRET
export CODER_CHAT_HOOK_TIMEOUT="5s"
# The hook runs on localhost in this demo. Put it behind TLS in production.
export CODER_CHAT_HOOK_ALLOW_INSECURE="true"
export CODER_TELEMETRY_ENABLE="false"
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"

exec "${CODER_BIN:-coder}" server
