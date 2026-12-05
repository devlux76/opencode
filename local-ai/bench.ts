import { mkdir, rm } from "node:fs/promises"
import { resolve } from "node:path"

// Usage: bun local-ai/bench.ts <scratchDir> [runsPerCell=1] [arms=A,B,C] [taskIds=all] [profile=default|coding]

type Rule = { action: string; resource: string; effect: string }
type Config = { permissions: Rule[]; mcp: { servers: Record<string, unknown> } } & Record<string, unknown>
type Part = {
  type?: string
  tool?: string
  state?: { input?: { code?: string }; output?: unknown }
  tokens?: { input?: number; cache?: { read?: number } }
}
type Event = { type?: string; part?: Part }
type Task = { id: string; file: string; find: string; replace: string; prompt: string }
type Row = {
  arm: string
  task: string
  run: number
  pass: boolean
  testsPass: boolean
  testUntouched: boolean
  steps: number
  seconds: number
  maxContext: number
  diffLines: number
  classes: Record<string, number>
  errors: string[]
  calls: { tool: string; code?: string }[]
}

if (!Bun.argv[2])
  throw new Error("usage: bun local-ai/bench.ts <scratchDir> [runsPerCell=1] [arms=A,B,C] [taskIds=all]")
const scratch = resolve(Bun.argv[2])
const runsPerCell = Number(Bun.argv[3] ?? 1)
const armPrefixes = (Bun.argv[4] ?? "A,B,C").split(",")
const taskIds = (Bun.argv[5] ?? "all").split(",")
const profile = Bun.argv[6] ?? "default"
// Qwen's recommended sampling for precise coding (model card: "Thinking mode for precise coding tasks").
// Sent in the request body; "default" sends no sampling and leaves it to oMLX's settings.
const sampling: Record<string, Record<string, number>> = {
  default: {},
  coding: { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repetition_penalty: 1 },
}
if (!sampling[profile]) throw new Error(`unknown profile: ${profile}`)
const defaultModel = "omlx/Qwen3.5-9B-MLX-4bit"
// BENCH_MODEL benches another oMLX model from config/opencode.json; its results get their own files.
const model = Bun.env.BENCH_MODEL ?? defaultModel
const suffix = [
  model === defaultModel ? "" : `-${model.slice(model.indexOf("/") + 1)}`,
  profile === "default" ? "" : `-${profile}`,
].join("")
const root = resolve(import.meta.dir, "..")
const repo = `${scratch}/bench-run`

const base = (await Bun.file(new URL("./config/opencode.json", import.meta.url)).json()) as Config
// ZHAO_MCP_URL points the Zhao arms at another server (e.g. a v2 build) without touching the shared one.
if (Bun.env.ZHAO_MCP_URL) {
  const zhao = base.mcp.servers.zhao as { url: string; pinned: string[]; protocol: string }
  zhao.url = Bun.env.ZHAO_MCP_URL
  // Zhao keeps the active repo per MCP session; the stateless 2026-07-28 revision has none, so it forgets activation.
  zhao.protocol = "legacy"
  // v2 servers offer trail; pin it so the model can ask for another reading list.
  zhao.pinned = [...zhao.pinned, "trail"]
}
const subagentOnly: Rule[] = [{ action: "subagent", resource: "*", effect: "deny" }]
const modelEntry = (base.providers as { omlx: { models: Record<string, { body: Record<string, unknown> }> } }).omlx
  .models[model.slice(model.indexOf("/") + 1)]
modelEntry.body = { ...modelEntry.body, ...sampling[profile] }
const derive = (edit: (c: Config) => void) => {
  const c = structuredClone(base)
  edit(c)
  return c
}
const arms: Record<string, Config> = {
  "A-zhao-only": structuredClone(base),
  "B-no-zhao": derive((c) => {
    delete c.mcp.servers.zhao
    delete c.instructions
    c.permissions = subagentOnly
  }),
  "C-everything": derive((c) => {
    c.permissions = subagentOnly
  }),
}
// See run.sh: the Zhao instructions are served from a neutral path.
await mkdir(`${Bun.env.HOME}/.config/opencode-local`, { recursive: true })
await Bun.write(
  `${Bun.env.HOME}/.config/opencode-local/zhao.md`,
  Bun.file(new URL("./config/zhao.md", import.meta.url)),
)
for (const [name, config] of Object.entries(arms)) {
  await mkdir(`${scratch}/bench-config/${name}`, { recursive: true })
  await Bun.write(`${scratch}/bench-config/${name}/opencode.json`, JSON.stringify(config, null, 2))
}

const tasks = (await Bun.file(new URL("./bench/tasks.json", import.meta.url)).json()) as Task[]
const selectedTasks = tasks.filter((t) => taskIds.includes("all") || taskIds.includes(t.id))
const selectedArms = Object.keys(arms).filter((name) => armPrefixes.some((p) => name.startsWith(p)))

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

function parseLine(line: string): Event | undefined {
  try {
    return JSON.parse(line) as Event
  } catch {
    return undefined
  }
}

function classify(code: string): string {
  if (/tools\.zhao\.text_edit/.test(code)) return "zhao_text_edit"
  if (/tools\.zhao\./.test(code)) return "zhao"
  if (/tools\.shell/.test(code)) return "shell"
  if (/tools\.read/.test(code)) return "read"
  if (/tools\.(edit|write)/.test(code)) return "edit_write"
  return "other"
}

