import { describe, expect, test } from "bun:test"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { TelegramBotStickerSource, telegramPackName } from "./telegram"

describe("telegramPackName", () => {
  test.each([
    ["https://t.me/addstickers/HotCherry", "HotCherry"],
    ["t.me/addstickers/HotCherry/", "HotCherry"],
    ["http://telegram.me/addstickers/Hot_Cherry_2?x=1", "Hot_Cherry_2"],
    ["  https://www.t.me/addstickers/HotCherry  ", "HotCherry"],
    ["tg://addstickers?set=HotCherry", "HotCherry"],
    ["tg:addstickers?set=HotCherry", "HotCherry"],
  ])("reads %s", (link, name) => expect(telegramPackName(link)).toBe(name))

  test.each([
    "", "HotCherry", "https://t.me/addemoji/HotCherry", "https://t.me/HotCherry", "https://t.me.evil.com/addstickers/HotCherry",
    "https://t.me/addstickers/../x", "https://t.me/addstickers/Hot%2FCherry", "https://t.me/addstickers/", "file:///addstickers/HotCherry",
    `https://t.me/addstickers/${"a".repeat(65)}`,
  ])("refuses %p", (link) => expect(telegramPackName(link)).toBeUndefined())
})

describe("TelegramBotStickerSource", () => {
  const answering = (...answers: (Response | Error)[]) => {
    const urls: string[] = []
    return {
      urls,
      source: new TelegramBotStickerSource("1:secret", async (url) => {
        urls.push(url)
        const answer = answers.shift()!
        if (answer instanceof Error) throw answer
        return answer
      }),
    }
  }
  const set = (sticker_type: string) => Response.json({
    ok: true,
    result: { name: "Hot", title: "Hot Cherry", sticker_type, stickers: [{ file_id: "f1", file_unique_id: "u1", emoji: "🍒" }] },
  })

  test("reads a pack", async () => {
    const { source, urls } = answering(set("regular"))
    expect(await source.getStickerSet("Hot")).toEqual({
      name: "Hot", title: "Hot Cherry", stickers: [{ fileId: "f1", uniqueId: "u1", emoji: "🍒" }],
    })
    expect(urls).toEqual(["https://api.telegram.org/bot1:secret/getStickerSet?name=Hot"])
  })

  test("refuses custom emoji and masks, and knows a missing pack", async () => {
    await expect(answering(set("custom_emoji")).source.getStickerSet("Hot")).rejects.toBeInstanceOf(RealtimeRpcError)
    const missing = Response.json({ ok: false, error_code: 400, description: "Bad Request: STICKERSET_INVALID" }, { status: 400 })
    expect(await answering(missing).source.getStickerSet("Hot")).toBeUndefined()
  })

  test("downloads a file up to a size", async () => {
    const path = () => Response.json({ ok: true, result: { file_path: "stickers/file_1.tgs" } })
    const { source, urls } = answering(path(), new Response(new Uint8Array([1, 2, 3])))
    expect(await source.getFile("f1", 3)).toEqual(new Uint8Array([1, 2, 3]))
    expect(urls[1]).toBe("https://api.telegram.org/file/bot1:secret/stickers/file_1.tgs")
    await expect(answering(path(), new Response(new Uint8Array(4))).source.getFile("f1", 3)).rejects.toThrow("larger")
    const outside = Response.json({ ok: true, result: { file_path: "../../etc/passwd" } })
    await expect(answering(outside).source.getFile("f1", 3)).rejects.toThrow("path")
  })

  test("never puts the token in an error", async () => {
    const error = await answering(new Error("failed: https://api.telegram.org/bot1:secret/x")).source.getStickerSet("Hot").catch((thrown: Error) => thrown)
    expect(String((error as Error).stack)).not.toContain("secret")
  })

  test("needs a token", () => {
    expect(TelegramBotStickerSource.fromEnvironment({ TELEGRAM_TOKEN: " " })).toBeUndefined()
    expect(TelegramBotStickerSource.fromEnvironment({ TELEGRAM_TOKEN: "1:a" })).toBeDefined()
  })
})
