#!/usr/bin/env bash
# Run this dev tree's opencode CLI against local oMLX models with an isolated config.
#
# Usage:
#   local-ai/run.sh [args...]            Normal mode: uses local-ai/config/opencode.json
#                                        and the oMLX provider at its default origin.
#   local-ai/run.sh --capture [args...]  Capture mode: same config, but oMLX requests go to
#                                        OPENCODE_OMLX_ORIGIN=http://127.0.0.1:8099 so they
#                                        are recorded. Requires `bun local-ai/capture-server.ts`
#                                        to be running in another terminal first.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export OPENCODE_CONFIG_DIR="$ROOT/local-ai/config"

if [ "${1:-}" = "--capture" ]; then
  shift
  export OPENCODE_OMLX_ORIGIN=http://127.0.0.1:8099
fi

exec bun run --cwd "$ROOT/packages/cli" src/index.ts "$@"
