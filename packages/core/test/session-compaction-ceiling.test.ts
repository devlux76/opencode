import { describe, expect, test } from "bun:test"
import { calculateCeiling } from "../src/session/compaction"

describe("calculateCeiling", () => {
  test("reserves 15% of large windows, capped at 16k", () => {
    expect(calculateCeiling({ context: 200_000, output: 4096 }, undefined)).toBe(170_000)
    expect(calculateCeiling({ context: 128_000, output: 4096 }, undefined)).toBe(108_800)
  })

  test("caps the reserve floor at a quarter of small windows", () => {
    expect(calculateCeiling({ context: 64_000, output: 4096 }, undefined)).toBe(48_000)
    expect(calculateCeiling({ context: 32_768, output: 4096 }, undefined)).toBe(24_576)
    expect(calculateCeiling({ context: 14_336, output: 4096 }, undefined)).toBe(10_752)
  })

  test("uses a percentage buffer of the window", () => {
    expect(calculateCeiling({ context: 32_768, output: 4096 }, "15%")).toBe(27_853)
  })

  test("ignores a buffer that leaves no room in the window", () => {
    expect(calculateCeiling({ context: 32_768, output: 4096 }, 50_000)).toBe(24_576)
  })

  test("has no ceiling without a window", () => {
    expect(calculateCeiling({ context: 0, output: 4096 }, undefined)).toBe(Number.POSITIVE_INFINITY)
  })
})
