# Zhao friction log — local-AI migration

Every Haiku worker in this effort is told to work through Zhao only. Each worker's transcript is
audited by `local-ai/zhao-audit.py report <subagents-dir>`. Each failure is classified as:

- **ZHAO-GAP**: the worker left Zhao (or used `text_edit`) because no Zhao tool could do the job
  → filed or appended to an issue on devlux76/zhao.
- **MODEL-CHOICE**: a Zhao tool would have done the job and the worker reached elsewhere
  → a prompting/instruction problem; see "Instruction changes" below.

## Zhao gaps

| # | gap | evidence | issue |
|---|---|---|---|
| G1 | `activate_repo` reports success over the HTTP MCP transport, but the next call on the same connection gets `no_active_repo`; `status` shows `repo:null, roots:[]`. Passing `root=<abs path>` on every call works. Looks like a regression of closed #98. | first explorer wave, 2026-12-04: a worker blocked after 10 calls; reproduced by the orchestrator | #216 |
| G2 | TypeScript: a module-level `const` whose initializer is a call, not an arrow function, is not a symbol, and neither is anything nested inside it. Effect-style code puts almost everything in `const layer = Layer.effect(Svc, Effect.gen(function* () { ... }))`, so `outline` sees only the scaffolding. Example: `packages/core/src/session/context.ts`, where `layer` (L91–264, the whole section builder) is invisible and only `minimalVariant`/`lowerVariant` (arrow consts) appear. `inspect` says to use `text_edit`. | 3 of 4 explorers blocked on this (context.ts, flag.ts registry, global.ts) | #208 |
| G3 | `outline` on a file of top-level expressions/default exports returns `[]` (`packages/cli/src/commands/handlers/run.ts`, 44 lines), so the file can't be navigated at all. | explorer 5 | #208 |
| G4 | No string-literal / text search. Hook names (`"model.request"`), registry keys (`full_codemode`), `pinned: true` and env vars (`OPENCODE_CONFIG_DIR`) can't be found; `search` is identifier-only and returns unrelated hits. | explorers 1 and 5 | #210 |
| G5 | Calls through namespace re-exports (`export * as SystemPrompt` → `SystemPrompt.make(...)`) don't resolve, so `uses(make)` returns unrelated same-named symbols or nothing (repo: 210k unresolved and 368k dynamic refs out of 647k). An empty `uses` can't be told apart from "no callers". | explorer 1 | #209 |
| G7 | **TS named-import calls are not resolved, even in plain named functions.** `uses(defaultCodeMode)` → `[]`. Ground truth (grep): `tool.ts:53` imports it from `./tool/runtime.js` and calls it at `tool.ts:670` (inside `layer`), `:955` (inside generator `codeModeTools`) and `:983`. Same for `modelTools`, `createLocalProviderPlugin`, `calculateCeiling`. `delete`'s `has_callers` guard and `rename` depend on this graph, so on this repo they can delete or rename a used symbol without a refusal. Even **same-file** calls to arrow-const functions are unresolved: in `local-ai/measure.ts` (created by Zhao), `diagnostics` lists the calls to `head` and `sum` as unresolved even though both are defined in that file. | explorer 2 (retry), verified by orchestrator; wave A2 | #209 |
| G8 | TS `new_unresolved` / `diagnostics.unresolved` include JS/Bun globals (`Number`, `URL`, `Response`) and names imported from `node:` modules (`mkdir`), so a real dangling call is buried in noise and workers learn to ignore the field. | wave A1 `create_file local-ai/capture-server.ts` | #214 |
| G9 | `create_file` can't set the file mode, so a new shell script needs a `chmod +x` outside Zhao. | wave B2 `local-ai/run.sh` | #201 comment |
| G10 | **Test files are unaddressable.** A `bun:test` file (`describe`/`test(...)` callbacks) outlines to zero symbols. A worker that can only use Zhao can't see the file, and `text_edit` refuses `ambiguous_match` for a name used 3 times, with no way to scope to one test. Combined with G6, test files can't be maintained through Zhao. (Related to #201 U6 symbol-scoped `text_edit`.) | wave B1b `provider-omlx.test.ts` | #212 |
| G11 | `replace_body` on an **expression-bodied arrow const** (`export const toModel = (item) => ({...})`): the full-definition form refuses `syntax_rejected`, and the body-only form doesn't fit an expression body, so the worker had to use `text_edit`. The same happens on a **block-bodied** arrow const (`const calculateCeiling = (limit, buffer) => { ... }`), which refuses `syntax_rejected` at the body's first line. So in practice arrow consts (most TS functions in this repo) can only be edited through `text_edit`. | wave B1b `omlx.ts` `toModel`; wave C1 `compaction.ts` `calculateCeiling` | #213 |
| G12 | `diagnostics` on a large file (`compaction.ts`, ~1.3k lines) returned ~68k characters, almost all of it unresolved-ref noise (G7/G8). That is larger than a Haiku worker's remaining budget, so the worker skipped post-edit validation. Needs a summary mode (parse errors + counts) by default. | wave C1 | #214 |
| G13 | **Tool descriptions repeat shared boilerplate.** Each write tool (`replace_body`, `insert_adjacent`, `create_file`, `text_edit`, …) restates the apply/preview contract, revision semantics and the Python-compile rule, about 200 Qwen tokens each. A client that lists several tools in full (opencode Code Mode with pinned tools) pays ~800 tokens of repetition per request: measured 285–350 tokens per write tool versus 85–131 for read tools. Put the shared contract in server instructions once and keep per-tool descriptions to what's unique. | wave C measurement, `local-ai/budget/after-wave-c.json` | #215 |
| G14 | `insert_adjacent` refuses `no_definition` for a module-level `const`, so new constants can only be added with `text_edit` (confirms #201 U4 with TS data). | wave C2 `model-policy.ts` | #201 comment |
| G15 | **Preview-by-default fails silently for small models.** Qwen3.5-9B called `insert_adjacent` without `apply: true`, read the unchanged file, and reported success, so the A/B/C cell failed with no error. In another run it invented `tools.zhao.apply({ batch_id })` to commit a preview. The preview result should say "nothing written" and how to commit; or offer a per-session apply-by-default. | A/B/C study, A-zhao-only/newfn and /param | #217 |
| G6 | No way to read a non-code text file (`system.txt` prompt templates, JSON config, `.md`), even though `text_edit`/`create_file` can write them. | expected; workers avoided it | #211 |

## Zhao fixing itself (2026-12-04, PR devlux76/zhao#218 for #213 + #211)

Non-Claude agents restricted to Zhao (opencode `zhao-only` agent, Command Code + Zhao plugin):

| role | model | calls | text_edit | notes |
|---|---|---|---|---|
| plan | qwencloud/auto | 146 | 0 | Used `create_file(apply=false)` collision errors as a file-exists probe (no listing tool). Couldn't read `mcp_docs.py`, module constants or `.md` (#211, #208), and couldn't grep literals (#210). It guessed a fixture name it couldn't see, which broke 16 tests. |
| implement | qwencloud/deepseek-v4.1-flash-1017 | ~290 (stopped at the 17:00 cutoff) | **166** | Nearly every source change was module-level code, imports, constants or docs. On Python, Zhao's own symbol tools cover only `def`/`class` bodies (#208). |
| finish | opencode-go/iceman-contributor-free | 69 | 17 | Tool-set wiring in test constants (#208). |
| test fix | Command Code `stealth/glyph-cluster:free` | 4 | 0 | `inspect` → `replace_body` → `diagnostics`; 23 s. |

The finding: on Zhao's own Python codebase, **#208 (module-level code is not addressable) is the dominant cause of `text_edit` fallback**, ahead of every other gap. Fixing #211 (now `read`) removes the blind spots, but not the edit fallback.

## Model-choice failures

| # | worker task | tool reached for | Zhao tool that would have worked |
|---|---|---|---|
| M1 | map context sections + hooks | `sed` on `model-request.ts` L110–130 | `inspect baseTranscript` |
| M2 | map context sections + hooks | grep/sed on `packages/plugin/src/effect/session.ts` | `outline` + `inspect` (type aliases are symbols) |
| M3 | map plugin loading/flags/CLI | grep/sed on `run/run.ts`, `compaction.ts`, `model-request.ts`, `plugin/agent.ts` (≈6 calls) | `outline`/`inspect` on those function bodies |
| M4 | provider plumbing | `Read schema/src/model.ts` | `inspect Model.Info` |

**Pattern: fallback stickiness.** In wave 0 every model-choice failure came *after* a legitimate
ZHAO-GAP fallback. Once a worker had grep open it kept using it, including for function bodies
Zhao serves well. Workers that met no gap stayed at 0 failures.

**Environment factor: auto-mode guidance leaks into workers.** The orchestrating session runs
in Claude Code "auto mode", whose system guidance ("you can do much of your work through the Bash
tool: read files with cat/sed, search with grep…") reaches Haiku workers in their first ToolSearch
result. Several workers quoted it unprompted. It directly competes with Zhao-first instructions and
likely feeds the MODEL-CHOICE failures. For a cleaner Zhao measurement, run workers outside auto
mode, or use a dedicated agent definition whose tool list excludes Bash/Read.

## Instruction changes

1. Workers are told to pass `root=<worktree>` on **every** Zhao call (workaround for G1).
2. Wave 1+: the known gaps (G2/G4/G6) are named explicitly with the allowed fallback (Grep for the
   literal, then a ranged Read of only those lines). After each fallback the worker must go back to
   Zhao for the next step.
3. Wave 1+: tasks are scoped to stay under ~80k. A fresh general-purpose Haiku worker starts at
   ≈45–50k (wave-0 idle baseline: 57k after 11 calls), so the real work budget is ~60k.

## Per-wave audit totals

| wave | agents | tool calls | zhao calls | failures | max peak ctx |
|---|---|---|---|---|---|
| 0 explore | 8 | 223 | 177 | 30 (≈23 ZHAO-GAP, ≈7 MODEL-CHOICE) | 103k (1 agent over 100k soft cap) |
| all explore (10 workers) | 10 | 273 | 201 (74%) | 52 non-Zhao (36 Bash, 16 Read); 0 text_edit | 103k |
| all build (14 workers) | 14 | 246 | 187 (76%) | 62 text_edit + 30 non-Zhao (19 Read, 10 Bash, 1 Grep) | 114k (2 over 100k, none over 125k) |

**Build-wave reading.** About a third of all Zhao *write* calls were `text_edit`, and nearly every
one was forced by a gap rather than chosen. The causes: G2 (consts and Effect bodies), G10 (test
files), G11 (arrow consts), G6 (JSON config) and imports (#201 U3). The non-Zhao calls were mostly
sanctioned Reads of things Zhao can't see. True MODEL-CHOICE failures in the build waves were rare
(≈3: an unpreviewed apply, a wasteful broad `where`, one Bash-before-Zhao). The dominant issue on
this repo is coverage, not model discipline. Raw per-call data: `local-ai/audit/all.json`.
