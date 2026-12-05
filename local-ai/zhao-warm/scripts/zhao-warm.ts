#!/usr/bin/env bun
import { appendFile, mkdir, rm, stat } from "node:fs/promises"
import { createInterface } from "node:readline"
import { basename, join } from "node:path"

type Json = Record<string, unknown>
type HookInput = {
  session_id?: string
  transcript_path?: string
  cwd?: string
  prompt?: string
  tool_name?: string
  tool_input?: Json
  tool_response?: unknown
}
type Call = { name: string; input: Json }
type Block = { type?: string; name?: string; input?: Json; content?: unknown }
type TrailItem = { name_path: string; file: string; start: number; end: number; rank?: number }
type MemItem = { key: string; file: string; start: number; end: number; name_path: string; body: string; score: number }
type Recent = { name: string; input: string; result: string }
type MemState = {
  projectDir?: string
  task?: string
  calls: Recent[]
  focusSeq: number
  thoughtSeq: number
  notes?: string
  ready?: { seq: number; items: MemItem[]; renderedAt: number }
  delivered?: { seq: number; hash: string }
  thinker?: { startedAt: number }
}
type Status = { configured?: boolean; counts?: { embedded?: number; total?: number } }
type Rpc = { status: number; sid?: string; messages: Json[]; message?: { result?: { content?: { text?: string }[] }; error?: unknown } }
type ChatReply = { choices?: { message?: { content?: string } }[] }
type Row = { m: MemItem; seen: boolean }
type Shown = { row: Row; mode: "full" | "pointer" | "dropped" }
type Seen = { reads: { file: string; start: number; end: number }[]; inspected: { file: string; name: string }[]; results: string }

const ZHAO_URL = process.env.ZHAO_URL ?? "http://127.0.0.1:8766/mcp"
const LFM_URL = process.env.LFM_URL ?? "http://127.0.0.1:8000"
const LFM_MODEL = process.env.LFM_MODEL ?? "LFM3-1.7B-MLX-4bit"
// LFM3 runs with thinking off. Its content is the homunculus's notes and the Zhao query.
const SAMPLING = {
  temperature: Number(process.env.LFM_TEMPERATURE ?? 0.6),
  top_k: Number(process.env.LFM_TOP_K ?? 50),
  repetition_penalty: Number(process.env.LFM_REPETITION_PENALTY ?? 1.1),
}
const BUDGET = Number(process.env.ZHAO_WARM_BUDGET ?? 2000)
const DELIVERY = process.env.ZHAO_WARM_DELIVERY ?? "system"
const DELIVERY_FORMS = new Set(["system", "memory", "tool"])
const STATE_DIR = join(process.env.TMPDIR ?? "/tmp", "zhao-warm")
const LOG_PATH = join(STATE_DIR, "log.jsonl")
const LOCK_STALE_MS = 120_000
const THINK_STALE_MS = 240_000
const THINK_TIMEOUT_MS = 120_000
const THINK_MAX_TOKENS = 600
const COMPACT_MAX_TOKENS = 800
const NOTES_CHARS = 3000
const MEMORY_ITEMS = 8
const DECAY = 0.6
const RENDER_LIMIT = 9500
const FOCUS_CALLS = 6
const FOCUS_RESULT_CHARS = 1500
const QUERY_CHARS = 2000
const COMPACT_LIMIT = 9000
const QUERY_LIMIT = 1500
const HEADS: Record<string, string> = {
  system: "Relevant code from the project index for the current task:",
  memory: "What I currently know about this code:",
  tool: "[project index: code related to the current task]",
}
const THINK_SYSTEM =
  "You are debugging alongside a programmer. Think about the failing tests and the recent tool calls: form hypotheses about where the bug is, which functions and files are involved, and what to look at next. Write your current notes: hypotheses, suspect functions/files, open questions."
const COMPACT_SYSTEM =
  "List what must survive a context compaction for this debugging task: the task, confirmed facts, the current hypothesis, files and functions involved, what was already tried. Be terse."
