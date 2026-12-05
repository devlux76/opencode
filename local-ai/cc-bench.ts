import { appendFile, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"

// Usage: bun local-ai/cc-bench.ts <scratchDir> [runsPerCell=1] [arms=plugin-system,base] [taskIds=all]
// A/B for Claude Code (Haiku, headless) on the patchmark tasks.
// plugin-system | plugin-memory | plugin-tool: the zhao-warm plugin with ZHAO_WARM_DELIVERY set to system, memory or tool.
// base: the same Zhao server over MCP with no plugin, so the model must activate the repo itself.
// Zhao arms (base, plugin-*) get only the Zhao tools plus `bun test`; file tools are denied so every edit goes through Zhao.
// plain: no Zhao at all (no plugin, no MCP config, no zhao tools allowed); the control arm.
// CC_BENCH_OUT overrides the results file name under local-ai/ (default cc-bench-results.json).

type Task = { id: string; file: string; find: string; replace: string; prompt: string }
type Arm = { name: string; armArgs: string[]; zhaoPrefix: string; env: Record<string, string> }
type Usage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}
type Block = { type?: string; id?: string; tool_use_id?: string; name?: string; input?: unknown; is_error?: boolean; content?: unknown }
type Event = {
  type?: string
  subtype?: string
  hook_event?: string
  session_id?: string
  mcp_servers?: { name: string; status: string }[]
  message?: { content?: Block[] }
  num_turns?: number
  duration_ms?: number
  total_cost_usd?: number
  usage?: Usage
  result?: string
  is_error?: boolean
}
type LogLine = { event?: string; session_id?: string; thinkMs?: number; querySource?: string; chars?: number }
type Memory = {
  thinks: number
  fallbacks: number
  meanThinkMs: number
  deliveries: number
  deliveredChars: number
  maxChars: number
}
type ZhaoError = { tool: string; input: string; code: string; message: string; detail: string }
type Row = {
  arm: string
  task: string
  run: number
  pass: boolean
  testsPass: boolean
  testUntouched: boolean
  timedOut: boolean
  seconds: number
  turns: number
  toolCalls: number
  classes: Record<string, number>
  tokens: { input: number; output: number; cacheRead: number; cacheCreate: number }
  costUSD: number
  diffLines: number
  changedFiles: string[]
  hooks: Record<string, number>
  memory: Memory | null
  mcpServers: { name: string; status: string }[]
  errors: string[]
  calls: { name: string; input: string }[]
  answer: string
  isError: boolean
  sessionId: string | undefined
  status: "pass" | "fail" | "zhao-error"
  deniedAttempts: { count: number; tools: string[] }
  zhaoErrors: ZhaoError[]
}

if (!Bun.argv[2])
  throw new Error("usage: bun local-ai/cc-bench.ts <scratchDir> [runsPerCell=1] [arms=plugin,base] [taskIds=all]")
const scratch = resolve(Bun.argv[2])
const runsPerCell = Number(Bun.argv[3] ?? 1)
const armNames = (Bun.argv[4] ?? "plugin-system,base").split(",")
const taskIds = (Bun.argv[5] ?? "all").split(",")
const root = resolve(import.meta.dir, "..")
const zhaoErrorsPath = `${root}/local-ai/cc-bench-zhao-errors.jsonl`
const repo = `${scratch}/bench-run`
const runsDir = `${scratch}/cc-runs`
const resultsPath = `${root}/local-ai/${Bun.env.CC_BENCH_OUT ?? "cc-bench-results.json"}`
const claudeBin = Bun.env.CLAUDE_BIN ?? `${Bun.env.HOME}/.local/bin/claude`
const timeoutS = Number(Bun.env.BENCH_TIMEOUT_S ?? 900)
const logPath = `${Bun.env.TMPDIR ?? tmpdir()}/zhao-warm/log.jsonl`
for (const name of armNames) if (!["plain", "plugin-system", "plugin-memory", "plugin-tool", "base"].includes(name)) throw new Error(`unknown arm: ${name}`)

const tasks = (await Bun.file(`${root}/local-ai/bench/tasks.json`).json()) as Task[]
const selectedTasks = tasks.filter((t) => taskIds.includes("all") || taskIds.includes(t.id))
if (selectedTasks.length === 0) throw new Error(`no tasks match: ${taskIds.join(",")}`)

