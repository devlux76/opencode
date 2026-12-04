import { mkdir } from "node:fs/promises"
import { basename, join } from "node:path"

type Part = { type?: string; text?: string }
type Message = { role: string; content?: string | Part[] | null }
type Tool = { function?: { name?: string } }
type Body = {
  model: string
  messages: Message[]
  tools?: Tool[]
  max_tokens?: number
  max_completion_tokens?: number
  temperature?: number
  enable_thinking?: boolean
  chat_template_kwargs?: unknown
  reasoning_effort?: unknown
  thinking?: unknown
}
type Item = { label: string; text: string }
type Piece = { label: string; chars: number; tokens: number }

const REQUEST_KEYS = [
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "enable_thinking",
  "chat_template_kwargs",
  "reasoning_effort",
  "thinking",
] as const

const file = process.argv[2]
if (!file) {
  console.error("usage: bun local-ai/measure.ts <capture.json> [label]")
  process.exit(2)
}
if (!(await Bun.file(file).exists())) {
  console.error(`capture not found: ${file}`)
  process.exit(2)
}

const origin = process.env.OMLX_ORIGIN ?? "http://127.0.0.1:8000"
const body: Body = await Bun.file(file).json()
const model = process.env.MEASURE_MODEL ?? body.model
const label = process.argv[3] ?? basename(file, ".json")

async function tokenize(payload: Record<string, unknown>): Promise<number> {
  const res = await fetch(`${origin}/v1/tokenize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, ...payload }),
  })
  if (!res.ok) throw new Error(`tokenize failed (${res.status}) at ${origin}: ${await res.text()}`)
  const result: { count: number } = await res.json()
  return result.count
}

function chatCount(tools: Tool[] | undefined): Promise<number> {
  return tokenize({
    messages: body.messages,
    tools,
    add_generation_prompt: true,
    chat_template_kwargs: { enable_thinking: false },
  })
}

async function measure(items: Item[]): Promise<Piece[]> {
  const out: Piece[] = []
  for (const item of items) {
    out.push({ label: item.label, chars: item.text.length, tokens: await tokenize({ prompt: item.text }) })
  }
  return out
}

const sum = (pieces: Piece[]) => pieces.reduce((acc, piece) => acc + piece.tokens, 0)
const head = (text: string) => text.split("\n")[0]!.trim().slice(0, 60)

const HEADING = /^#{1,2} /
const XML_OPEN = /^<[a-zA-Z_][\w-]*(\s[^>]*)?>$/

function sections(text: string): string[] {
  const lines = text.split("\n")
  const starts = lines.flatMap((line, i) => (i === 0 || HEADING.test(line) || XML_OPEN.test(line) ? [i] : []))
  return starts
    .map((start, k) => lines.slice(start, starts[k + 1] ?? lines.length).join("\n"))
    .filter((section) => section.trim() !== "")
}

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content
  if (!content) return ""
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("")
}

const total = await chatCount(body.tools)
const toolsTotal = body.tools ? total - (await chatCount(undefined)) : 0

const messageItems: Item[] = body.messages.flatMap((message, i) => {
  const text = textOf(message.content)
  if (message.role !== "system") return text.trim() ? [{ label: `${message.role}[${i}] › ${head(text)}`, text }] : []
  return sections(text).map((section) => ({ label: `system[${i}] › ${head(section)}`, text: section }))
})
const toolItems: Item[] = (body.tools ?? []).map((tool) => ({
  label: `tool › ${tool.function?.name ?? "?"}`,
  text: JSON.stringify(tool),
}))

const messagePieces = await measure(messageItems)
const toolPieces = await measure(toolItems)
const pieces = [...messagePieces, ...toolPieces]
const overhead = total - sum(messagePieces) - toolsTotal

const rows = [...pieces].sort((a, b) => b.tokens - a.tokens)
const width = Math.max(5, ...rows.map((row) => row.label.length))
console.log(`${"label".padEnd(width)}  ${"chars".padStart(7)}  ${"tokens".padStart(7)}  ${"chars/tok".padStart(9)}`)
for (const row of rows) {
  const ratio = row.tokens ? (row.chars / row.tokens).toFixed(2) : "-"
  console.log(
    `${row.label.padEnd(width)}  ${String(row.chars).padStart(7)}  ${String(row.tokens).padStart(7)}  ${ratio.padStart(9)}`,
  )
}

const request = Object.fromEntries(REQUEST_KEYS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]))
console.log("")
console.log(`TOTAL (chat form): ${total}`)
console.log(`tools total: ${toolsTotal}`)
console.log(`sum of pieces: ${sum(pieces)}`)
console.log(`template overhead: ${overhead}`)
console.log(`request: ${JSON.stringify(request)}`)

const dir = join(import.meta.dir, "budget")
await mkdir(dir, { recursive: true })
const out = join(dir, `${label}.json`)
await Bun.write(out, JSON.stringify({ label, model, total, toolsTotal, pieces, request }, null, 2) + "\n")
console.log(`wrote ${out}`)