// Same clean-query rules as packages/core/src/plugin/zhao-trail.ts (cleanQuery).
const EXCERPT_LINE = [
  /^\s*\d+\s*\|/, // numbered source excerpt, as in "56 |     expect(...)"
  /^\s*\^+\s*$/, // caret marker under an excerpt
  /^\s*at\s+\S/, // stack frame, as in "at <anonymous> (./test/x.test.ts:56:43)"
  /\S+\.\w+:\d+/, // any file:line reference
]
// Assertion output that fenced blocks often carry: expected/received, got/want, diff lines, errors.
const ASSERTION_LINE = /expected|received|\bgot\b|\bwant\b|^\s*[-+] |error:/i
const FILE_RE = /[\w./-]+\.(?:tsx?|jsx?|py|go|ex|exs|json|md|css|html|ya?ml)\b/g
const FILE_EXT_RE = /\.(?:tsx?|jsx?|py|go|ex|exs|json|md|css|html|ya?ml)$/
const CAMEL_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b/g
const SNAKE_RE = /\b[a-z]+(?:_[a-z0-9]+)+\b/g
const DOTTED_RE = /\b[A-Za-z_]\w*\.[A-Za-z_]\w*\b/g
const PATH_RE = /\b[A-Za-z_][\w-]*\/[A-Za-z_][\w-]*(?![\w.\/-])/g

async function main(): Promise<void> {
  const command = process.argv[2]
  await mkdir(STATE_DIR, { recursive: true })
  if (!DELIVERY_FORMS.has(DELIVERY)) throw new Error(`unknown ZHAO_WARM_DELIVERY: ${DELIVERY}`)
  if (command === "bridge") return bridge(process.env.CLAUDE_PROJECT_DIR ?? process.cwd())
  if (command === "think") return think(process.argv[3] ?? "unknown")
  const input = await readHookInput()
  const dir = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd()
  if (command === "session-start") return sessionStart(input, dir)
  if (command === "prompt" || command === "post-tool") return memory(command, input, dir)
  if (command === "precompact") return precompact(input)
  throw new Error(`unknown subcommand: ${command}`)
}

main().catch(async (error: unknown) => {
  const command = process.argv[2]
  const message = error instanceof Error ? error.message : String(error)
  if (command === "prompt" || command === "post-tool" || command === "precompact" || command === "think") {
    await log({ event: command, error: message }).catch(() => undefined)
    process.exit(0)
  }
  process.stderr.write(`zhao-warm: ${message}\n`)
  process.exit(2)
})

async function bridge(dir: string): Promise<void> {
  const state = { sid: await ensureSession(dir) }
  const jobs: Promise<void>[] = []
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) jobs.push(relay(dir, state, line))
  }
  await Promise.all(jobs)
}

async function relay(dir: string, state: { sid: string }, line: string): Promise<void> {
  const msg: Json = JSON.parse(line)
  if (msg.id === undefined || msg.method === undefined) {
    await send(dir, state, msg).catch((error: unknown) => process.stderr.write(`zhao-warm bridge: ${errorText(error)}\n`))
    return
  }
  await send(dir, state, msg)
    .then((rpc) => {
      const replies = rpc.messages.filter((reply) => reply.id === msg.id)
      if (replies.length === 0) throw new Error(`no reply to ${String(msg.method)} (HTTP ${rpc.status})`)
      replies.forEach(writeLine)
    })
    .catch((error: unknown) => writeLine({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: errorText(error) } }))
}

async function send(dir: string, state: { sid: string }, msg: Json): Promise<Rpc> {
  const rpc = await post(state.sid, msg)
  if (rpc.status !== 404) return rpc
  state.sid = await ensureSession(dir)
  return post(state.sid, msg)
}

function writeLine(msg: Json): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function sessionStart(input: HookInput, dir: string): Promise<void> {
  const sid = await ensureSession(dir)
  const activated = await call(sid, "activate_repo", { path: dir })
  const status = await waitForEmbeddings(sid)
  await rm(memPath(input.session_id ?? "unknown"), { force: true })
  const context = `Zhao is active on ${dir} (${String(activated.files)} files, ${String(activated.symbols)} symbols, embeddings done); my zhao tools share this session, no need to call activate_repo.`
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }))
  await log({ event: "session-start", session_id: input.session_id, files: activated.files, symbols: activated.symbols, embedded: status.counts?.embedded, total: status.counts?.total })
}

