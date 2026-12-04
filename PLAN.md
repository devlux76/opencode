# PLAN — opencode on a small local model, with Zhao as the primary code tool

Branch `claude/opencode-local-ai-migration-94be60` (worktree), base `185232200c`. **Local-only fork.**
Nothing goes upstream and repo `AGENTS.md` conventions do not apply. Commits stay on this branch.
Supersedes the advisory `PLAN.md` in the main checkout (untracked on `local`). Its verified facts
are reused below, with corrections marked ✱.

## Status (2026-12-04, end of the first run)

| item | state |
|---|---|
| A1–A3 capture stub, token meter, baseline | ✅ `local-ai/capture-server.ts`, `measure.ts`, `BUDGET.md` |
| B1 native `omlx` provider (tools on, embeddings filtered, `OPENCODE_OMLX_CONTEXT_CAP`) | ✅ +5 tests |
| B2 isolated config (`local-ai/config`, `run.sh`, thinking off, output 4096) | ✅ |
| C1 compaction reserve scaled to window | ✅ +8 tests; 70 compaction tests pass |
| C2 small-window tool policy | ✅ +4 tests |
| C3 small-model, Zhao-first system prompt (window ≤ 64k) | ✅ |
| C4 MCP `pinned` config and compact pinned descriptions; 8 Zhao tools pinned | ✅ |
| C5 LFM3 rolling compaction (`agents.compaction.model`, background on) | ✅ config; ⚠ not exercised live |
| C6 subagent/edit/write denied in local config (Zhao is the editor) | ✅ |
| First request | **16,406 → 6,064 (neutral) → 5,315** tokens, Zhao 0 → 8 visible tools |
| typecheck (`packages/core`, `packages/schema`) | ✅ clean |
| Tests | ✅ all touched suites pass. `test/mcp/stdio.test.ts` "kills the descendants…" fails **on the base commit too** (pre-existing) |
| Zhao friction | 14 gaps → issues #208–#216 plus a comment on #201 (`local-ai/ZHAO-FRICTION.md`) |
| Live run against oMLX | ⏸ deliberately not done while the user benchmarks; next step after their context-capacity run |

### In progress at compaction (resume here)

