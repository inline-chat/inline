import { describe, expect, it } from "vitest"

import { androidAssetLinks, appleAppSiteAssociation, chatShortcutDeepLink, chatShortcutResponse } from "./chatShortcut"

describe("appleAppSiteAssociation", () => {
  it("claims chat, space and invite links for the production iOS app", () => {
    expect(appleAppSiteAssociation.applinks.details).toEqual([
      {
        appIDs: ["2487AN8AL4.chat.inline.InlineIOS"],
        components: [{ "/": "/c/?*" }, { "/": "/s/?*" }, { "/": "/invite/?*" }],
      },
    ])
  })
})

describe("androidAssetLinks", () => {
  it("names each app once, with fingerprints as Android writes them", () => {
    const names = androidAssetLinks.map((it) => it.target.package_name)
    expect(new Set(names).size).toBe(names.length)
    for (const { relation, target } of androidAssetLinks) {
      expect(relation).toEqual(["delegate_permission/common.handle_all_urls"])
      expect(target.namespace).toBe("android_app")
      expect(target.sha256_cert_fingerprints.length).toBeGreaterThan(0)
      for (const it of target.sha256_cert_fingerprints) expect(it).toMatch(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    }
  })
})

describe("chatShortcutDeepLink", () => {
  it("builds a deep link without adding thread metadata", () => {
    expect(chatShortcutDeepLink("123456")).toBe("in://chat/123456")
  })

  it("accepts the largest signed 64-bit chat id", () => {
    expect(chatShortcutDeepLink("9223372036854775807")).toBe(
      "in://chat/9223372036854775807",
    )
  })

  it.each([
    "",
    "0",
    "-1",
    "12.3",
    "chat-12",
    "9223372036854775808",
    "99999999999999999999999999999999999999999999999999",
  ])(
    "rejects invalid chat id %s",
    (chatId) => {
      expect(chatShortcutDeepLink(chatId)).toBeNull()
    },
  )
})

describe("chatShortcutResponse", () => {
  it("returns only a private deep-link shortcut", async () => {
    const response = chatShortcutResponse("123456")

    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    expect(response.headers.get("x-robots-tag")).toContain("noindex")
    const body = await response.text()
    expect(body).toContain('content="0;url=in://chat/123456"')
    expect(body).toContain('href="in://chat/123456"')
    expect(body).toContain('href="/docs/downloads"')
    expect(body).not.toContain("app.inline.chat")
    expect(body.match(/123456/g)).toHaveLength(2)
  })

  it("returns an empty 404 for an invalid id", async () => {
    const response = chatShortcutResponse("not-a-chat")

    expect(response.status).toBe(404)
    expect(await response.text()).toBe("")
  })

  it("omits the body for HEAD requests", async () => {
    const response = chatShortcutResponse("123456", false)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("")
  })
})