async function waitForEmbeddings(sid: string): Promise<Status> {
  const status = (await call(sid, "embedding_status", {})) as Status
  const embedded = status.counts?.embedded ?? 0
  const total = status.counts?.total ?? 0
  process.stderr.write(`zhao-warm: embeddings ${embedded}/${total}\n`)
  if (!status.configured || embedded >= total) return status
  await Bun.sleep(2000)
  return waitForEmbeddings(sid)
}

async function memory(event: "prompt" | "post-tool", input: HookInput, dir: string): Promise<void> {
  const sessionId = input.session_id ?? "unknown"
  const file = memPath(sessionId)
  const current = event === "post-tool" ? { name: input.tool_name ?? "", input: input.tool_input ?? {}, response: resultText(input.tool_response) } : undefined
  await updateState(file, (s) => ({
    ...s,
    projectDir: dir,
    task: event === "prompt" ? (input.prompt ?? "") : s.task,
    calls: current ? [...s.calls, { name: current.name, input: JSON.stringify(current.input).slice(0, 200), result: current.response.slice(0, FOCUS_RESULT_CHARS) }].slice(-FOCUS_CALLS) : s.calls,
    focusSeq: s.focusSeq + 1,
  }))
  const before = await readState(file)
  if (event === "prompt" && !before.ready) await thinkOnce(file, sessionId, dir, true)
  await deliver(event, input, dir, file, current)
  await startThinker(sessionId)
}

async function deliver(event: "prompt" | "post-tool", input: HookInput, dir: string, file: string, current: (Call & { response: string }) | undefined): Promise<void> {
  const state = await readState(file)
  const ready = state.ready
  if (!ready || ready.seq <= (state.delivered?.seq ?? 0)) return
  const hash = keysHash(ready.items)
  if (hash === state.delivered?.hash) return markDelivered(file, ready.seq, hash)
  if (DELIVERY === "tool" && event === "prompt") return
  const transcript = await readTranscript(input.transcript_path)
  const allCalls = current ? [...transcript.calls, current] : transcript.calls
  const allResults = current ? [...transcript.results, current.response] : transcript.results
  const seen = buildSeen(allCalls, allResults, dir)
  const head = HEADS[DELIVERY]
  const shown = fit(ready.items.map((m) => ({ m, seen: isSeen(m, seen) })), RENDER_LIMIT - head.length - 1)
  if (shown.kept === 0) return markDelivered(file, ready.seq, hash)
  const rendered = `${head}\n${shown.text}`
  if (DELIVERY === "tool") {
    const updated = withToolOutput(input.tool_response, rendered)
    if (!updated) return
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: updated } }))
  } else {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event === "prompt" ? "UserPromptSubmit" : "PostToolUse", additionalContext: rendered } }))
  }
  await log({ event: "deliver", session_id: input.session_id, form: DELIVERY, chars: rendered.length, items: shown.kept, seq: ready.seq })
  await markDelivered(file, ready.seq, hash)
}

// Keeps the most relevant items under the budget: lowest-scored full bodies become pointer lines first, then whole items are dropped.
function fit(rows: Row[], budget: number): { text: string; kept: number } {
  const shown: Shown[] = rows.map((row): Shown => ({ row, mode: row.seen ? "pointer" : "full" }))
  for (;;) {
    const live = shown.filter((s) => s.mode !== "dropped")
    const text = live.map(lineOf).join("\n")
    if (text.length <= budget) return { text, kept: live.length }
    const full = shown.findLast((s) => s.mode === "full")
    if (full) {
      full.mode = "pointer"
      continue
    }
    const last = shown.findLast((s) => s.mode !== "dropped")
    if (!last) return { text: "", kept: 0 }
    last.mode = "dropped"
  }
}

