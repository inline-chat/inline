import { describe, expect, it } from "vitest"

import { stickerPackDeepLink, stickerPackPageResponse } from "./stickerPackPage"

describe("sticker pack links", () => {
  it("opens the pack in the app", async () => {
    expect(stickerPackDeepLink("a-Zk_9x2LmQp")).toBe("in://stickers/a-Zk_9x2LmQp")
    const response = stickerPackPageResponse("a-Zk_9x2LmQp")
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('href="in://stickers/a-Zk_9x2LmQp"')
  })

  it.each(["", "abc", "a/../b1", 'x"><script>', "a".repeat(81)])("refuses %s", async (slug) => {
    const response = stickerPackPageResponse(slug)
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain("in://")
  })

  it("answers a HEAD request without a body", async () => {
    expect(await stickerPackPageResponse("a-Zk_9x2LmQp", false).text()).toBe("")
  })
})
