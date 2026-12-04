# PLAN — opencode on a small local model, with Zhao as the primary code tool

Branch `claude/opencode-local-ai-migration-94be60` (worktree), base `185232200c`. **Local-only fork.**
Nothing goes upstream and repo `AGENTS.md` conventions do not apply. Commits stay on this branch.
Supersedes the advisory `PLAN.md` in the main checkout (untracked on `local`). Its verified facts
are reused below, with corrections marked ✱.

## 0. Goal

Make the request opencode sends digestible for a small local model. Today that is
`Qwen3.5-9B-MLX-4bit` on oMLX at `127.0.0.1:8000`, but the model **will change**, so every
mechanism below keys off the *model record* (provider + `limit.context`), never a hard-coded model
id. Zhao is the agent's primary code tool. It is reached through Code Mode's catalog, so its 19
tools cost one namespace line instead of 19 JSON schemas.

The hard limit is memory, not quality: 16 GB machine; KV cache past ~32k tokens has aborted oMLX
and once took the whole machine down. **Every context-window change is a crash guard.**

## 1. Safety rules (orchestrator and every worker)

- Never call `/v1/chat/completions`, `/v1/responses` or `/v1/messages` on oMLX. Those load models and
  allocate KV. Measurement uses **`POST /v1/tokenize`**, which takes `messages` + `tools` +
  `chat_template_kwargs` and applies the real chat template. It is exact and allocates no KV.
- Capturing a real request uses a **capture stub**, a fake OpenAI-compatible server that records the
  body and returns a canned reply. opencode is pointed at the stub, never at oMLX, for capture runs.
- Live model runs (old Phase 6) are **blocked on the user**, who must first cap
  `max_context_window` per model in oMLX (`PUT /admin/api/models/{id}/settings`, admin login).

## 2. Verified map (explorer waves 1–2, 2026-12-04)

**Request assembly.** `session/model-request.ts` `baseTranscript` builds
`system = [agent.system ?? SessionSystemPrompt.make(toolNames), Instructions.join(initial)]`.
`prepare` runs session hooks (`context` | `compaction` | `generate`, via `agentHook`). Hooks
receive `{system, messages, options, tools: {name: {description, input}}}`, and returned
descriptions and schemas overwrite the real ones. Invented tool names are dropped. If any
`http.request`/`http.response` hook exists, the final web `Request` is passed to
`hooks.trigger("session","http.request",…)`. Typings are in `packages/plugin/src/effect/session.ts`.

**Instruction sections** (`session/context.ts` `layer` → `select`, most→least shared, for
prompt-cache stability): CodeMode catalog → CodeMode agents → MCP → references → skills →
machines → discovery → builtins (date/env) → cwd → entries → agent instructions (last).

**Tool selection.** `tool/model-policy.ts` `modelTools` hides `websearch` (unavailable),
`glob/grep/webfetch` (full code mode), and `patch` for non-GPT ✱(GPT hides `edit`+`write`
instead). `direct` is always empty. `tool.ts` (inside `layer`, ~L670) sends a tool to the Code
Mode inventory when `codeModeEnabled && defaultCodeMode(tool) && !keepDirect.has(name)`.
`codemode/catalog.ts` has `INLINE_BUDGET = 0`, so unpinned tools render as a namespace header
only. Pinned tools: read/edit/write/patch/shell/websearch (behind `full_codemode`), plus 4
unflagged `opencode.*` entries (session move, worktree create/list/remove).

**System prompt.** `session/system-prompt.ts` `render` splices shell/write/edit guidance only when
those tools are present. `plugin/optimize.ts` `make(id, optimize, mode)` replaces or appends to
`system[0]` per model. It skips agents with their own `system` and hooks
context/compaction/generate. `Plugins = [OpenAI, Anthropic, Arcee, Meta]`. Templates live in
`plugin/system-prompt/*.txt`.

**Local providers.** `plugin/provider/local.ts` `createLocalProviderPlugin({id, providerID, name,
origin, discover, model})` → `make(origin?, interval="30 seconds")`. It **replaces** capabilities
with `{tools: spec.tools ?? false, …}`; `context` is applied only when > 0. ✱Zero models does *not*
remove the integration. `vllm.ts` is the 20-line template (it omits `tools`, so copying it verbatim
disables tool calling). It is registered in `plugin/provider.ts` `ProviderPlugins`. Defaults are in
`schema/src/model.ts` (`context 200_000, output 32_000`). Config `limit` is overlaid by
`config/plugin/provider.ts` `overlay`.

**Compaction.** `session/compaction.ts` (module-private): `RESERVE_MIN 16_000`,
`RESERVE_SHARE 0.15`, `UNKNOWN_WINDOW 200_000`, `SUMMARY_OUTPUT_FLOOR 32_000`, `SHRINK_STEPS`.
`calculateCeiling`: a config `buffer` applies only if `< window`; otherwise
`window − max(15%, window ≥ 32k ? 16k : 0)`. So at exactly 32k, half the window is reserve.

**oMLX.** `ChatCompletionRequest` accepts `enable_thinking`, `chat_template_kwargs`,
`thinking_budget` and `reasoning_effort`. Per-model admin settings include `max_context_window`
and `max_tool_result_tokens`. Discovered models: 9, among them an embedding model (must be
filtered out), `gemma-4-12B` at 14336 and the rest at 128k–262k.