function lineOf(s: Shown): string {
  const { m, seen } = s.row
  const pointer = `- ${itemLine(m)}`
  if (s.mode === "full") return `${pointer}\n${indent(m.body)}`
  return seen ? `${pointer} (I've already read this)` : pointer
}

// Tool form: append to the tool's own output. Returns undefined when the response shape cannot carry text, so the delivery stays pending.
function withToolOutput(response: unknown, rendered: string): Json | undefined {
  const note = `\n\n${rendered}`
  if (typeof response === "object" && response !== null && "stdout" in response && typeof response.stdout === "string") return { ...response, stdout: response.stdout + note }
  if (typeof response === "object" && response !== null && "content" in response && Array.isArray(response.content)) return { ...response, content: [...response.content, { type: "text", text: note }] }
  return undefined
}

async function markDelivered(file: string, seq: number, hash: string): Promise<void> {
  await updateState(file, (s) => ({ ...s, delivered: { seq, hash } }))
}

async function startThinker(sessionId: string): Promise<void> {
  const file = memPath(sessionId)
  let started = false
  await updateState(file, (s) => {
    if (s.thinker && Date.now() - s.thinker.startedAt < THINK_STALE_MS) return s
    if (s.focusSeq <= s.thoughtSeq) return s
    started = true
    return { ...s, thinker: { startedAt: Date.now() } }
  })
  if (!started) return
  Bun.spawn([process.execPath, import.meta.path, "think", sessionId], { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref()
}

// Background worker: one pass on the current focus, plus one more if the focus moved meanwhile. Clears the thinker marker when done.
async function think(sessionId: string): Promise<void> {
  const file = memPath(sessionId)
  const dir = (await readState(file)).projectDir
  if (!dir) return
  for (let pass = 0; ; pass++) {
    await thinkOnce(file, sessionId, dir, false)
    const next = await updateState(file, (s) => (pass === 0 && s.focusSeq > s.thoughtSeq ? s : { ...s, thinker: undefined }))
    if (!next.thinker) return
  }
}

// LFM3 writes notes; its content is embedded as the Zhao trail query. Its text never reaches Haiku.
async function thinkOnce(file: string, sessionId: string, dir: string, sync: boolean): Promise<void> {
  const before = await readState(file)
  const task = before.task ?? ""
  const failing = failingNames([task, ...before.calls.map((c) => c.result)])
  const focus = [task, ...before.calls.map((c) => `${c.name} ${c.input}`), ...failing].join("\n")
  const ids = extractIds(focus)
  const items = before.ready?.items ?? []
  const user = [
    `Focus:\n${task}`,
    `Recent tool calls:\n${before.calls.map((c) => `${c.name} ${c.input}\n${c.result}`).join("\n---\n") || "(none)"}`,
    `Failing tests:\n${failing.join("\n") || "(none)"}`,
    `My previous notes:\n${before.notes ?? "(none yet)"}`,
    `Code I already looked at:\n${items.map(itemLine).join("\n") || "(none yet)"}`,
  ].join("\n\n")
  const thinkStart = Date.now()
  const content = await chat([{ role: "system", content: THINK_SYSTEM }, { role: "user", content: user }], THINK_MAX_TOKENS, THINK_TIMEOUT_MS)
  const thinkMs = Date.now() - thinkStart
  const querySource = content ? "content" : "fallback"
  const query = content
    ? content.slice(0, QUERY_CHARS)
    : [cleanQuery(task), fallbackSeed([...ids.names, ...ids.files.map((f) => basename(f)), ...failing])].filter((part) => part.length > 0).join("\n").slice(0, QUERY_LIMIT)
  const existing = await existingFiles(dir, ids.files)
  const sid = await ensureSession(dir)
  const trailStart = Date.now()
  const trail = await call(sid, "trail", { task: query, budget: BUDGET, ...(existing.length ? { files: existing } : {}), ...(ids.names.length ? { names: ids.names } : {}) })
  const trailMs = Date.now() - trailStart
  const trailItems = (trail.items as TrailItem[] | undefined) ?? []
  const trailText = typeof trail.trail === "string" ? trail.trail : ""
  const bodies = splitTrail(trailText, trailItems)
  const retained = advance(items, trailItems.map((item, i) => ({ item, body: bodies[i] ?? "" })))
  await updateState(file, (s) => ({
    ...s,
    notes: content ? content.slice(0, NOTES_CHARS) : s.notes,
    thoughtSeq: before.focusSeq,
    ready: { seq: (s.ready?.seq ?? 0) + 1, items: retained, renderedAt: Date.now() },
  }))
  await log({ event: "think", session_id: sessionId, project: dir, sync, thinkMs, contentChars: content?.length ?? 0, trailMs, items: retained.length, keys: retained.map(keyOf), querySource, query: query.slice(0, 300) })
}

// PreCompact: stdout becomes the instructions for Claude Code's own compaction summary. Empty output on any failure.
async function precompact(input: HookInput): Promise<void> {
  const sessionId = input.session_id ?? "unknown"
  const state = await readState(memPath(sessionId))
  const items = state.ready?.items ?? []
  const user = [`Task:\n${state.task ?? ""}`, `My notes:\n${state.notes ?? "(none yet)"}`, `Code I have in view:\n${items.map(itemLine).join("\n") || "(none yet)"}`].join("\n\n")
  const start = Date.now()
  const text = ((await chat([{ role: "system", content: COMPACT_SYSTEM }, { role: "user", content: user }], COMPACT_MAX_TOKENS, THINK_TIMEOUT_MS)) ?? "").slice(0, COMPACT_LIMIT)
  await log({ event: "precompact", session_id: sessionId, ms: Date.now() - start, chars: text.length })
  if (text) process.stdout.write(text)
}

async function readState(file: string): Promise<MemState> {
  return (await readJson<MemState>(file)) ?? { calls: [], focusSeq: 0, thoughtSeq: 0 }
}

async function updateState(file: string, change: (s: MemState) => MemState): Promise<MemState> {
  return withLock(`${file}.lock`, async () => {
    const next = change(await readState(file))
    await Bun.write(file, JSON.stringify(next))
    return next
  })
}

function itemLine(m: MemItem): string {
  return `${m.file}:${m.start}-${m.end} ${m.name_path}`
}

function keysHash(items: MemItem[]): string {
  return sha1(items.map((m) => m.key).join("\n"))
}

function cleanQuery(text: string): string {
  let inFence = false
  const lines = text.split("\n").flatMap((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      return []
    }
    if (EXCERPT_LINE.some((pattern) => pattern.test(line))) return []
    if (inFence && !ASSERTION_LINE.test(line)) return []
    return line.trim() === "" ? [] : [line.trimEnd()]
  })
  const joined = lines.join("\n").trim()
  if (joined.length <= QUERY_LIMIT) return joined
  const over = lines.findIndex((_, index) => lines.slice(0, index + 1).join("\n").length > QUERY_LIMIT)
  return lines.slice(0, over).join("\n") || joined.slice(0, QUERY_LIMIT)
}

function advance(prior: MemItem[], picked: { item: TrailItem; body: string }[]): MemItem[] {
  const pickedKeys = new Set(picked.map((p) => keyOf(p.item)))
  const fresh = picked.map((p, i) => {
    const key = keyOf(p.item)
    const old = prior.find((m) => m.key === key)
    return { key, file: p.item.file, start: p.item.start, end: p.item.end, name_path: p.item.name_path, body: p.body, score: DECAY * (old?.score ?? 0) + 1 / Math.max(1, p.item.rank ?? i + 1) }
  })
  const decayed = prior
    .filter((m) => !pickedKeys.has(m.key))
    .map((m) => ({ ...m, score: m.score * DECAY }))
    .filter((m) => m.score >= 0.05)
  return [...fresh, ...decayed].sort((a, b) => b.score - a.score).slice(0, MEMORY_ITEMS)
}

function buildSeen(calls: Call[], results: string[], dir: string): Seen {
  return {
    reads: calls.flatMap((c) => {
      if (c.name !== "Read" && c.name !== "mcp__zhao__read") return []
      const start = Number(c.input.offset ?? 1)
      const limit = c.input.limit
      return [{ file: relativeTo(dir, String(c.input.file_path ?? c.input.path ?? "")), start, end: limit === undefined ? Infinity : start + Number(limit) - 1 }]
    }),
    inspected: calls
      .filter((c) => c.name === "mcp__zhao__inspect")
      .map((c) => ({ file: relativeTo(dir, String(c.input.path ?? "")), name: String(c.input.name_path ?? "") })),
    results: results.join("\n"),
  }
}

function isSeen(m: MemItem, seen: Seen): boolean {
  if (seen.reads.some((r) => r.file === m.file && r.start <= m.start && r.end >= m.end)) return true
  if (seen.inspected.some((i) => i.file === m.file && i.name === m.name_path)) return true
  const body = m.body.trim()
  return body.length > 0 && seen.results.includes(body)
}

function splitTrail(trail: string, items: TrailItem[]): string[] {
  const starts = items.reduce<number[]>((found, item) => [...found, trail.indexOf(headerOf(item), found.at(-1) ?? 0)], [])
  return items.map((item, i) => {
    const at = starts[i] ?? -1
    if (at < 0) return ""
    const from = at + headerOf(item).length
    const to = starts.find((s) => s > at) ?? trail.length
    return trail.slice(from, to).replace(/\n$/, "")
  })
}

function extractIds(text: string): { files: string[]; names: string[] } {
  const files = unique(text.match(FILE_RE) ?? [])
  const names = unique([
    ...(text.match(CAMEL_RE) ?? []),
    ...(text.match(SNAKE_RE) ?? []),
    ...(text.match(DOTTED_RE) ?? []).filter((d) => !FILE_EXT_RE.test(d)),
    ...(text.match(PATH_RE) ?? []),
  ])
  return { files, names: names.slice(0, 40) }
}

function failingNames(texts: string[]): string[] {
  return texts
    .flatMap((text) => text.split("\n"))
    .flatMap((line) => {
      const trimmed = line.trim()
      if (trimmed.startsWith("(fail)")) return [trimmed.slice("(fail)".length).trim()]
      const mark = trimmed.indexOf("✗")
      if (mark >= 0) return [trimmed.slice(mark + 1).trim()]
      return []
    })
    .filter((name) => name.length > 0)
}

async function readTranscript(path: string | undefined): Promise<{ calls: Call[]; results: string[] }> {
  const file = path ? Bun.file(path) : undefined
  if (!file || !(await file.exists())) return { calls: [], results: [] }
  const blocks = (await file.text()).split("\n").flatMap(blocksOf)
  return {
    calls: blocks.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name ?? "", input: b.input ?? {} })),
    results: blocks.filter((b) => b.type === "tool_result").map((b) => resultText(b.content)),
  }
}

