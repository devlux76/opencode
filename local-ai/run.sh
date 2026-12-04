#!/usr/bin/env bash
# Run this dev tree's opencode CLI against local oMLX models with an isolated config.
#
# Usage:
#   local-ai/run.sh [args...]            Normal mode: copies local-ai/config/ to ~/.config/opencode-local and uses it
#                                        and the oMLX provider at its default origin.
#   local-ai/run.sh --capture [args...]  Capture mode: same config, but oMLX requests go to
#                                        OPENCODE_OMLX_ORIGIN=http://127.0.0.1:8099 so they
#                                        are recorded. Requires `bun local-ai/capture-server.ts`
#                                        to be running in another terminal first.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The config is served from a neutral path: opencode prints config-dir paths (instruction files,
# skills) into the prompt, and a repo path misleads the model about its working directory.
mkdir -p ~/.config/opencode-local && cp -R "$ROOT/local-ai/config/." ~/.config/opencode-local/
export OPENCODE_CONFIG_DIR=~/.config/opencode-local

if [ "${1:-}" = "--capture" ]; then
  shift
  export OPENCODE_OMLX_ORIGIN=http://127.0.0.1:8099
fi

exec bun run --cwd "$ROOT/packages/cli" src/index.ts "$@"
