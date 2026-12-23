import { afterEach, describe, expect, it, vi } from "vitest"
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime"
import { answerInlineQuestion, decodeInlineQuestionAction, encodeInlineQuestionAction } from "./question-actions.js"

const questionId = `ask_${"0f".repeat(16)}`
const data = (value: string) => new TextEncoder().encode(value)

afterEach(() => { vi.restoreAllMocks() })

describe("Inline question actions", () => {
  it("round-trips a choice and ignores the same data on an agent's button", () => {
    const encoded = encodeInlineQuestionAction({ questionId, optionIndex: 3 })!
    expect(decodeInlineQuestionAction({ actionId: "system:1:4", data: data(encoded) })).toEqual({ questionId, optionIndex: 3 })
    expect(decodeInlineQuestionAction({ actionId: "agent:1:4", data: data(encoded) })).toBeNull()
    expect(decodeInlineQuestionAction({ actionId: "system:1:4", data: data("/approve abc") })).toBeNull()
    expect(encodeInlineQuestionAction({ questionId, optionIndex: 4 })).toBeUndefined()
    expect(encodeInlineQuestionAction({ questionId: "other", optionIndex: 0 })).toBeUndefined()
  })

  it.each([
    ["answered", "Answer submitted."],
    ["denied", "Only the person who started this turn can answer this question."],
    ["already-terminal", "This question is no longer open."],
  ])("reports %s", async (status, text) => {
    vi.spyOn(questionGatewayRuntime, "resolveOption").mockResolvedValue({ status } as never)
    expect(await answerInlineQuestion({ action: { questionId, optionIndex: 0 }, cfg: {}, accountId: "default", senderId: "42" })).toBe(text)
  })

  it("reports a failed submission without throwing", async () => {
    vi.spyOn(questionGatewayRuntime, "resolveOption").mockRejectedValue(new Error("gateway down"))
    expect(await answerInlineQuestion({ action: { questionId, optionIndex: 0 }, cfg: {}, accountId: "default", senderId: "42" }))
      .toBe("Could not submit this answer.")
  })
})
