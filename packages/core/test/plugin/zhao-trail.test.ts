import { describe, expect, test } from "bun:test"
import { cleanQuery, embeddingDone, zhaoReady } from "@opencode/core/plugin/zhao-trail"

const m01 = await Bun.file(`${import.meta.dir}/fixtures/zhao-trail-m01.txt`).text()

describe("cleanQuery", () => {
  test("keeps failing test names and assertion lines from the m01 prompt", () => {
    const query = cleanQuery(m01)
    expect(query).toContain(
      "- patchmark streaming parser > heals incomplete emphasis, code spans, and links on the streaming tail",
    )
    expect(query).toContain("- CommonMark 0.31.2 + GFM spec compliance > passes all 652 CommonMark 0.31.2 spec examples (100%)")
    expect(query).toContain("Expected  - 1")
    expect(query).toContain("Received  + 1")
    expect(query).toContain("Find and fix the bug in src/.")
  })

  test("drops code excerpts, stack frames and fence markers from the m01 prompt", () => {
    const query = cleanQuery(m01)
    expect(query).not.toContain("```")
    expect(query).not.toContain("56 |")
    expect(query).not.toContain("103 |")
    expect(query).not.toContain("at <anonymous>")
    expect(query).not.toContain("patchmark.test.ts:56")
    expect(query).not.toContain("^")
  })

  test("leaves plain text unchanged", () => {
    expect(cleanQuery("Why does the parser drop the last token?")).toBe("Why does the parser drop the last token?")
  })

  test("caps the query at 1500 characters on a line boundary", () => {
    const long = Array.from({ length: 200 }, (_, index) => `failing case number ${index} keeps the assertion`).join("\n")
    const query = cleanQuery(long)
    expect(query.length).toBeLessThanOrEqual(1500)
    expect(query.split("\n").every((line) => long.includes(line))).toBe(true)
  })
})

describe("zhaoReady", () => {
  const trail = { server: "zhao", name: "trail" }
  const activate = { server: "zhao", name: "activate_repo" }

  test("is false when no zhao server is configured", () => {
    expect(zhaoReady([])).toBe(false)
    expect(zhaoReady([{ server: "github", name: "trail" }])).toBe(false)
  })

  test("is false when zhao lacks trail or activate_repo", () => {
    expect(zhaoReady([activate])).toBe(false)
    expect(zhaoReady([trail])).toBe(false)
  })

  test("is true when zhao exposes both tools", () => {
    expect(zhaoReady([trail, activate])).toBe(true)
  })
})

describe("embeddingDone", () => {
  test("waits until every definition is embedded", () => {
    const status = (embedded: number, running: boolean) =>
      JSON.stringify({ configured: true, counts: { total: 10, embedded }, worker: { running } })
    expect(embeddingDone(status(0, false))).toBe(false)
    expect(embeddingDone(status(4, true))).toBe(false)
    expect(embeddingDone(status(10, false))).toBe(true)
  })

  test("does not wait without an embedder or a readable status", () => {
    expect(embeddingDone(JSON.stringify({ configured: false, counts: { total: 10, embedded: 0 } }))).toBe(true)
    expect(embeddingDone("not json")).toBe(true)
  })
})