## 3. Work plan

Each task below is sized for one Haiku worker (≤ ~80k tokens). New worker per task, never reused.
The orchestrator runs typecheck/tests between waves, so workers stay inside Zhao.

### Wave A — measurement (everything else is judged by it)

- **A1 capture stub** `local-ai/capture-server.ts` (Bun.serve). Proxies `GET /health` and
  `/v1/models` from oMLX (read-only). On `POST /v1/chat/completions` it writes the JSON body to
  `local-ai/captures/<ts>.json` and returns a minimal valid **streaming** completion ("ok",
  `finish_reason: stop`, usage).
- **A2 token meter** `local-ai/measure.ts <capture.json>`. Sends `{model, messages, tools}` to
  `/v1/tokenize` for the exact total, then re-tokenizes each piece separately: system[0], each
  instruction section of system[1] (split on its section headings), each tool definition and the
  messages. Prints a table and writes `local-ai/budget/<label>.json`.
- **A3 baseline**: the orchestrator runs `opencode run` (dev tree, isolated
  `OPENCODE_CONFIG_DIR=local-ai/config`) against the stub for one "hello" turn, then measures it.
  Results go into `local-ai/BUDGET.md`, the scoreboard every later change must update.

### Wave B — provider and limits (independent of A, can run in parallel)

- **B1 `plugin/provider/omlx.ts`**: `providerID "omlx"`, origin `http://127.0.0.1:8000`. Discover via
  `/health` + `/v1/models`; keep `owned_by === "omlx" && model_type !== "embedding"`. Model spec:
  `{tools: true, vision: model_type === "vlm", context: min(max_model_len, OMLX_FALLBACK_CONTEXT)}`,
  with `OMLX_FALLBACK_CONTEXT = 32768`. This is the **crash guard**: an unconfigured model can never
  advertise 262k, and a per-model config `limit.context` still overrides it (it is overlaid
  afterwards), so a model tuned to 64k gets 64k. Register in `ProviderPlugins`. Add a unit test
  modeled on the closest local-provider test.
- **B2 isolated config** `local-ai/config/opencode.jsonc`: `providers.omlx.models.<id>.limit`
  (`{context: 32768, output: 4096}` for Qwen), thinking off for omlx (`enable_thinking: false` via
  the request body), compaction settings (`keep.tokens 4000`, `buffer "15%"`), and the zhao MCP
  server. `local-ai/run.sh` wraps `OPENCODE_CONFIG_DIR` + `bun run dev`.

### Wave C — small-window behaviour (after A3 baseline)

- **C1 compaction scaling**: `RESERVE_MIN` scales with the window,
  `min(16_000, floor(window * 0.25))`, and the default `keep` scales with the window too. Add tests
  for windows of 14k, 32k, 128k and 200k. The 128k and 200k results must be unchanged.
- **C2 small-model tool policy**: `modelTools` gets a `small` branch (window ≤ 65536) that hides
  the 4 `opencode.*` session/worktree tools and keeps the rest of Code Mode. Same 200k invariance
  test.
- **C3 small-model system prompt**: a `plugin/system-prompt/small.txt` variant plus an
  optimize-plugin entry matched on **window size** (≤ 65536), not model id. Written for 9B failure
  modes: one tool call at a time, no preamble, explicit Zhao-first discipline (outline → inspect →
  replace_body, pass root).
- **C4 trims driven by the A3 table**: whatever dominates (likely MCP server instructions, skills or
  pinned listings) gets a small-window variant. Each trim is re-measured, and BUDGET.md is updated.

### Wave D — verification and hand-off

- typecheck (`bun typecheck` in `packages/core`) and focused `bun test`, run by the orchestrator.
- Re-capture through the stub: the first-request prompt must be ≤ 8k tokens, measured. The request
  must carry `max_tokens ≤ 4096` and thinking disabled.
- Commit per wave on this branch.

### Blocked on user (documented, not done)

1. Cap `max_context_window` in the oMLX admin per model (server-side guard).
2. Live A/B/C behavioural study (zhao-only / no-zhao / everything) once (1) is in place. The
   harness = capture-free `opencode run` + the audit script.

## 4. Zhao dogfooding

Workers are Haiku and Zhao-first, and every transcript is audited by `local-ai/zhao-audit.py`.
Results go in `local-ai/ZHAO-FRICTION.md`: ZHAO-GAP items are filed on `devlux76/zhao`, and
MODEL-CHOICE items lead to changes in the worker instructions. Known gaps on this repo (G1–G7)
include: activation not persisted over HTTP (so pass `root` on every call); Effect-style module
consts invisible; no literal search; TS named-import calls unresolved (so `uses`/`delete`/`rename`
safety is unreliable here). Workers may fall back to Grep and a ranged Read **only** for those
gaps, and must log each fallback.

## 5. Acceptance

1. `omlx` models appear with `tools: true`. Context is ≤ 32768 unless configured, and the
   embedding model is excluded. Covered by a unit test.
2. Captured first request ≤ 8k tokens (`/v1/tokenize`, chat template included), with a per-section
   table in `local-ai/BUDGET.md`.
3. 200k-window models are byte-identical in tool list, system prompt and compaction math
   (invariance tests).
4. typecheck and the touched tests pass.
5. Friction log complete; ZHAO-GAP issues filed.
