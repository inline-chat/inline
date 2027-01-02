import { RealtimeRpcError } from "@in/server/realtime/errors"

// Reads public sticker packs through Telegram's Bot API. Errors never carry the request URL: it has the token in it.

const API = "https://api.telegram.org"
const TIMEOUT_MS = 15_000

export type TelegramSticker = { fileId: string; uniqueId: string; emoji: string }
export type TelegramStickerSet = { name: string; title: string; stickers: TelegramSticker[] }

export interface TelegramStickerSource {
  /** Undefined when Telegram has no such pack. */
  getStickerSet(name: string): Promise<TelegramStickerSet | undefined>
  /** Undefined when Telegram no longer has the file. */
  getFile(fileId: string, maxBytes: number): Promise<Uint8Array | undefined>
}

/** The pack name in a `t.me/addstickers/Name` or `tg://addstickers?set=Name` link. */
export function telegramPackName(link: string): string | undefined {
  const text = link.trim()
  let url: URL
  try {
    url = new URL(/^[a-z]+:/i.test(text) ? text : `https://${text}`)
  } catch {
    return undefined
  }
  let name: string | null | undefined
  if (url.protocol === "tg:") {
    name = url.hostname === "addstickers" || url.pathname.replace(/^\/+/, "") === "addstickers" ? url.searchParams.get("set") : null
  } else if (["http:", "https:"].includes(url.protocol) && /^(www\.)?(t|telegram)\.(me|dog)$/.test(url.hostname)) {
    name = /^\/addstickers\/([^/]+)\/?$/.exec(url.pathname)?.[1]
  }
  return name && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : undefined
}

type Answer<Result> =
  | { ok: true; result: Result }
  | { ok: false; error_code?: number; parameters?: { retry_after?: number } }

type ApiStickerSet = {
  name: string
  title: string
  sticker_type: string
  stickers: { file_id: string; file_unique_id: string; emoji?: string }[]
}

export class TelegramBotStickerSource implements TelegramStickerSource {
  constructor(private readonly token: string, private readonly fetchUrl: (url: string, init: RequestInit) => Promise<Response> = fetch) {}

  /** Undefined on a server without a Telegram bot. */
  static fromEnvironment(environment: Record<string, string | undefined> = process.env): TelegramBotStickerSource | undefined {
    // Any bot can read public packs, so a server that already has one for alerts needs nothing more.
    const token = [environment["TELEGRAM_STICKERS_BOT_TOKEN"], environment["TELEGRAM_ALERTS_BOT_TOKEN"], environment["TELEGRAM_TOKEN"]]
      .map((value) => value?.trim())
      .find(Boolean)
    return token ? new TelegramBotStickerSource(token) : undefined
  }

  async getStickerSet(name: string): Promise<TelegramStickerSet | undefined> {
    const set = await this.#call<ApiStickerSet>("getStickerSet", { name })
    if (!set) return undefined
    if (set.sticker_type !== "regular") {
      throw RealtimeRpcError.BadRequestWithReason("Only sticker packs can be imported, not custom emoji or masks.")
    }
    return {
      name: set.name,
      title: set.title,
      stickers: set.stickers.map((sticker) => ({
        fileId: sticker.file_id,
        uniqueId: sticker.file_unique_id,
        emoji: sticker.emoji ?? "🙂",
      })),
    }
  }

  async getFile(fileId: string, maxBytes: number): Promise<Uint8Array | undefined> {
    const file = await this.#call<{ file_path?: string }>("getFile", { file_id: fileId })
    if (!file?.file_path) return undefined
    if (!/^[\w./-]+$/.test(file.file_path) || file.file_path.includes("..")) throw new Error("Telegram gave an unusable file path")
    const response = await this.#fetch(`${API}/file/bot${this.token}/${file.file_path}`)
    if (response.status === 404) return undefined
    if (!response.ok || !response.body) throw new Error(`Telegram file request failed with ${response.status}`)
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length
      if (size > maxBytes) throw new Error("Telegram file is larger than expected")
      chunks.push(chunk)
    }
    return new Uint8Array(Buffer.concat(chunks))
  }

  /** Undefined when Telegram says the request names nothing. */
  async #call<Result>(method: string, parameters: Record<string, string>): Promise<Result | undefined> {
    const response = await this.#fetch(`${API}/bot${this.token}/${method}?${new URLSearchParams(parameters)}`)
    const answer = await response.json().catch(() => undefined) as Answer<Result> | undefined
    if (answer?.ok) return answer.result
    if (answer?.error_code === 400) return undefined
    if (answer?.error_code === 429) throw RealtimeRpcError.RateLimit(answer.parameters?.retry_after ?? 30)
    throw new Error(`Telegram ${method} failed with ${response.status}`)
  }

  async #fetch(url: string): Promise<Response> {
    try {
      return await this.fetchUrl(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch {
      throw new Error("Telegram could not be reached")
    }
  }
}
