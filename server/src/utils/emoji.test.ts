import { describe, expect, test } from "bun:test"
import { isSingleEmoji } from "@in/server/utils/emoji"

/** A black flag with invisible letters, as the flags of England, Scotland and Wales are written. */
const tagFlag = (letters: string, end = "\u{E007F}") =>
  "\u{1F3F4}" + [...letters].map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0))).join("") + end

describe("isSingleEmoji", () => {
  test("accepts one emoji of every kind", () => {
    for (const emoji of ["👍", "👍🏽", "❤️", "❤", "❤️‍🔥", "👩🏽‍💻", "👨‍👩‍👧‍👦", "🇬🇧", "🇮🇷", "1️⃣", "🏴", "🏴‍☠️", "🏳️‍🌈"]) {
      expect(isSingleEmoji(emoji), emoji).toBe(true)
    }
  })

  test("accepts the flags of England, Scotland and Wales", () => {
    expect(tagFlag("gbeng")).toBe("🏴󠁧󠁢󠁥󠁮󠁧󠁿")
    for (const code of ["gbeng", "gbsct", "gbwls"]) expect(isSingleEmoji(tagFlag(code)), code).toBe(true)
  })

  test("rejects hidden text in a flag, unfinished flags and anything more than one emoji", () => {
    const england = tagFlag("gbeng")
    for (const value of [
      tagFlag("ustx"), tagFlag("hello"), tagFlag("gbengx"), tagFlag("gb"), tagFlag(""), tagFlag("gbeng", ""),
      england + england, england + "👍", "👍" + england, "👍" + england.slice(2), england + "\u{E007F}",
      "", "a", "1", "🇬", "👍👍", "👍 ",
    ]) {
      expect(isSingleEmoji(value), JSON.stringify(value)).toBe(false)
    }
  })
})
