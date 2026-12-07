import { describe, expect, it } from "vitest"
import { isTeamAccount, previewGate } from "./preview-gate"

describe("the internal preview gate", () => {
  it("admits the team's accounts only", () => {
    expect(isTeamAccount("1600")).toBe(true)
    expect(isTeamAccount("1900")).toBe(true)
    expect(isTeamAccount("7")).toBe(false)
    expect(isTeamAccount("16000")).toBe(false)
  })

  it("applies against the production API and not a local one", () => {
    expect(previewGate("https://api.inline.chat/v1")).toBe(isTeamAccount)
    expect(previewGate("http://localhost:8000/v1")).toBeUndefined()
  })
})
