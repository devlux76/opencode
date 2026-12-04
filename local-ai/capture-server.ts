// Fake OpenAI-compatible server: records each chat request and returns a canned "ok" reply.
// It must never forward chat requests to oMLX; they allocate KV cache and crashed this 16 GB machine.
// Usage: bun local-ai/capture-server.ts
import { mkdir } from "node:fs/promises"

const port = Number(process.env.CAPTURE_PORT ?? 8099)
const upstream = process.env.OMLX_ORIGIN ?? "http://127.0.0.1:8000"
const captures = new URL("./captures/", import.meta.url)
await mkdir(captures, { recursive: true })

let counter = 0
const usage = { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 }

const server = Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url)

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/models")) {
      const res = await fetch(upstream + url.pathname)
      return new Response(await res.text(), {
        status: res.status,
        headers: { "content-type": "application/json" },
      })
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const body = (await req.json()) as {
        model: string
        stream?: boolean
        messages?: unknown[]
        tools?: unknown[]
      }
      const file = new URL(`${Date.now()}-${++counter}.json`, captures)
      await Bun.write(file, JSON.stringify(body, null, 2))
      console.log(file.href, body.model, body.messages?.length ?? 0, body.tools?.length ?? 0)

      const created = Math.floor(Date.now() / 1000)
      if (body.stream) {
        const chunks = [
          {
            id: "capture",
            object: "chat.completion.chunk",
            created,
            model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
          },
          {
            id: "capture",
            object: "chat.completion.chunk",
            created,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage,
          },
        ]
        const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      }

      return Response.json({
        id: "capture",
        object: "chat.completion",
        created,
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage,
      })
    }

    return Response.json(
      { error: `capture-server: unsupported ${req.method} ${url.pathname}` },
      { status: 404 },
    )
  },
})

console.log(`capture-server listening on ${server.url}`)