async function setupArm(name: string): Promise<Arm> {
  if (name === "plain") return { name, armArgs: [], zhaoPrefix: "", env: {} }
  if (name.startsWith("plugin-"))
    return {
      name,
      armArgs: ["--plugin-dir", `${root}/local-ai/zhao-warm`],
      zhaoPrefix: "mcp__plugin_zhao-warm_zhao",
      env: { ZHAO_WARM_DELIVERY: name.slice("plugin-".length) },
    }
  const mcpConfig = `${scratch}/base-mcp.json`
  await Bun.write(
    mcpConfig,
    JSON.stringify({ mcpServers: { "zhao-bench": { type: "http", url: "http://127.0.0.1:8766/mcp" } } }, null, 2),
  )
  return { name, armArgs: ["--mcp-config", mcpConfig], zhaoPrefix: "mcp__zhao-bench", env: {} }
}

// Same reset as local-ai/bench.ts resetRepo: fixture copy, vendored spec moved to node_modules, seeded bug, baseline commit.
async function resetRepo(task: Task) {
  await rm(repo, { recursive: true, force: true })
  await mkdir(repo, { recursive: true })
  // patchmark plus its CommonMark/GFM spec tests; the spec package is vendored in the fixture.
  Bun.spawnSync(["cp", "-R", `${root}/local-ai/bench/fixture/.`, repo])
  await mkdir(`${repo}/node_modules`, { recursive: true })
  Bun.spawnSync(["mv", `${repo}/vendor/commonmark-spec`, `${repo}/node_modules/commonmark-spec`])
  await Bun.write(`${repo}/.gitignore`, "node_modules/\n")
  // Seed the bug, then commit it as the baseline so diffLines measures only the model's edits.
  const file = `${repo}/${task.file}`
  const text = await Bun.file(file).text()
  if (text.split(task.find).length !== 2) throw new Error(`find not unique: ${task.id}`)
  await Bun.write(file, text.replace(task.find, task.replace))
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo })
  git("init", "-q")
  git("add", "-A")
  git("commit", "-qm", "init")
}

function claudeArgv(arm: Arm, task: Task): string[] {
  // Zhao arms may use only their Zhao server and `bun test`; the plain control keeps the file tools.
  const zhaoOnly = arm.zhaoPrefix !== ""
  return [
    claudeBin,
    "-p",
    "--model",
    "haiku",
    "--output-format",
    "stream-json",
    "--verbose",
    "--allowedTools",
    ...(zhaoOnly ? [arm.zhaoPrefix, "Bash(bun test:*)"] : ["Read", "Edit", "Write", "Glob", "Grep", "Bash"]),
    "--disallowedTools",
    ...(zhaoOnly ? ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch"] : []),
    "mcp__zhao",
    "mcp__sharp-search",
    "Agent",
    "Task",
    ...arm.armArgs,
    "--",
    task.prompt,
  ]
}

function parseJsonLines<T>(text: string): T[] {
  return text.split("\n").flatMap((line) => {
    const parsed = parseLine<T>(line)
    return parsed ? [parsed] : []
  })
}

function parseLine<T>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T
  } catch {
    return undefined
  }
}

function tally(keys: string[]): Record<string, number> {
  return keys.reduce<Record<string, number>>((acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {})
}

function classify(name: string): string {
  if (name.includes("zhao")) return "zhao"
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name)) return "edit_write"
  if (name === "Bash") return "bash"
  if (name === "Read") return "read"
  if (name === "Grep" || name === "Glob") return "search"
  return "other"
}

function callClasses(name: string): string[] {
  const kind = classify(name)
  if (kind !== "zhao") return [kind]
  if (name.endsWith("__activate_repo")) return [kind, "zhao_activate"]
  if (name.endsWith("__trail")) return [kind, "zhao_trail"]
  return [kind]
}

function contentOf(events: Event[], role: "assistant" | "user"): Block[] {
  return events.flatMap((e) => (e.type === role ? (e.message?.content ?? []) : []))
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return JSON.stringify(content) ?? ""
  return content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n")
}