function blocksOf(line: string): Block[] {
  const content = parseLine(line)?.message?.content
  return Array.isArray(content) ? content : []
}

function parseLine(line: string): { message?: { content?: unknown } } | undefined {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (content === undefined) return ""
  if (!Array.isArray(content)) return JSON.stringify(content)
  return content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n")
}

function fallbackSeed(terms: string[]): string {
  return unique(terms).slice(0, 60).join(" ")
}

async function existingFiles(dir: string, files: string[]): Promise<string[]> {
  const flags = await Promise.all(files.map((f) => Bun.file(join(dir, f)).exists()))
  return files.filter((_, i) => flags[i])
}

function chat(messages: { role: string; content: string }[], maxTokens: number, timeoutMs: number): Promise<string | undefined> {
  return fetch(`${LFM_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: LFM_MODEL, messages, max_tokens: maxTokens, ...SAMPLING, chat_template_kwargs: { enable_thinking: false } }),
    signal: AbortSignal.timeout(timeoutMs),
  })
    .then((res) => (res.ok ? (res.json() as Promise<ChatReply>) : undefined))
    .then((reply) => reply?.choices?.[0]?.message?.content?.trim() || undefined)
    .catch(() => undefined)
}

async function ensureSession(dir: string): Promise<string> {
  await mkdir(STATE_DIR, { recursive: true })
  const file = stateFile(dir)
  return withLock(`${file}.lock`, async () => {
    const saved = await readJson<{ sid: string }>(file)
    if (saved && (await alive(saved.sid))) return saved.sid
    const sid = await initialize()
    await call(sid, "activate_repo", { path: dir })
    await Bun.write(file, JSON.stringify({ sid, projectDir: dir }))
    return sid
  })
}

async function withLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  await acquire(dir)
  return work().finally(() => rm(dir, { recursive: true, force: true }))
}

async function acquire(dir: string): Promise<void> {
  const made = await mkdir(dir).then(() => true, () => false)
  if (made) return
  const age = await stat(dir).then((s) => Date.now() - s.mtimeMs, () => 0)
  if (age > LOCK_STALE_MS) return rm(dir, { recursive: true, force: true }).then(() => acquire(dir))
  await Bun.sleep(100)
  return acquire(dir)
}

async function initialize(): Promise<string> {
  const rpc = await post(undefined, { jsonrpc: "2.0", id: crypto.randomUUID(), method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zhao-warm", version: "0.1.0" } } })
  if (!rpc.sid) throw new Error(`initialize returned no mcp-session-id (HTTP ${rpc.status})`)
  await post(rpc.sid, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
  return rpc.sid
}

function alive(sid: string): Promise<boolean> {
  return post(sid, { jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name: "embedding_status", arguments: {} } }, 5000)
    .then((rpc) => rpc.status === 200)
    .catch(() => false)
}

async function call(sid: string, name: string, args: Json): Promise<Json> {
  const rpc = await post(sid, { jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name, arguments: args } })
  if (rpc.status === 404) throw new Error(`session gone (HTTP 404) calling ${name}`)
  const text = rpc.message?.result?.content?.[0]?.text
  if (text === undefined) throw new Error(`${name}: no result: ${JSON.stringify(rpc.message?.error ?? rpc.status)}`)
  const out: Json = JSON.parse(text)
  if ("error" in out) throw new Error(`${name}: ${JSON.stringify(out.error)}`)
  return out
}

async function post(sid: string | undefined, body: Json, timeoutMs = 120_000): Promise<Rpc> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }
  if (sid) headers["mcp-session-id"] = sid
  const res = await fetch(ZHAO_URL, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  // Streamable HTTP may answer with several SSE events; keep them all so the bridge can pick the reply by id.
  const frames = text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim())
  const messages: Json[] = (frames.length > 0 ? frames : [text.trim()]).filter((payload) => payload.length > 0).map((payload) => JSON.parse(payload))
  return { status: res.status, sid: res.headers.get("mcp-session-id") ?? sid, messages, message: messages.at(-1) as Rpc["message"] }
}

function stateFile(dir: string): string {
  return join(STATE_DIR, `${sha1(dir).slice(0, 16)}.json`)
}

function memPath(sessionId: string): string {
  return join(STATE_DIR, `mem-${sessionId}.json`)
}

async function readJson<T>(path: string): Promise<T | undefined> {
  const file = Bun.file(path)
  if (!(await file.exists())) return undefined
  return file.json()
}

async function readHookInput(): Promise<HookInput> {
  const raw = await Bun.stdin.text()
  return raw.trim() ? JSON.parse(raw) : {}
}

async function log(entry: Json): Promise<void> {
  await appendFile(LOG_PATH, `${JSON.stringify({ ts: new Date().toISOString(), delivery: DELIVERY, ...entry })}\n`)
}

const unique = (values: string[]) => [...new Set(values)]
const sha1 = (text: string) => new Bun.CryptoHasher("sha1").update(text).digest("hex")
const headerOf = (item: TrailItem) => `${item.file}:${item.start}-${item.end}\n`
const keyOf = (item: { file: string; name_path: string }) => `${item.file}#${item.name_path}`
const indent = (text: string) => text.split("\n").map((line) => `  ${line}`).join("\n")
const relativeTo = (dir: string, path: string) => (path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : path)
