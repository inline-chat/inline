import { describe, expect, test } from "bun:test"
import { aiUsageRecord } from "./aiUsage"

describe("aiUsageRecord", () => {
  test("prices chat tokens with cached input at the cached rate", () => {
    const record = aiUsageRecord({
      feature: "translation_markdown",
      model: "gpt-5.4-mini-2026-03-17",
      usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 400_000 } },
    })
    expect(record).toEqual({
      "ai.feature": "translation_markdown",
      "ai.model": "gpt-5.4-mini-2026-03-17",
      "ai.input_tokens": 1_000_000,
      "ai.cached_input_tokens": 400_000,
      "ai.output_tokens": 100_000,
      // 600k * 0.75 + 400k * 0.075 + 100k * 4.5, per 1M
      "ai.est_usd": 0.93,
    })
  })

  test("prices transcription by audio minute", () => {
    const record = aiUsageRecord({ feature: "draft_dictation", model: "gpt-transcribe", audioSeconds: 120 })
    expect(record["ai.audio_seconds"]).toBe(120)
    expect(record["ai.est_usd"]).toBe(0.009)
  })

  test("logs tokens without a cost for an unpriced model", () => {
    const record = aiUsageRecord({
      feature: "thread_title",
      model: "gpt-unknown",
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    })
    expect(record["ai.input_tokens"]).toBe(10)
    expect(record["ai.est_usd"]).toBeUndefined()
  })

  test("keeps attribute names clear of the log scrubber", () => {
    const record = aiUsageRecord({
      feature: "thread_title",
      model: "gpt-5.6-luna",
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    })
    for (const key of Object.keys(record)) expect(key.toLowerCase().endsWith("token")).toBe(false)
  })
})