1. **Live run #1 done** (scratch repo at `$SCRATCH/live-repo`, `OPENCODE_RUN_DIR`, normal mode,
   not capture): Qwen made the edit correctly in 82 s over **23 steps**. First prompt 5,351 tokens,
   final ~9.4k, prompt cache working. Memory steady at ~37% free with 1 model loaded. Failures:
   non-JS call syntax ×3, `activate_repo` argument guessing ×3, `replace_body` TS refusals ×3
   (root cause: the TS body span includes the braces, comment on #213), a `zhao.read` that doesn't
   exist (#211), `check` failing without Docker, then `text_edit` preview/apply (succeeded).
2. A Haiku worker is rewriting the `# Editing code` section of
   `packages/core/src/plugin/system-prompt/small.txt`: exact call examples, `activate_repo({path})`
   first, inspect returns source, TS `replace_body` needs braces. **Next:** verify the file, commit,
   re-run the same live task (reset `math.ts` with `git checkout` in the scratch repo first) and
   compare step counts.
3. **Then the LFM compaction live check:** `OPENCODE_OMLX_CONTEXT_CAP=8192` so Qwen's window is
   small, then a multi-step task. Expect oMLX `/health` `loaded_count` 1→2 (LFM summarizer).
   Memory sampler: `$SCRATCH/mem.log`, a background loop. Kill it when done
   (`pkill -f "memory_pressure"` is not it; it's a `while true` subshell; find it with `pgrep -f "sleep 5"`).
4. Record both in BUDGET.md / ZHAO-FRICTION.md, then commit.
`$SCRATCH` = `/tmp/claude-501/s/792601564616/scratchpad`. Commit with
`git -c user.name=devlux76 -c user.email=devlux76@icloud.com`.

## 0. Goal

Make the request opencode sends digestible for a small local model. Today that is
`Qwen3.5-9B-MLX-4bit` on oMLX at `127.0.0.1:8000`, but the model **will change**, so every
mechanism below keys off the *model record* (provider + `limit.context`), never a hard-coded model
id. Zhao is the agent's primary code tool. It is reached through Code Mode's catalog, so its 19
tools cost one namespace line instead of 19 JSON schemas.

The binding limit is memory (16 GB machine, KV cache grows with context). ✱The 2026-12-04 system
crash was caused by the user benchmarking another model **while** opencode was loading and
probing Qwen, i.e. two models at once. It is not evidence that oMLX itself is fragile. Rule: no
live chat probes while the user is benchmarking. The context cap below is accuracy plumbing
(oMLX advertises architectural maxima), not a crash guard.

## 1. Safety rules (orchestrator and every worker)

- Never call `/v1/chat/completions`, `/v1/responses` or `/v1/messages` on oMLX. Those load models and
  allocate KV. Measurement uses **`POST /v1/tokenize`**, which takes `messages` + `tools` +
  `chat_template_kwargs` and applies the real chat template. It is exact and allocates no KV.
  ✱ It does make oMLX **load the model weights** (observed: `loaded_count` 0→1, 6.2 GB for
  Qwen3.5-9B 4-bit). That is safe (63% memory free afterwards), but keep it to one model.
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

- **C5 rolling LFM compaction (user idea)**. opencode already has (a) **incremental** summaries
  (`flattenAndDropOldest` leads with the previous summary, and `buildPrompt` asks only for updated
  sections), (b) **background precompute** (`precompute` forks `summarize` once the prompt reaches
  `ceiling − PRECOMPUTE_LEAD`, and `usePrecomputed` swaps it in), and (c) a configurable summarizer
  (`selectModel` uses the hidden `compaction` agent's model, falling back to the session model).
  Plan: config `agents.compaction.model = omlx/LFM3-1.7B-MLX-4bit` with its own
  `limit.context 131072`, plus `compaction.background: true`. ✱No code change is needed for the
  lead: `precompute` starts at `ceiling − min(PRECOMPUTE_LEAD, (ceiling − cycleStart) / 2)`, which
  already self-scales. The real small-window fix is C1's reserve floor.

### Baseline (2026-12-04, stub capture, "hello", cwd = packages/cli)

16,406 tokens total (`local-ai/budget/baseline-hello.json`). Tools: `cancel, question, skill,
subagent, execute`, 2,056 tokens including the chat-template tool scaffolding. The largest pieces:
Code Mode tools listing 1,797; `<available_skills>` 1,598; `<mcp_instructions>` 268; `# Code Mode`
257; `<env>` 191; tool `question` 306, `execute` 605, `subagent` 571. **AGENTS.md was injected
twice** (≈8k tokens): the repo's own instructions were discovered from both this worktree and the
main checkout above it. That is project content, so the neutral-directory baseline is the real
harness figure (`OPENCODE_RUN_DIR`).

### Wave D — verification and hand-off

- typecheck (`bun typecheck` in `packages/core`) and focused `bun test`, run by the orchestrator.
- Re-capture through the stub: the first-request prompt must be ≤ 8k tokens, measured. The request
  must carry `max_tokens ≤ 4096` and thinking disabled.
- Commit per wave on this branch.

### Context capacity is expected to change (user note, 2026-12-04)

The user will run a "how much context can we handle" tool next. oMLX will then report the
*supported* context as `max_model_len`, and config work on oMLX may raise it. Therefore:
- The provider cap is tunable: `OPENCODE_OMLX_CONTEXT_CAP` (default 32768; `0` = trust oMLX's
  `max_model_len`). It exists only because oMLX currently advertises architectural maxima.
- `local-ai/config` sets per-model `limit.output` only, **not** `limit.context`, so discovery stays
  authoritative.
- Everything in Wave C keys off the resolved window, so a bigger window automatically relaxes the
  small-model behaviour back toward stock.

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
