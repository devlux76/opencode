# First-request prompt budget — local small model

Measured exactly with oMLX `POST /v1/tokenize` (Qwen3.5-9B chat template, tools included) on
requests captured by `local-ai/capture-server.ts`. Turn: `"hello"`; model
`omlx/Qwen3.5-9B-MLX-4bit`; config `local-ai/config/opencode.json`. Neutral working directory
(`OPENCODE_RUN_DIR`), so no project AGENTS.md is included. Raw data: `local-ai/budget/*.json`.

Reproduce:

```bash
bun local-ai/capture-server.ts &
OPENCODE_RUN_DIR=/some/empty/dir local-ai/run.sh --capture run -m omlx/Qwen3.5-9B-MLX-4bit "hello"
bun local-ai/measure.ts local-ai/captures/<newest>.json <label>
```

| stage | total | tools (direct) | Code Mode listing | notes |
|---|---|---|---|---|
| baseline, cwd = packages/cli | 16,406 | 2,056 | 1,797 | repo AGENTS.md injected **twice** (worktree + main checkout) |
| baseline, neutral dir | **6,064** | 2,041 | 1,797 | stock harness, Zhao = "19 tools, none shown" |
| wave C (small policy, small prompt, 8 Zhao pins, subagent/edit/write denied) | 6,293 | 1,448 | 2,920 | Zhao's full descriptions cost ~1.1k |
| + compact pinned MCP descriptions | **5,315** | 1,448 | 1,942 | Zhao primary, 8 signatures visible |

Final first-request composition (5,315): Code Mode listing 1,942 · `execute` 605 ·
`<available_references>` 440 · `<available_skills>` 327 · `question` 306 · `<mcp_instructions>` 268 ·
`# Code Mode` 257 · `<env>` 198 · small system prompt ≈250 · `llm()` guide 115 · `cancel` 103 ·
`skill` 98 · chat-template scaffolding ≈21.

Request shape: `max_completion_tokens: 4096`, `enable_thinking: false`,
`chat_template_kwargs.enable_thinking: false`.

## Context math (Qwen, cap 32,768)

Compaction ceiling = 32,768 − max(15%, min(16k, ¼·window)) = **24,576** (was 16,768 with the fixed
16k floor). So about 19k tokens of working room above the 5.3k fixed prompt. With
`compaction.buffer: "15%"` from config, the ceiling is 27,853. Compaction summaries are routed to
`omlx/LFM3-1.7B-MLX-4bit` (131k context), with background precompute on.

## Remaining levers (not done)

- `<available_references>` (440): the user's personal `files` workspace plugin. Trim only if the
  user wants.
- `question` tool (306): useful interactively; could be hidden for headless runs.
- `execute` (605): the Code Mode entry point, which has to stay.

## Live runs against oMLX (2026-12-04, after the build)

Scratch repo `math.ts`; task: "give add() an optional third parameter c = 0 and include it in the sum; use Zhao".

