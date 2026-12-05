import { describe, expect, test } from "bun:test"
import { OMLX_DEFAULT_CONTEXT_CAP, selectModels, toModel } from "../../src/plugin/provider/omlx.js"

const base = { owned_by: "omlx", max_model_len: 14336 }

describe("omlx provider", () => {
  test("selectModels drops embeddings and other owners and sorts by id", () => {
    const selected = selectModels([
      { ...base, id: "qwen-b" },
      { ...base, id: "embed", model_type: "embedding" },
      { ...base, id: "other", owned_by: "someone-else" },
      { ...base, id: "qwen-a" },
      { ...base, id: "" },
    ])
    expect(selected.map((model) => model.id)).toEqual(["qwen-a", "qwen-b"])
  })

  test("toModel caps context at the fallback and keeps smaller limits", () => {
    expect(toModel({ ...base, id: "big", max_model_len: 262144 }).context).toBe(OMLX_DEFAULT_CONTEXT_CAP)
    expect(toModel({ ...base, id: "small", max_model_len: 14336 }).context).toBe(14336)
  })

  test("toModel trusts a measured context window over the cap", () => {
    expect(toModel({ ...base, id: "qwen", max_model_len: 108544, max_context_window: 108544 }).context).toBe(108544)
    expect(toModel({ ...base, id: "lfm", max_model_len: 262144, max_context_window: 131072 }).context).toBe(131072)
    expect(toModel({ ...base, id: "unmeasured", max_model_len: 262144, max_context_window: null }).context).toBe(
      OMLX_DEFAULT_CONTEXT_CAP,
    )
  })

  test("toModel falls back to the cap when the advertised length is null", () => {
    expect(toModel({ ...base, id: "unknown", max_model_len: null }).context).toBe(OMLX_DEFAULT_CONTEXT_CAP)
  })

  test("toModel enables tools and sets vision only for vlm models", () => {
    const vlm = toModel({ ...base, id: "vision", model_type: "vlm" })
    const text = toModel({ ...base, id: "text", model_type: "llm" })
    expect(vlm.tools).toBe(true)
    expect(vlm.vision).toBe(true)
    expect(text.tools).toBe(true)
    expect(text.vision).toBe(false)
  })

  test("toModel reads the context cap from OPENCODE_OMLX_CONTEXT_CAP", () => {
    const original = process.env.OPENCODE_OMLX_CONTEXT_CAP
    try {
      process.env.OPENCODE_OMLX_CONTEXT_CAP = "0"
      expect(toModel({ ...base, id: "a", owned_by: "omlx", max_model_len: 262144, model_type: "vlm" }).context).toBe(262144)
      expect(toModel({ ...base, id: "a", max_model_len: null }).context).toBeUndefined()
      process.env.OPENCODE_OMLX_CONTEXT_CAP = "65536"
      expect(toModel({ ...base, id: "a", owned_by: "omlx", max_model_len: 262144, model_type: "vlm" }).context).toBe(65536)
    } finally {
      if (original === undefined) delete process.env.OPENCODE_OMLX_CONTEXT_CAP
      else process.env.OPENCODE_OMLX_CONTEXT_CAP = original
    }
  })
})
