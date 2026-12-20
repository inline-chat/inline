import { describe, expect, it } from "vitest"
import { joinUnseenDraft } from "./index"

const join = (stored: string, typed: string, from = "", saved?: string) =>
  joinUnseenDraft({ text: stored }, { text: typed }, { from, ...(saved === undefined ? {} : { saved }) }).text

describe("a draft typed before the stored one was known", () => {
  it.each([
    ["goes on a line after it", "old", "hello", "", undefined, "old\nhello"],
    ["stands alone when nothing was stored", "", "hello", "", undefined, "hello"],
    ["follows the newer copy of the text it continued", "half a thought", "half a more", "half a", undefined, "half a thought more"],
    ["stands when it changed that text", "half a thought", "whole a", "half a", undefined, "whole a"],
    ["stands when the copy was the stored one", "half a", "half a more", "half a", undefined, "half a more"],
    ["leaves the stored one when it was erased again", "old", "", "", undefined, "old"],
    ["is added once when it is sent twice", "old\nhello", "hello", "", undefined, "old\nhello"],
    ["replaces what this composer added before", "old\nhello", "hello again", "", "hello", "old\nhello again"],
    ["replaces it when that was all there was", "hello", "hello again", "", "hello", "hello again"],
    ["is added whole when the earlier save never arrived", "old", "hello again", "", "hello", "old\nhello again"],
    ["takes back what it added before when it was erased", "old\nhello", "", "", "hello", "old"],
    ["replaces what it added to an older copy", "half a thought more", "half a more!", "half a", "half a more", "half a thought more!"],
  ])("%s", (_label, stored, typed, from, saved, expected) => {
    expect(join(stored, typed, from, saved)).toBe(expected)
  })

  it("keeps the formatting of both", () => {
    const joined = joinUnseenDraft(
      { text: "half a thought", entities: [{ type: "bold", offset: 0, length: 4 }] },
      { text: "half a plan", entities: [{ type: "bold", offset: 0, length: 4 }, { type: "italic", offset: 5, length: 6 }] },
      { from: "half a" },
    )
    expect(joined).toEqual({
      text: "half a thought plan",
      entities: [{ type: "bold", offset: 0, length: 4 }, { type: "italic", offset: 14, length: 5 }],
    })
  })
})
