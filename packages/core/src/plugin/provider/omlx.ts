import { Effect, Option, Schema } from "effect"
import { createLocalProviderPlugin } from "./local.js"

const providerID = "omlx"

const RemoteModel = Schema.Struct({
  id: Schema.String,
  owned_by: Schema.String,
  max_model_len: Schema.NullOr(Schema.Int),
  model_type: Schema.optional(Schema.String),
  max_context_window: Schema.optional(Schema.NullOr(Schema.Int)),
})

const Response = Schema.Struct({ data: Schema.Array(RemoteModel) })

// oMLX's admin model list carries each model's Context Window setting, which its context
// benchmark writes with the measured value. Unset means unmeasured.
const AdminResponse = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      settings: Schema.optional(Schema.Struct({ max_context_window: Schema.optional(Schema.NullOr(Schema.Int)) })),
    }),
  ),
})

// oMLX's max_model_len is the architectural maximum (e.g. 262144) unless the model has a
// measured/configured Context Window (admin `settings.max_context_window`), which is trusted
// as-is. Unmeasured models are capped until benchmarked. Override the cap with
// OPENCODE_OMLX_CONTEXT_CAP (0 = trust max_model_len). A per-model config `limit.context` still
// wins (it is overlaid after discovery).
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
    context:
      item.max_context_window ??
      (cap === 0 ? (item.max_model_len ?? undefined) : Math.min(item.max_model_len ?? cap, cap)),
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
      // Optional: older oMLX builds or a locked admin API just leave every model unmeasured.
      const admin = yield* client.getJson("/admin/api/models", AdminResponse).pipe(Effect.option)
      const measured = new Map(
        Option.match(admin, {
          onNone: () => [],
          onSome: (value) => value.models.map((model) => [model.id, model.settings?.max_context_window] as const),
        }),
      )
      return selectModels(response.data).map((model) => ({
        ...model,
        max_context_window: measured.get(model.id) ?? model.max_context_window,
      }))
    }),
  model: toModel,
})

export const OmlxPlugin = make()