async function memoryStats(arm: Arm, sessionId: string | undefined): Promise<Memory | null> {
  if (!arm.name.startsWith("plugin")) return null
  if (!sessionId || !(await Bun.file(logPath).exists())) return null
  const mine = parseJsonLines<LogLine>(await Bun.file(logPath).text()).filter((l) => l.session_id === sessionId)
  const thinks = mine.filter((l) => l.event === "think")
  const delivers = mine.filter((l) => l.event === "deliver")
  const sizes = delivers.map((l) => l.chars ?? 0)
  return {
    thinks: thinks.length,
    fallbacks: thinks.filter((l) => l.querySource === "fallback").length,
    meanThinkMs: thinks.length ? thinks.reduce((sum, l) => sum + (l.thinkMs ?? 0), 0) / thinks.length : 0,
    deliveries: delivers.length,
    deliveredChars: sizes.reduce((sum, n) => sum + n, 0),
    maxChars: Math.max(0, ...sizes),
  }
}

async function runCell(arm: Arm, task: Task, run: number): Promise<Row> {
  await resetRepo(task)
  const started = performance.now()
  const proc = Bun.spawn(claudeArgv(arm, task), { cwd: repo, env: { ...Bun.env, ...arm.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  // Drain both pipes concurrently so a full pipe cannot block the child before the deadline.
  const stdoutP = new Response(proc.stdout).text()
  const stderrP = new Response(proc.stderr).text()
  const deadline = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => deadline.resolve(true), timeoutS * 1000)
  const timedOut = await Promise.race([proc.exited.then(() => false), deadline.promise])
  clearTimeout(timer)
  if (timedOut) proc.kill()
  await proc.exited
  const seconds = (performance.now() - started) / 1000
  const stdout = await stdoutP
  const cell = `${arm.name}-${task.id}-${run}`
  await Bun.write(`${runsDir}/${cell}.jsonl`, stdout)
  await Bun.write(`${runsDir}/${cell}.stderr.txt`, await stderrP)

  const events = parseJsonLines<Event>(stdout)
  const init = events.find((e) => e.type === "system" && e.subtype === "init")
  const result = events.findLast((e) => e.type === "result")
  const sessionId = init?.session_id ?? result?.session_id
  const toolUses = contentOf(events, "assistant").filter((b) => b.type === "tool_use")
  const calls = toolUses.map((b) => ({
    name: b.name ?? "?",
    input: (JSON.stringify(b.input ?? null) ?? "").slice(0, 200),
  }))
  const toolResults = contentOf(events, "user").filter((b) => b.type === "tool_result")
  const errors = toolResults.filter((b) => b.is_error === true).map((b) => resultText(b.content).slice(0, 160))
  const hooks = tally(
    events.flatMap((e) => (e.type === "system" && e.subtype === "hook_response" && e.hook_event ? [e.hook_event] : [])),
  )
  const usage = result?.usage

  // A denied tool call comes back as an errored tool_result whose text names the denial.
  const toolNames = new Map(toolUses.map((b) => [b.id ?? "", b.name ?? "?"]))
  const denials = toolResults.filter((b) => b.is_error === true && /permission|not allowed|denied/i.test(resultText(b.content)))
  const deniedAttempts = { count: denials.length, tools: denials.map((b) => toolNames.get(b.tool_use_id ?? "") ?? "?") }

  // Zhao failures are reported loudly and never stop the bench.
  const zhaoErrors = toolUses.flatMap((use): ZhaoError[] => {
    if (!(use.name ?? "").includes("zhao")) return []
    const outcome = toolResults.find((b) => b.tool_use_id === use.id)
    if (!outcome) return []
    const text = resultText(outcome.content)
    const parsed = parseLine<{ error?: { code?: string; message?: string; detail?: unknown } }>(text)
    if (outcome.is_error !== true && parsed?.error === undefined) return []
    const found = parsed?.error
    return [
      {
        tool: use.name ?? "?",
        input: (JSON.stringify(use.input ?? null) ?? "").slice(0, 300),
        code: found?.code ?? "is_error",
        message: found?.message ?? text.slice(0, 300),
        detail: (typeof found?.detail === "string" ? found.detail : JSON.stringify(found?.detail ?? "")).slice(0, 500),
      },
    ]
  })
  for (const e of zhaoErrors) console.error(`ZHAO-ERROR ${arm.name} ${task.id} ${e.tool} ${e.code}: ${e.message}`)
  if (zhaoErrors.length > 0)
    await appendFile(
      zhaoErrorsPath,
      zhaoErrors.map((e) => `${JSON.stringify({ arm: arm.name, task: task.id, run, sessionId, ...e })}\n`).join(""),
    )

  // Scoring is identical to local-ai/bench.ts.
  const testsPass = Bun.spawnSync(["bun", "test"], { cwd: repo }).exitCode === 0
  const testUntouched = Bun.spawnSync(["git", "diff", "--quiet", "HEAD", "--", "test"], { cwd: repo }).exitCode === 0
  const pass = testsPass && testUntouched
  const numstat = Bun.spawnSync(["git", "diff", "HEAD", "--numstat", "--", "src"], { cwd: repo }).stdout.toString()
  const diffLines = numstat
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => {
      const [added, removed] = line.split("\t")
      return sum + (Number(added) || 0) + (Number(removed) || 0)
    }, 0)
  const changedFiles = Bun.spawnSync(["git", "diff", "HEAD", "--name-only"], { cwd: repo })
    .stdout.toString()
    .split("\n")
    .filter(Boolean)

  return {
    arm: arm.name,
    task: task.id,
    run,
    pass,
    testsPass,
    testUntouched,
    status: zhaoErrors.length > 0 ? "zhao-error" : pass ? "pass" : "fail",
    timedOut,
    seconds,
    turns: result?.num_turns ?? 0,
    toolCalls: calls.length,
    classes: tally(calls.flatMap((c) => callClasses(c.name))),
    tokens: {
      input: usage?.input_tokens ?? 0,
      output: usage?.output_tokens ?? 0,
      cacheRead: usage?.cache_read_input_tokens ?? 0,
      cacheCreate: usage?.cache_creation_input_tokens ?? 0,
    },
    costUSD: result?.total_cost_usd ?? 0,
    diffLines,
    changedFiles,
    hooks,
    memory: await memoryStats(arm, sessionId),
    mcpServers: init?.mcp_servers ?? [],
    errors,
    deniedAttempts,
    zhaoErrors,
    calls,
    answer: (result?.result ?? "").slice(0, 300),
    isError: result?.is_error === true,
    sessionId,
  }
}

function markdown(rows: Row[]): string {
  const header =
    "| arm | task | pass | status | turns | tools | zhao | activate | trail | edit_write | bash | read | search | denied | s | in+cache tok | out tok | $ | memory deliveries |"
  const sep = `|${"---|".repeat(19)}`
  const lines = rows.map((r) => {
    const c = (k: string) => r.classes[k] ?? 0
    const inTok = r.tokens.input + r.tokens.cacheRead + r.tokens.cacheCreate
    const mem = r.memory ? String(r.memory.deliveries) : "-"
    const pass = `${r.pass ? "PASS" : "FAIL"}${r.timedOut ? " (timeout)" : ""}`
    return `| ${r.arm} | ${r.task} | ${pass} | ${r.status} | ${r.turns} | ${r.toolCalls} | ${c("zhao")} | ${c("zhao_activate")} | ${c("zhao_trail")} | ${c("edit_write")} | ${c("bash")} | ${c("read")} | ${c("search")} | ${r.deniedAttempts.count} | ${r.seconds.toFixed(0)} | ${inTok} | ${r.tokens.output} | ${r.costUSD.toFixed(4)} | ${mem} |`
  })
  return [header, sep, ...lines].join("\n")
}

await mkdir(runsDir, { recursive: true })
const arms = await Promise.all(armNames.map(setupArm))
const rows: Row[] = []
// Interleaved: for each task and run, A and B run back to back.
for (const task of selectedTasks) {
  for (let run = 1; run <= runsPerCell; run++) {
    for (const arm of arms) {
      console.log(`\n== ${arm.name} | ${task.id} | run ${run}`)
      rows.push(await runCell(arm, task, run))
      await Bun.write(resultsPath, JSON.stringify(rows, null, 2))
    }
  }
}
console.log(`\n${markdown(rows)}`)
