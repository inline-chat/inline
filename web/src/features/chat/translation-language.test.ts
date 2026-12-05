import { describe, expect, it } from "vitest"
import { translationBatches } from "./chat-translation"
import { differsByScript, pageLanguageCheck, scriptsOf, targetLanguage } from "./translation-language"

describe("targetLanguage", () => {
  it("takes the primary subtag of the first language; Chinese keeps its script", () => {
    expect(targetLanguage(["en-GB", "fa"])).toBe("en")
    expect(targetLanguage(["FA-IR"])).toBe("fa")
    expect(targetLanguage(["zh-TW"])).toBe("zh-Hant")
    expect(targetLanguage(["zh-Hant-HK"])).toBe("zh-Hant")
    expect(targetLanguage(["zh-CN"])).toBe("zh-Hans")
    expect(targetLanguage([])).toBe("en")
  })
})

describe("script fallback", () => {
  it("finds the scripts a message is written in, ignoring links, mentions and emoji", () => {
    expect(scriptsOf("سلام https://x.com @pat 👋")).toEqual(["arabic"])
    expect(scriptsOf("日本語のテキスト")[0]).toBe("kana")
  })

  it("translates a message in another script than the reader's language", () => {
    expect(differsByScript("سلام، فردا جلسه داریم؟", "en")).toBe(true)
    expect(differsByScript("Hello there", "fa")).toBe(true)
    expect(differsByScript("Привет", "ru")).toBe(false)
    expect(differsByScript("今日は良い天気ですね", "ja")).toBe(false)
    // Same script: left alone (the fallback cannot tell French from English).
    expect(differsByScript("Bonjour à tous", "en")).toBe(false)
    expect(differsByScript("👍 https://inline.chat", "en")).toBe(false)
  })
})

describe("pageLanguageCheck", () => {
  it("uses the browser's detector when it is available, and the script fallback otherwise", async () => {
    const detector = {
      availability: async () => "available",
      create: async () => ({ detect: async (text: string) => [{ detectedLanguage: text.startsWith("Bonjour") ? "fr" : "en", confidence: 0.9 }] }),
    }
    const browser = pageLanguageCheck({ LanguageDetector: detector })
    expect(await browser("Bonjour à tous", "en")).toBe(true)
    expect(await browser("Hello there", "en")).toBe(false)
    const fallback = pageLanguageCheck({})
    expect(await fallback("Bonjour à tous", "en")).toBe(false)
    expect(await fallback("سلام", "en")).toBe(true)
  })
})

describe("translationBatches", () => {
  it("splits at 100 messages and at gaps over 50, in order", () => {
    expect(translationBatches([5n, 3n, 4n])).toEqual([[3n, 4n, 5n]])
    expect(translationBatches([1n, 60n, 61n])).toEqual([[1n], [60n, 61n]])
    const many = Array.from({ length: 120 }, (_, i) => BigInt(i + 1))
    expect(translationBatches(many).map((batch) => batch.length)).toEqual([100, 20])
  })
})
