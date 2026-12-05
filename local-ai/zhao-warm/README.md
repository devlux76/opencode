# zhao-warm

Keeps a Zhao code trail warm as working memory for Claude Code. A local LFM3 model runs as a background "homunculus" between Haiku's steps: it thinks about the task and the recent tool calls, and its text is used only as the Zhao `trail` query. Haiku never sees LFM3's text; it only receives the code the trail returns.

## What it does

- **SessionStart** activates the repo in a plugin-owned Zhao MCP session, waits for embeddings, and tells the model that Zhao is active.
- **UserPromptSubmit / PostToolUse** are synchronous and fast. They record the focus (task, last 6 tool calls with inputs and the first 1500 chars of each result, failing test names), deliver a newer trail result if one is ready, and start a detached thinker if the focus changed and none is running. The first prompt of a session runs one synchronous think so the first step has something to deliver.
- **Thinker** (`scripts/zhao-warm.ts think <session_id>`): one LFM3 call with thinking off (max 600 tokens). Its content becomes the notes and the Zhao query (2000 chars); if it is empty, the query falls back to the cleaned task plus identifiers. The trail results are retained with score decay (top 8). One extra pass runs if the focus moved meanwhile.
- **Delivery** is chosen by `ZHAO_WARM_DELIVERY`:
  - `system`: `additionalContext` headed "Relevant code from the project index for the current task:".
  - `memory`: `additionalContext` headed "What I currently know about this code:".
  - `tool`: appended to the output of the next Bash (`stdout`) or MCP (`content`) tool result via `updatedToolOutput`; kept pending when the result shape cannot carry it.
  Items already visible in the context become one-line pointers. Injection happens only when the item set changed. Rendered text stays under 9,500 chars: lowest-scored bodies become pointer lines first, then whole items are dropped, because Claude Code previews large additionalContext as 2 KB.
- **PreCompact** runs one LFM3 call on the task, notes and retained items; its text (up to 9,000 chars) is printed to stdout as instructions for Claude Code's compaction summary. Compaction triggers at 90k tokens when the session sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW=90000`.
- The model's own `zhao` MCP server is a stdio bridge (`scripts/zhao-warm.ts bridge`) that forwards every JSON-RPC message to Zhao over HTTP on the plugin's shared session, so the plugin's active repo and the model's tools agree. (Claude Code overrides a configured `Mcp-Session-Id` header, which is why the bridge exists.)
- Every run appends JSON lines to `${TMPDIR}/zhao-warm/log.jsonl`: `think` (thinkMs, contentChars, reasoningChars, trailMs, items, querySource `lfm` or `fallback`, query), `deliver` (form, chars, items, seq), `precompact`, and errors.

## Install (local marketplace)

Point Claude Code at this directory as a local plugin marketplace, then install `zhao-warm`. Zhao must be listening on `ZHAO_URL` and the LFM server on `LFM_URL`. The hooks fail open (no injection, no output) if LFM or Zhao is down; only SessionStart fails loudly. A thinker that dies leaves its marker in place until the 240 s stale timeout, after which a new thinker can start.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ZHAO_URL` | `http://127.0.0.1:8766/mcp` | Zhao legacy MCP endpoint |
| `LFM_URL` | `http://127.0.0.1:8000` | OpenAI-compatible LFM server |
| `LFM_MODEL` | `LFM3-1.7B-MLX-4bit` | Model for thinker and compaction |
| `LFM_TEMPERATURE` | `0.6` | Sampling temperature |
| `LFM_TOP_K` | `50` | Sampling top_k |
| `LFM_REPETITION_PENALTY` | `1.1` | Sampling repetition penalty |
| `ZHAO_WARM_BUDGET` | `2000` | Token budget for `trail` |
| `ZHAO_WARM_DELIVERY` | `system` | How trail results reach Haiku: `system`, `memory` or `tool` |
| `CLAUDE_PROJECT_DIR` | hook `cwd` or process cwd | Repo to activate |
| `TMPDIR` | system temp | State, locks, and `log.jsonl` live in `zhao-warm/` under it |

## Files

- `scripts/zhao-warm.ts`: the single Bun script (`session-start`, `prompt`, `post-tool`, `precompact`, `think`, `bridge`).
- `hooks/hooks.json`: hook wiring (SessionStart, UserPromptSubmit, PostToolUse, PreCompact).
- `.mcp.json`: the `zhao` stdio server, `bun ${CLAUDE_PLUGIN_ROOT}/scripts/zhao-warm.ts bridge`.
