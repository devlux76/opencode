import { mkdir, rm } from "node:fs/promises"
import { resolve } from "node:path"

// Usage: bun local-ai/abc.ts <scratchDir> [runsPerCell=1]

type Rule = { action: string; resource: string; effect: string }
type Config = { permissions: Rule[]; mcp: { servers: Record<string, unknown> } } & Record<string, unknown>
type Part = {
  type?: string
  tool?: string
  state?: { input?: { code?: string }; output?: unknown }
  tokens?: { input?: number; cache?: { read?: number } }
}
type Event = { type?: string; part?: Part }
type Row = {
  arm: string
  task: string
  run: number
  pass: boolean
  steps: number
  seconds: number
  maxContext: number
  classes: Record<string, number>
  errors: string[]
  calls: { tool: string; code?: string }[]
}

if (!Bun.argv[2]) throw new Error("usage: bun local-ai/abc.ts <scratchDir> [runsPerCell=1]")
const scratch = resolve(Bun.argv[2])
const runsPerCell = Number(Bun.argv[3] ?? 1)
const root = resolve(import.meta.dir, "..")
const repo = `${scratch}/abc-repo`
const model = "omlx/Qwen3.5-9B-MLX-4bit"

const base = (await Bun.file(new URL("./config/opencode.json", import.meta.url)).json()) as Config
const subagentOnly: Rule[] = [{ action: "subagent", resource: "*", effect: "deny" }]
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
await Bun.write(`${Bun.env.HOME}/.config/opencode-local/zhao.md`, Bun.file(new URL("./config/zhao.md", import.meta.url)))
for (const [name, config] of Object.entries(arms)) {
  await mkdir(`${scratch}/abc-config/${name}`, { recursive: true })
  await Bun.write(`${scratch}/abc-config/${name}/opencode.json`, JSON.stringify(config, null, 2))
}

const fixture = "export function add(a: number, b: number) {\n  return a + b\n}\n\nexport function double(x: number) {\n  return add(x, x)\n}\n"
const tasks = [
  {
    id: "param",
    prompt: "In math.ts, give add() an optional third parameter c: number = 0 and include it in the sum. Then reply with one sentence.",
    pass: (src: string) => src.includes("c: number = 0") && src.includes("a + b + c"),
  },
  {
    id: "newfn",
    prompt: "In math.ts, add an exported function triple(x: number) that returns add(add(x, x), x). Then reply with one sentence.",
    pass: (src: string) => /export function triple\(x: number\)/.test(src) && src.includes("add(add(x, x), x)"),
  },
]
type Task = (typeof tasks)[number]

async function resetRepo() {
  await rm(repo, { recursive: true, force: true })
  await mkdir(repo, { recursive: true })
  await Bun.write(`${repo}/math.ts`, fixture)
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
  await resetRepo()
  const started = performance.now()
  const proc = Bun.spawn(
    // --standalone: a private server per run, so each arm's OPENCODE_CONFIG_DIR is really used (a shared service keeps the first run's config).
    ["bun", "run", "--cwd", resolve(root, "packages/cli"), "src/index.ts", "run", "--standalone", "--format", "json", "-m", model, task.prompt],
    {
      env: { ...process.env, OPENCODE_CONFIG_DIR: `${scratch}/abc-config/${arm}`, OPENCODE_RUN_DIR: repo },
      stdout: "pipe",
      stderr: "ignore",
    },
  )
  // Drain stdout concurrently so a full pipe cannot block the child before the deadline.
  const stdout = new Response(proc.stdout).text()
  const deadline = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => deadline.resolve(true), 600_000)
  const timedOut = await Promise.race([proc.exited.then(() => false), deadline.promise])
  clearTimeout(timer)
  if (timedOut) proc.kill()
  const seconds = (performance.now() - started) / 1000

  const events = (await stdout).split("\n").map(parseLine).filter((e): e is Event => e !== undefined)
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
  const maxContext = Math.max(
    0,
    ...steps.map((e) => (e.part?.tokens?.input ?? 0) + (e.part?.tokens?.cache?.read ?? 0)),
  )
  const pass = task.pass(await Bun.file(`${repo}/math.ts`).text())
  const calls = parts.map((p) => ({
    tool: p.tool ?? "?",
    code: p.tool === "execute" ? String(p.state?.input?.code ?? "").slice(0, 160) : undefined,
  }))
  return { arm, task: task.id, run, pass, steps: steps.length, seconds, maxContext, classes, errors, calls }
}

const rows: Row[] = []
for (const arm of Object.keys(arms)) {
  for (const task of tasks) {
    for (let run = 1; run <= runsPerCell; run++) {
      console.log(`\n== ${arm} | ${task.id} | run ${run}`)
      rows.push(await runCell(arm, task, run))
    }
  }
}

await Bun.write(resolve(root, "local-ai/abc-results.json"), JSON.stringify(rows, null, 2))

const cols = ["zhao", "zhao_text_edit", "edit_write", "shell", "read", "other"]
const table = rows.map(
  (r) =>
    `| ${r.arm} | ${r.task} | ${r.pass ? "PASS" : "FAIL"} | ${r.steps} | ${r.seconds.toFixed(0)} | ${r.maxContext} | ${cols.map((c) => r.classes[c] ?? 0).join(" | ")} | ${r.errors.length} |`,
)
console.log(
  [
    "| arm | task | pass | steps | s | max ctx | zhao | zhao_text_edit | edit_write | shell | read | other | errors |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...table,
  ].join("\n"),
)
