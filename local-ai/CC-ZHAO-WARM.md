# zhao-warm: a warm Zhao trail for headless Claude Code (Haiku)

`local-ai/zhao-warm/` is a Claude Code plugin. `local-ai/cc-bench.ts` A/B-tests it with headless
`claude -p --model haiku` on the patchmark bench (`local-ai/bench/`: 8 seeded bugs m01–m08).
A run passes when `bun test` passes and `test/` is untouched.

Results: `cc-bench-results-v1.json`, `cc-bench-results-v2.json`. Every Zhao error the model hit is
in `cc-bench-zhao-errors.jsonl`.

## What the plugin does

- **SessionStart** activates Zhao on the project. It blocks until embeddings are complete: progress
  goes to stderr every 2 s, there's no give-up timeout, and it exits 2 if activation fails. The
  model never has to call `activate_repo`.
- **A stdio bridge is the plugin's MCP server.** It forwards JSON-RPC onto the HTTP Zhao session
  the hook activated, so the model's Zhao calls share that activation (verified: the model's
  `embedding_status` showed 185/185 with no `activate_repo` call).
  - The obvious alternative fails: Claude Code overrides a configured `Mcp-Session-Id` header, so
    you can't pin its own HTTP client to a session.
  - Plain stdio Zhao can't bind to the right repo either (`ambiguous_root`, zhao#221), and a second
    Zhao process can't share the store (`store_locked`, zhao#222).
- **Between turns** (`UserPromptSubmit`, `PostToolUse`), a detached `think` asks LFM3-1.7B (oMLX,
  thinking off, temp 0.6, top_k 50, rep 1.1) to plan or debug the current step.
  - LFM3's text is used only as the Zhao `trail` query. Haiku never sees it.
  - The trail's top 8 items are delivered the next time a hook runs, in one of three forms chosen
    by `ZHAO_WARM_DELIVERY`: `system` (a note), `memory` (first person), or `tool` (appended to the
    tool result via `updatedToolOutput`).
  - Items already in context collapse to one-line pointers.
- **PreCompact**: LFM3 lists what must survive compaction. Set `CLAUDE_CODE_AUTO_COMPACT_WINDOW=90000`
  to compact before Haiku's 100k price step.

Claude Code limits that shaped this:
- Hook `additionalContext` over 10,000 chars is saved to a file, and the model sees only a 2 KB
  preview. v1 lost most of its injections this way, so v2 keeps every delivery under 9,500 chars.
- PreCompact can only add instructions; it can't replace the summary.

## v1 (2026-12-04): 4 arms × 8 tasks, LFM3 "inner speech", no size cap

All 32 runs passed. Haiku made **0 Zhao calls in every arm**: it had Read/Edit/Bash and never
needed Zhao.

| arm | turns | tools | out tok | time | cost |
|---|---|---|---|---|---|
| plain | 80 | 72 | 25.1k | 287 s | $0.072 |
| base (Zhao MCP, no plugin) | 59 | 51 | 14.7k | 113 s | $0.052 |
| plugin (inner speech) | 72 | 64 | 25.1k | 444 s | $0.096 |
| plugin-clean | 67 | 59 | 24.5k | 311 s | $0.087 |

- Injections ran 55k–134k chars per run, mostly delivered as 2 KB previews.
- LFM3's inner speech sometimes misdiagnosed the bug (e.g. it blamed `parseCloseBracket` on m02).
- These tasks hit a ceiling for Haiku.

## v2 (2026-12-05): Zhao-only arms, 3 delivery modes

Changes from v1:
- The non-plain arms allow only Zhao tools and `Bash(bun test:*)`, and deny Read/Edit/Write/Glob/Grep.
- LFM3 output is used only as the trail query, with thinking off.
- Deliveries are capped under 10k.

| arm | pass | timeouts (embedding stall) | runs with 0 Zhao calls | Zhao calls | turns | out tok | cost |
|---|---|---|---|---|---|---|---|
| plain | **8/8** | 0 | – | 0 | 67 | 21.7k | $0.062 |
| base | 3/8 | 0 | 4 | 27 | 164 | 71.4k | $0.152 |
| plugin-system | 4/8 | 2 | 2 of 6 | 19 | 115 | 49.5k | $0.114 |
| plugin-memory | 3/8 | 3 | 2 of 5 | 15 | 80 | 30.7k | $0.076 |
| plugin-tool | 2/8 | 2 | 3 of 6 | 10 | 85 | 28.5k | $0.079 |