async function runCell(arm: string, task: Task, run: number): Promise<Row> {
  await resetRepo(task)
  const started = performance.now()
  const proc = Bun.spawn(
    // --standalone: a private server per run, so each arm's OPENCODE_CONFIG_DIR is really used (a shared service keeps the first run's config).
    [
      "bun",
      "run",
      "--cwd",
      resolve(root, "packages/cli"),
      "src/index.ts",
      "run",
      "--standalone",
      "--format",
      "json",
      "-m",
      model,
      task.prompt,
    ],
    {
      env: { ...process.env, OPENCODE_CONFIG_DIR: `${scratch}/bench-config/${arm}`, OPENCODE_RUN_DIR: repo },
      stdout: "pipe",
      stderr: "ignore",
    },
  )
  // Drain stdout concurrently so a full pipe cannot block the child before the deadline.
  const stdout = new Response(proc.stdout).text()
  const deadline = Promise.withResolvers<boolean>()
  // BENCH_TIMEOUT_S widens the per-cell limit when oMLX is shared with other work.
  const timer = setTimeout(() => deadline.resolve(true), Number(Bun.env.BENCH_TIMEOUT_S ?? 900) * 1000)
  const timedOut = await Promise.race([proc.exited.then(() => false), deadline.promise])
  clearTimeout(timer)
  if (timedOut) proc.kill()
  const seconds = (performance.now() - started) / 1000

  const events = (await stdout)
    .split("\n")
    .map(parseLine)
    .filter((e): e is Event => e !== undefined)
  const steps = events.filter((e) => e.type === "step_finish")
  const parts = events.flatMap((e) => (e.part?.type === "tool" ? [e.part] : []))
  const codes = parts.filter((p) => p.tool === "execute").map((p) => String(p.state?.input?.code ?? ""))
  const classes = codes.reduce<Record<string, number>>((acc, code) => {
    const k = classify(code)
    return { ...acc, [k]: (acc[k] ?? 0) + 1 }
  }, {})
  const errors = parts
    .map((p) => String(p.state?.output ?? ""))
    .filter((o) => o.startsWith("Error"))
    .map((o) => o.slice(0, 160))
  const maxContext = Math.max(0, ...steps.map((e) => (e.part?.tokens?.input ?? 0) + (e.part?.tokens?.cache?.read ?? 0)))
  const calls = parts.map((p) => ({
    tool: p.tool ?? "?",
    code: p.tool === "execute" ? String(p.state?.input?.code ?? "").slice(0, 160) : undefined,
  }))

  const testsPass = Bun.spawnSync(["bun", "test"], { cwd: repo }).exitCode === 0
  const testUntouched = Bun.spawnSync(["git", "diff", "--quiet", "HEAD", "--", "test"], { cwd: repo }).exitCode === 0
  const numstat = Bun.spawnSync(["git", "diff", "HEAD", "--numstat", "--", "src"], { cwd: repo }).stdout.toString()
  const diffLines = numstat
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => {
      const [added, removed] = line.split("\t")
      return sum + (Number(added) || 0) + (Number(removed) || 0)
    }, 0)
  const pass = testsPass && testUntouched
  return {
    arm,
    task: task.id,
    run,
    pass,
    testsPass,
    testUntouched,
    steps: steps.length,
    seconds,
    maxContext,
    diffLines,
    classes,
    errors,
    calls,
  }
}

// Record the exact sampling/serving settings next to the results: oMLX's per-model settings override its
// global sampling defaults, and opencode sends no sampling parameters of its own for oMLX models.
// Real oMLX even in capture mode: the capture stub does not serve the admin API.
const omlx = Bun.env.OMLX_ORIGIN ?? "http://127.0.0.1:8000"
const modelID = model.slice(model.indexOf("/") + 1)
const adminModels = (await fetch(`${omlx}/admin/api/models`).then((r) => r.json())) as {
  models: { id: string }[]
}
await Bun.write(
  resolve(root, `local-ai/bench-settings${suffix}.json`),
  JSON.stringify(
    {
      capturedAt: new Date().toISOString(),
      opencodeCommit: Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim(),
      model,
      profile,
      armConfigs: arms,
      omlxModel: adminModels.models.find((m) => m.id === modelID),
      // Only the sampling section: the rest of global-settings includes auth and network config.
      omlxGlobalSampling: (
        (await fetch(`${omlx}/admin/api/global-settings`).then((r) => r.json())) as { sampling: unknown }
      ).sampling,
    },
    null,
    2,
  ),
)

const rows: Row[] = []
for (const arm of selectedArms) {
  for (const task of selectedTasks) {
    for (let run = 1; run <= runsPerCell; run++) {
      console.log(`\n== ${arm} | ${task.id} | run ${run}`)
      rows.push(await runCell(arm, task, run))
      await Bun.write(resolve(root, `local-ai/bench-results${suffix}.json`), JSON.stringify(rows, null, 2))
    }
  }
}

const cols = ["zhao", "zhao_text_edit", "edit_write", "shell", "read", "other"]
const table = rows.map(
  (r) =>
    `| ${r.arm} | ${r.task} | ${r.pass ? "PASS" : "FAIL"} | ${r.steps} | ${r.seconds.toFixed(0)} | ${r.maxContext} | ${r.diffLines} | ${cols.map((c) => r.classes[c] ?? 0).join(" | ")} | ${r.errors.length} |`,
)
console.log(
  [
    "| arm | task | pass | steps | s | max ctx | diff | zhao | zhao_text_edit | edit_write | shell | read | other | errors |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...table,
  ].join("\n"),
)