| run | prompt | steps | wall | result | notes |
|---|---|---|---|---|---|
| 1 | small.txt v1 | 23 | 82 s | ✅ correct | first request 5,351, last ~9.4k, prompt cache hit every step. Failures: non-JS call syntax ×3, `activate_repo` arg guessing ×3, TS `replace_body` refusals ×3 (zhao#213), invented `zhao.read` (zhao#211); finished with `text_edit` preview→apply |
| 2 | small.txt v2 (exact call shapes) | 34 | 132 s | ✅ correct | syntax and activation fixed (activated at step 2). Still stuck on TS `replace_body` (#213), mixed up `text_edit` preview vs apply, and finally overwrote via a `shell` heredoc. The `edit` permission deny did block `Bun.write` inside `execute`. |
| 3 | cap 8192 (compaction probe) | 7 | 34 s | ✅ | context climbed 5,447 → 6,859 (ceiling 6,963). oMLX `loaded_count` 1→2 and +1.02 GB resident = LFM3-1.7B loaded by **background precompute**. Free memory dipped to 17%, recovered to 27%. |

| 4 | cap 8192, 12-step read-only task (full swap) | 12 | 116 s | ✅ | per-step context 5,464 → 7,063, then **5,893** after step 8. The session store has a `compaction` message (`reason: auto`, `status: completed`, model `omlx/LFM3-1.7B-MLX-4bit`, structured `## Objective / ## Requirements …` summary) between assistant steps 8 and 9. Qwen continued 4 more steps on the swapped history and exited 0. The drop is only ~1.2k because `keep.tokens: 4000` retains the recent tail verbatim. |

**Limit stability across discovery polls.** Run 2 hit the prompt cache on every one of 34 steps over 132 s, i.e. across several discovery refreshes. A changed limit would change the selected system prompt (small ≤64k) and the tool set, which would break the cache prefix. Run 4 compacted at exactly the ceiling computed from the 8,192 cap, after ~100 s. So the limit is applied consistently for the whole session.

## 30-turn session (A-style config: Zhao-only, default 32k cap)

30 sequential `run --session` turns on one session in a fresh fixture repo: 13 "add function X" edits interleaved with 17 questions. Driver: scratch `turns30.sh`.

- All 30 turns exited 0. Context grew smoothly from 5,429 to 22,097. Below the 27,853 ceiling, so no compaction was needed. The compaction swap itself is shown in run 4 above.
- Typical turn: 1–3 steps, 6–70 s. One outlier: turn 5 ("list every exported function") took 32 steps / 193 s.
- **Correctness: 16 of 17 expected functions present; `sub` (turn 2) missing.** Turn 2 called `insert_adjacent` without `apply: true` (G15 / zhao#217) and answered "Done. `sub` … has been added". Turns 8, 19 and 23 then built `neg`, `dec` and `abs` on the missing function, so the final file fails `tsc` (`Cannot find name 'sub'` ×2). A silent preview compounds across turns.

## Round 2: Zhao guidance moved to `instructions`, "always `apply: true`" (commit 864dcbf6b8)

The first request grew to 5,599 tokens (+284 for `zhao.md`); `budget/after-config-instructions.json`.

**30-turn session v2:** **17/17 functions, `tsc` clean**, 76 steps / 564 s (v1: 16/17, 100 steps / 1,016 s, worst turn 32 steps → now 5). Context 5,614 → 23,658. Background precompute ran: LFM was seen generating in the oMLX status at turn ~24. The ceiling wasn't reached, so no swap.

**A/B/C v2** (`abc-results.json`; v1 kept in `abc-results-v1.json`):

| arm | task | pass | steps | s | max ctx | errors |
|---|---|---|---|---|---|---|
| A | param | ✅ | 11 (was 39) | 40 | 7,386 | 2 |
| A | newfn | ✅ (was ❌) | 8 | 27 | 7,292 | 2 |
| B | param | ✅ | 3 | 20 | 4,852 | 0 |
| B | newfn | ✅ | 4 | 29 | 5,191 | 1 |
| C | param | ❌ | 14 | 87 | 8,668 | 5 |
| C | newfn | ❌ | 32 | 280 | 20,130 | 8 |

- C/param: `text_edit` without `apply` (silent preview, zhao#217 again) plus #213.
- **C/newfn: regression from this change.** The instructions header renders `Instructions from: <worktree>/local-ai/config/zhao.md`, and the model took that worktree path as the project. It then searched the whole opencode repo for `math.ts` with shell and find. Fix: serve `zhao.md` via `~/.config/opencode-local/zhao.md` (a symlink to the tracked file) so no project-like path leaks.
- B no longer wastes calls on absent Zhao tools (3–4 steps).

> **Validity caveat for every A/B/C round above and below (found 2026-12-04 17:55).** `opencode run`
> without `--standalone` reuses the dev channel's shared background service (`~/.local/state/opencode/service-local.json`).
> That service keeps the `OPENCODE_CONFIG_DIR` of whichever run started it. Within one sweep, arms could therefore run
> on another arm's config. This was proven in the bench dry run: arm B, which has no Zhao, reached a live Zhao server.
> Per-arm *differences* in these rounds are unreliable; per-run mechanics (silent previews, path leak) still hold.
> Fixed in f18918ca7e (`--standalone` per cell). Rerun A/B/C if the arm comparison matters.

## Round 3: config served from `~/.config/opencode-local` (commit 5b1978e693), 2 runs per cell

The prompt no longer contains any repo path; the first request is 5,539 tokens. `abc-results.json` (v2 kept in `abc-results-v2.json`).

| arm | pass | steps (each run) | s | max ctx |
|---|---|---|---|---|
| A Zhao-only | 3/4 | 16, 7, 5, 9 | 22–60 | 6,485–8,600 |
| B built-ins only | 4/4 | 3, 4, 3, 4 | 15–25 | 4,793–5,119 |
| C Zhao + edit | **4/4** (was 0/2) | 8, 6, 10, 6 | 27–47 | 6,953–7,463 |

- The only failure, A/param run 1, is **functionally correct** (`let sum = a + b; sum += c; return sum`), but fails the harness's literal `a + b + c` check. It still took 16 steps: #213 `replace_body` refusals, one `stale_revision`, and 4 raw `Bun.file` reads to see the file (Zhao has no plain "show file", G6/#211).
- C's regression came entirely from the repo-path leak: 0/2 → 4/4.
- **Caveat:** these are toy tasks on a 7-line file. They test tool mechanics, not usefulness, and can't show Zhao's advantage (navigation in large files). B is cheapest here for that reason. The next evaluation should use realistic tasks; see `local-ai-purpose` in memory: the goal is routing free-tier-sized work locally.

## A/B/C study (`local-ai/abc.ts`, 1 run per cell, raw data `local-ai/abc-results.json`)

Arms: **A** Zhao-only (edit/write denied), **B** no Zhao (built-in edit/write), **C** everything (Zhao + edit/write). Fresh `math.ts` per cell, default 32k cap.

| arm | task | pass | steps | s | max ctx | zhao | zhao text_edit | edit/write | read | errors |
|---|---|---|---|---|---|---|---|---|---|---|
| A | param | ✅ | 39 | 224 | 13,839 | 20 | 15 | 0 | 1 | 21 |
| A | newfn | ❌ | 8 | 34 | 6,982 | 6 | 0 | 0 | 0 | 1 |
| B | param | ✅ | 7 | 39 | 5,735 | 2* | 0 | 1 | 1 | 2 |
| B | newfn | ✅ | 9 | 44 | 5,681 | 2* | 0 | 1 | 0 | 2 |
| C | param | ✅ | 10 | 67 | 7,890 | 6 | 2 | 0 | 1 | 3 |
| C | newfn | ✅ | 13 | 79 | 8,120 | 8 | 0 | 0 | 2 | 4 |

\* B's "zhao" calls are failed `tools.zhao.*` calls; Zhao isn't configured in B. The small prompt hardcoded Zhao call shapes.

Findings:
1. **A/newfn failed silently.** `insert_adjacent` was called without `apply: true`, so it was only a preview. The model then read the file and declared success. Zhao's preview-by-default contract is a trap for a 9B model. In A/param it also invented `tools.zhao.apply({ batch_id })`.
2. **A/param burned 39 steps on zhao#213** (TS `replace_body` with braces → `syntax_rejected`) and on text_edit preview/apply churn, and reached 13.8k context. That is 6× B's steps.
3. **Every Zhao arm's first call is `no_active_repo`** (G1 / #216): the model calls `outline` before `activate_repo`.
4. **B leaks Zhao guidance.** Zhao instructions must live in the config that enables Zhao, not in the model-family prompt.
5. **C (Zhao + edit) was the most reliable Zhao arm** and kept context low. For a 9B model today, Zhao for navigation plus a built-in edit fallback beats Zhao-only. Zhao-only becomes viable once #213 is fixed and writes apply by default (or a single-call apply).

Takeaways: the prompt fixes what is Qwen's own (call shape, activation). The remaining step count is dominated by
zhao#213 (TS `replace_body` body span includes braces). Fix that in Zhao before tuning further. One run
each is anecdote; the A/B/C study is the real evaluation.

## Real-task bench (`local-ai/bench.ts`, patchmark fixture, 8 seeded bugs × 3 arms) — stopped early

Stopped by the user at 18:45 on 2026-12-04 after 3 of 24 cells; raw data in `bench-results.json`.
Qwen ran with oMLX's measured context (108,544, no config pin).

Exact settings for this run (snapshot in `bench-settings.json`; later runs write it automatically at start):

| setting | value | source |
|---|---|---|
| model | `omlx/Qwen3.5-9B-MLX-4bit` (mlx-community, 4-bit affine, group size 64) | `bench.ts` |
| opencode | `11c6000075`, `run --standalone`, per-arm config from `config/opencode.json` | harness |
| server | oMLX 0.8.5 on Apple M5, 16 GB | host |
| context window | 108,544 | oMLX model setting (measured) |
| max output | 32,768 | oMLX global `max_tokens`; opencode's `limit.output` (4,096) is not sent as `max_tokens` (verified by capture) |
| thinking | off (`enable_thinking: false`, also in `chat_template_kwargs`) | opencode request body |
| temperature | **1.0** | oMLX global default; the model setting is unset and opencode sends none |
| top_p / top_k | 0.95 / 20 | oMLX model setting |
| repetition penalty | 1.0 | oMLX global default |
| min_p, presence penalty | unset | — |
| DFlash, MTP, TurboQuant KV, ANE prefill | off | oMLX model setting |
| per-cell timeout | 900 s | `bench.ts` |

Two consequences: temperature 1.0 is high for tool-calling, and at 108,544 context the window is above the 65,536
small-model threshold, so neither `small.txt` nor small-window tool hiding was active. Earlier rounds ran at the 32k
cap and had both. Pin temperature and context before comparing these numbers with the A/B/C rounds.

| arm | bug | pass | steps | s | lines changed |
|---|---|---|---|---|---|
| A Zhao-only | m01 | ❌ | 63 | 838 | 0 |
| A Zhao-only | m02 | ❌ | 85 | 900 (timeout) | 0 |
| A Zhao-only | m03 | ❌ | 32 | 526 | 0 |

Qwen never reached an edit. Most calls were `Bun.file(...).text()` line dumps inside `execute`, plus attempts to import
`node:fs` and local files (sandbox-blocked; a model/harness issue, not a Zhao gap). It also opened with `no_active_repo`
(#216) and hit a few `unindexed_file` errors. Peak context stayed under ~50k. Arms B and C were not run, so it is still
open whether this is Zhao-only friction or a 9B model's limit on a real codebase. Resume with
`bun local-ai/bench.ts <scratch> 1 B,C`.
