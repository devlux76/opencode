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

Takeaways: the prompt fixes what is Qwen's own (call shape, activation). The remaining step count is dominated by
zhao#213 (TS `replace_body` body span includes braces). Fix that in Zhao before tuning further. One run
each is anecdote; the A/B/C study is the real evaluation.
