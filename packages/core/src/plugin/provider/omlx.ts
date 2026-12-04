import { Effect, Schema } from "effect"
import { createLocalProviderPlugin } from "./local.js"

const providerID = "omlx"

const RemoteModel = Schema.Struct({
  id: Schema.String,
  owned_by: Schema.String,
  max_model_len: Schema.NullOr(Schema.Int),
  model_type: Schema.optional(Schema.String),
})

const Response = Schema.Struct({ data: Schema.Array(RemoteModel) })

// oMLX currently advertises the architectural max_model_len (e.g. 262144), not what this
// machine supports; cap it until oMLX reports the supported context. Override with
// OPENCODE_OMLX_CONTEXT_CAP (0 = trust oMLX). A per-model config `limit.context` still wins
// (it is overlaid after discovery).
export const OMLX_DEFAULT_CONTEXT_CAP = 32_768

export const selectModels = (data: ReadonlyArray<Schema.Schema.Type<typeof RemoteModel>>) =>
  data
    .filter((model) => model.owned_by === providerID && model.model_type !== "embedding" && model.id.length > 0)
    .toSorted((a, b) => a.id.localeCompare(b.id))

export const contextCap = () => {
  const raw = Number(process.env.OPENCODE_OMLX_CONTEXT_CAP ?? OMLX_DEFAULT_CONTEXT_CAP)
  return Number.isFinite(raw) && raw >= 0 ? raw : OMLX_DEFAULT_CONTEXT_CAP
}

export const toModel = (item: Schema.Schema.Type<typeof RemoteModel>) => {
  const cap = contextCap()
  return {
    id: item.id,
    tools: true,
    vision: item.model_type === "vlm",
    context: cap === 0 ? (item.max_model_len ?? undefined) : Math.min(item.max_model_len ?? cap, cap),
  }
}

export const make = createLocalProviderPlugin<Schema.Schema.Type<typeof RemoteModel>>({
  id: "opencode.provider.omlx",
  providerID,
  name: "oMLX",
  // Lets the local capture stub stand in for oMLX.
  origin: process.env.OPENCODE_OMLX_ORIGIN ?? "http://127.0.0.1:8000",
  discover: (client) =>
    Effect.gen(function* () {
      yield* client.get("/health")
      const response = yield* client.getJson("/v1/models", Response)
      return selectModels(response.data)
    }),
  model: toModel,
})

export const OmlxPlugin = make()
