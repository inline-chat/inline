import { describe, expect, test } from "bun:test"
import { appProviderCallbackUrl, supportedWebReturnUrl, WEB_PROVIDER_RETURN_URLS } from "./service"

describe("where a provider sign-in hands back to", () => {
  test("the web app and its alpha channel, exactly", () => {
    expect(WEB_PROVIDER_RETURN_URLS).toContain("https://app.inline.chat/")
    expect(WEB_PROVIDER_RETURN_URLS).toContain("https://alpha.inline.chat/")
    expect(supportedWebReturnUrl("https://app.inline.chat/")).toBe(true)
    expect(supportedWebReturnUrl("https://app.inline.chat")).toBe(false)
    expect(supportedWebReturnUrl(null)).toBe(false)
  })

  test("a web return keeps its origin and gains the hand-off parameters", () => {
    for (const origin of ["https://app.inline.chat", "https://alpha.inline.chat"]) {
      const callback = appProviderCallbackUrl(`${origin}/`)
      callback.searchParams.set("ticket", "t")
      callback.searchParams.set("code_challenge", "c")
      expect(callback.toString()).toBe(`${origin}/?ticket=t&code_challenge=c`)
    }
  })

  test("a native app still returns to its URL scheme", () => {
    const callback = appProviderCallbackUrl("inline")
    callback.searchParams.set("error", "cancelled")
    expect(callback.toString()).toBe("inline://auth/provider?error=cancelled")
  })
})
