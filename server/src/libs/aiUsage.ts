import { recordAbuseSignal } from "@in/server/modules/monitoring/abuseAlerts"
import { Log, LogLevel } from "@in/server/utils/log"

/**
 * One `ai.usage` log line per provider call, so Sentry Logs can sum spend by
 * feature and model. Keep attribute names ending in `_tokens`: the log
 * scrubber redacts any key ending in `token`.
 */
export type AIUsageFeature =
  | "thread_title"
  | "folder_title"
  | "translation_text"
  | "translation_entities"
  | "translation_markdown"
  | "voice_message_transcription"
  | "draft_dictation"
  | "linear_issue"
  | "notion_task"

/** USD per 1M tokens (text) or per minute (audio). Standard tier, short context. */
const pricing: Record<string, { input: number; cachedInput?: number; output: number } | { perMinute: number }> = {
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
  "gpt-5.6-terra": { input: 2.5, output: 15 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-transcribe": { perMinute: 0.0045 },
}

type ChatUsage = {
  prompt_tokens: number
  completion_tokens: number
  prompt_tokens_details?: { cached_tokens?: number } | null
}

export type AIUsageInput = {
  feature: AIUsageFeature
  model: string
  usage?: ChatUsage | null
  audioSeconds?: number | null
}

export type AIUsageRecord = {
  "ai.feature": AIUsageFeature
  "ai.model": string
  "ai.input_tokens"?: number
  "ai.cached_input_tokens"?: number
  "ai.output_tokens"?: number
  "ai.audio_seconds"?: number
  "ai.est_usd"?: number
}

const log = new Log("AIUsage", LogLevel.INFO)

export function aiUsageRecord(input: AIUsageInput): AIUsageRecord {
  const record: AIUsageRecord = { "ai.feature": input.feature, "ai.model": input.model }
  const price = pricing[baseModel(input.model)]

  if (input.usage) {
    const cached = input.usage.prompt_tokens_details?.cached_tokens ?? 0
    record["ai.input_tokens"] = input.usage.prompt_tokens
    record["ai.cached_input_tokens"] = cached
    record["ai.output_tokens"] = input.usage.completion_tokens
    if (price && "input" in price) {
      const uncached = input.usage.prompt_tokens - cached
      record["ai.est_usd"] = roundUsd(
        (uncached * price.input + cached * (price.cachedInput ?? price.input) + input.usage.completion_tokens * price.output)
          / 1_000_000,
      )
    }
  }

  if (input.audioSeconds != null && input.audioSeconds > 0) {
    record["ai.audio_seconds"] = input.audioSeconds
    if (price && "perMinute" in price) {
      record["ai.est_usd"] = roundUsd((input.audioSeconds / 60) * price.perMinute)
    }
  }

  return record
}

/** Never throws: usage tracking must not affect the feature. */
export function recordAIUsage(input: AIUsageInput): void {
  try {
    const record = aiUsageRecord(input)
    log.info("ai.usage", record)
    recordAbuseSignal("aiSpend", { amount: record["ai.est_usd"] ?? 0, what: input.feature })
  } catch {}
}

// Responses report dated snapshots such as `gpt-5.4-mini-2026-03-17`.
function baseModel(model: string): string {
  return model.replace(/-\d{4}-\d{2}-\d{2}$/, "")
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}
