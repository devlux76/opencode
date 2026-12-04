import { describe, expect, test } from "bun:test"
import type { Model } from "@opencode/schema/model"
import { modelTools, SMALL_WINDOW } from "../src/tool/model-policy"

const SMALL_TOOLS = [
  "opencode_session_move",
  "opencode_worktree_create",
  "opencode_worktree_list",
  "opencode_worktree_remove",
]

function model(context: number) {
  return { id: "claude-sonnet", modelID: "claude-sonnet", limit: { context } } as Model.Info
}

describe("modelTools small context window", () => {
  test("hides session and worktree tools at or below SMALL_WINDOW", () => {
    const hidden = modelTools({ model: model(32_768), websearch: true, fullCodeMode: false }).hidden
    for (const name of SMALL_TOOLS) expect(hidden.has(name)).toBe(true)
  })

  test("treats SMALL_WINDOW itself as small", () => {
    const hidden = modelTools({ model: model(SMALL_WINDOW), websearch: true, fullCodeMode: false }).hidden
    for (const name of SMALL_TOOLS) expect(hidden.has(name)).toBe(true)
  })

  test("leaves session and worktree tools visible above SMALL_WINDOW", () => {
    const hidden = modelTools({ model: model(200_000), websearch: true, fullCodeMode: false }).hidden
    for (const name of SMALL_TOOLS) expect(hidden.has(name)).toBe(false)
    expect([...hidden]).toEqual(["patch"])
  })

  test("ignores a zero context window", () => {
    const hidden = modelTools({ model: model(0), websearch: true, fullCodeMode: false }).hidden
    for (const name of SMALL_TOOLS) expect(hidden.has(name)).toBe(false)
  })
})
