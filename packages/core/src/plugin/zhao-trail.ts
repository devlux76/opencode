export * as ZhaoTrailPlugin from "./zhao-trail.js"

import { Message } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Cause, Effect, Option, Schema } from "effect"
import { Flag } from "../flag.js"
import { Mcp } from "../mcp/index.js"

// Adds the code Zhao's trail picks for the first user message to the first model call of a session, after the
// session's repo is activated. Any failure logs and leaves the session unchanged.

const SERVER = "zhao"
const CALL_TIMEOUT = "30 seconds"
const EMBED_WAIT = "90 seconds"
const EMBED_POLL = "2 seconds"
const BUDGET = 3000
const QUERY_LIMIT = 1500
const HEADING = "Code relevant to this task (from Zhao trail):"
const HINT =
  "If this reading list misses the bug, call the zhao trail tool again with a one-line description of the suspected bug to get a different reading list."

const EXCERPT_LINE = [
  /^\s*\d+\s*\|/, // numbered source excerpt, as in "56 |     expect(...)"
  /^\s*\^+\s*$/, // caret marker under an excerpt
  /^\s*at\s+\S/, // stack frame, as in "at <anonymous> (./test/x.test.ts:56:43)"
  /\S+\.\w+:\d+/, // any file:line reference
]
// Assertion output that fenced blocks often carry: expected/received, got/want, diff lines, errors.
const ASSERTION_LINE = /expected|received|\bgot\b|\bwant\b|^\s*[-+] |error:/i

/**
 * Turns a first message into a trail query. Lines that look like source excerpts, stack frames or file references are
 * dropped, inside fenced blocks or not. Inside fences only assertion-style lines survive, so the fence markers and the
 * rest of the output go. Capped at QUERY_LIMIT characters, cut at a line boundary when a line fits.
 */
export function cleanQuery(text: string) {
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

/** Whether a connected server list has the Zhao tools this plugin needs. Without them the plugin does nothing. */
export function zhaoReady(tools: ReadonlyArray<{ readonly server: string; readonly name: string }>) {
  const names = new Set(tools.filter((tool) => tool.server === SERVER).map((tool) => tool.name))
  return names.has("activate_repo") && names.has("trail")
}

// Zhao's embedding_status: { configured, counts: { total, embedded }, worker?: { running, ... } }.
const EmbeddingStatus = Schema.Struct({
  configured: Schema.Boolean,
  counts: Schema.Struct({ total: Schema.Number, embedded: Schema.Number }),
})
const decodeEmbeddingStatus = Schema.decodeUnknownOption(Schema.fromJsonString(EmbeddingStatus))

// Done when no embedder is configured, when every definition is embedded, or when the status cannot be read.
// The worker can be idle before its first pass starts, so "not running" alone does not mean done.
export function embeddingDone(text: string) {
  const status = decodeEmbeddingStatus(text)
  if (Option.isNone(status)) return true
  if (!status.value.configured) return true
  return status.value.counts.embedded >= status.value.counts.total
}

const TrailResult = Schema.Struct({ trail: Schema.String })
const decodeTrail = Schema.decodeUnknownOption(Schema.fromJsonString(TrailResult))

export const Plugin = define({
  id: "opencode.zhao.trail",
  effect: Effect.fn(function* (ctx) {
    if (!(yield* Flag.enabled("zhao_trail"))) return
    const mcp = yield* Mcp.Service
    const callText = (name: string, args: Record<string, unknown>) =>
      mcp.callTool({ server: SERVER, name, args }).pipe(
        Effect.timeout(CALL_TIMEOUT),
        Effect.map((result) =>
          result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        ),
        Effect.catch((error) => Effect.logWarning("zhao call failed", { name, error }).pipe(Effect.as(undefined))),
      )
    const waitForEmbeddings = (root: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const text = yield* callText("embedding_status", { root })
        if (text === undefined || embeddingDone(text)) return
        yield* Effect.sleep(EMBED_POLL)
        yield* waitForEmbeddings(root)
      }).pipe(Effect.timeout(EMBED_WAIT), Effect.catch(() => Effect.void))

    // The injection is not persisted and every step reloads history, so the block is kept per session
    // and re-inserted at the same position on every model call (which also keeps the prompt cache stable).
    const blocks = new Map<string, string>()

    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        const cached = blocks.get(event.sessionID)
        if (cached !== undefined) return void event.messages.splice(Math.min(1, event.messages.length), 0, Message.user(cached))
        // Built once, on the first model call of a session: no assistant reply yet, and one user message.
        if (event.messages.some((message) => message.role === "assistant")) return
        const users = event.messages.filter((message) => message.role === "user")
        const first = users[0]
        if (users.length !== 1 || !first) return
        const query = cleanQuery(
          first.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        )
        if (!query) return
        if (!zhaoReady(yield* mcp.tools())) return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
        if (Option.isNone(session) || session.value.parentID !== undefined) return
        const root = session.value.location.directory
        yield* callText("activate_repo", { path: root })
        yield* waitForEmbeddings(root)
        const raw = yield* callText("trail", { task: query, budget: BUDGET })
        const trail = raw === undefined ? undefined : Option.getOrUndefined(decodeTrail(raw))?.trail
        if (!trail?.trim()) return
        const block = `${HEADING}\n\n${trail.trim()}\n\n${HINT}`
        blocks.set(event.sessionID, block)
        event.messages.splice(Math.min(1, event.messages.length), 0, Message.user(block))
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("zhao trail injection failed", { sessionID: event.sessionID, cause }),
        ),
      ),
    )
  }),
})