Turns, tokens and cost are summed over the runs that didn't time out. No run touched `test/` or
edited any file other than the seeded one.

**v2 does not rank the delivery modes.** Two things outside the plugin decided most outcomes.

1. **Zhao bugs** (filed):
   - The **embedding stall** caused all 7 timeouts. Embeddings sat at 146, 153 or 173 of 185 for
     10–15+ minutes with no error after the bench re-created the repo at the same path. The
     SessionStart hook waited, as designed, until the 900 s cell limit. → zhao#230.
   - **Stale index after the repo was re-created**: `activate_repo` lists the changed file as
     `stale` but doesn't reindex it. Every `text_edit`, previews included, is then refused with
     `stale_revision` until the model calls `reindex`. That's 26 of the 35 logged Zhao errors.
     Runs that found `reindex` passed. → zhao#229.
   - **Activation lost on Claude Code's own HTTP client**: `activate_repo` succeeds, then the next
     call returns `no_active_repo` (5 times, in 3 of 8 base runs). This only affects the base arm;
     the plugin's bridge avoids it. → comment on zhao#216.
   - Model mistakes, not filed as bugs:
     - `create_file` outside the repo (`outside_active_root`, correct refusal);
     - `text_edit` called with `content` and no `find` to create a file. That one came back as a
       raw pydantic validation dump instead of a structured error, a small usability gap.
2. **The harness wasn't Zhao-only**, and this was my bug in `cc-bench.ts`.
   - `-p` mode auto-allows read-only Bash (`cat`, `sed -n`, `grep`) even with
     `--allowedTools "Bash(bun test:*)"`, so Haiku read code with Bash and never needed Zhao to
     navigate.
   - Only Bash *writes* (`sed -i`, `perl -pi`) were blocked. In 11 runs Haiku found the correct fix,
     had its Bash edit refused, and **stopped without trying Zhao's `text_edit`**, reporting the fix
     in prose.
   - In two runs it tried the `Artifact` tool as a file editor, which the deny list didn't cover.

What the plugin did change:
- Runs that used Zhao at all: 11 of 17 plugin runs (that didn't time out) vs 4 of 8 base.
- Output tokens per run that didn't time out: 5–8k for the plugin arms vs 8.9k for base.
- LFM3 latency was 5–60 s per think under oMLX contention (other Zhao servers and a pytest run
  shared it), not the 1–2 s measured on an idle machine. Late results sometimes arrived after
  Haiku was done (0 deliveries in 7 runs).

## What to change next

1. **Make the arms really Zhao-only.**
   - Deny `Bash` entirely except `bun test`, and verify by asserting that no `cat`/`grep`/`sed`
     calls appear in the transcript.
   - Deny `Artifact` and any other MCP or editor tools that are present.
   - Add an explicit line to the prompt or plugin context: "edit with `mcp__…zhao__text_edit`".
     The forcing the user asked for is an instruction plus a hard deny, not a deny alone: Haiku
     gives up instead of discovering a tool.
2. **Fail fast on Zhao bugs inside the bench**, not via the cell timeout:
   - If embedding progress doesn't change for 120 s, record the run as `zhao-error: embedding
     stalled` and append it to the errors file. The plugin itself keeps waiting with no give-up
     timeout, as specified.
   - Until zhao#229 is fixed, have the plugin's SessionStart call `reindex` whenever `activate_repo`
     reports `stale` files. This keeps the plugin owning activation, not the model.
3. **Re-run v2** once 1–2 are in, with ≥3 runs per cell. One run per cell can't separate
   system/memory/tool.
4. **Harder tasks.** Plain Haiku passes all 8 in about 19 s each, so the bench can't show a benefit
   from better context. Use multi-file bugs or tasks where the fault is far from the failing test.
5. **Compaction test**: a long task that crosses 90k tokens, to see whether the PreCompact list
   keeps the right code.
6. **Run LFM3 on an idle oMLX**, or with a per-request deadline, so results land in the turn they
   were computed for.

## Installing locally

```bash
claude --plugin-dir /path/to/local-ai/zhao-warm
```

It needs Zhao `--http` on `ZHAO_URL` (default `http://127.0.0.1:8766/mcp`) and oMLX with
LFM3-1.7B-MLX-4bit for the between-turn thinking. See `zhao-warm/README.md` for the env table.
