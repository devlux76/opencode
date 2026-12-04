import { Config } from "@opencode/core/config"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { make, OMLX_DEFAULT_CONTEXT_CAP } from "@opencode/core/plugin/provider/omlx"
import { Provider } from "@opencode/core/provider"
import { describe, expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import { eventually } from "../lib/eventually"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(Layer.merge(PluginTestLayer, Config.testLayer()))

const addPlugin = Effect.fn(function* (origin: string, interval: Duration.Input) {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* make(origin, interval).effect(host)
})

describe("omlx discovery polling", () => {
  it.live("keeps the context limit stable across polls and re-reads it", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const state = { polls: 0, maxLen: 262_144 }
        return {
          state,
          server: Bun.serve({
            port: 0,
            fetch: (request) => {
              if (new URL(request.url).pathname === "/health") return new Response()
              state.polls++
              return Response.json({ object: "list", data: [{ id: "qwen", owned_by: "omlx", max_model_len: state.maxLen }] })
            },
          }),
        }
      }),
      ({ state, server }) =>
        Effect.gen(function* () {
          yield* addPlugin(server.url.origin, "5 millis")
          const modelState = yield* Model.Service
          const get = () => modelState.get(Provider.ID.make("omlx"), Model.ID.make("qwen"))

          yield* eventually(get(), (model) => model !== undefined)
          const first = state.polls
          yield* eventually(Effect.sync(() => state.polls), (n) => n >= first + 3)
          const stable = yield* get()
          expect(stable?.limit.context).toBe(OMLX_DEFAULT_CONTEXT_CAP)

          // The limit must not drift across polls; the small-model prompt and compaction ceiling depend on it.
          state.maxLen = 16_384
          yield* eventually(get(), (model) => model?.limit.context === 16_384)
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )
})
