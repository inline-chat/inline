import { describe, expect, it } from "bun:test"
import { oauthConfig } from "./config"
import {
  handleProviderCallback,
  handleProviderContinueInvite,
  handleProviderRedeem,
  handleProviderStart,
  handleProviderVerifyEmailCode,
} from "./httpHandlers"
import { InMemoryRateLimiter } from "./rateLimiter"

describe("provider auth entry guards", () => {
  it("rejects oversized client metadata before creating an attempt", async () => {
    const url = new URL("http://inline.test/v1/auth/provider/start")
    url.searchParams.set("provider", "google")
    url.searchParams.set("purpose", "app")
    url.searchParams.set("device_name", "x".repeat(257))

    const response = await handleProviderStart(
      new Request(url),
      "203.0.113.10",
      new InMemoryRateLimiter(),
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toContain("Invalid sign-in request")
  })

  it("rate limits provider starts per client IP", async () => {
    const limiter = new InMemoryRateLimiter()
    const rule = oauthConfig().endpointRateLimits.providerStart
    const request = () => new Request(
      "http://inline.test/v1/auth/provider/start?provider=invalid&purpose=app",
    )

    for (let index = 0; index < rule.max; index += 1) {
      expect(
        (await handleProviderStart(request(), "203.0.113.11", limiter)).status,
      ).toBe(400)
    }

    const limited = await handleProviderStart(
      request(),
      "203.0.113.11",
      limiter,
    )
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)
  })

  it("rate limits provider callbacks per client IP", async () => {
    const limiter = new InMemoryRateLimiter()
    const rule = oauthConfig().endpointRateLimits.providerCallback
    const request = () => new Request("http://inline.test/v1/auth/provider/callback/google")

    for (let index = 0; index < rule.max; index += 1) {
      expect((await handleProviderCallback("google", request(), undefined, "203.0.113.12", limiter)).status)
        .toBe(400)
    }

    const limited = await handleProviderCallback("google", request(), undefined, "203.0.113.12", limiter)
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)
  })

  it("rate limits provider continuation and redemption before database work", async () => {
    const limiter = new InMemoryRateLimiter()
    const config = oauthConfig()
    const nowMs = Date.now()
    for (let index = 0; index < config.endpointRateLimits.providerContinueInvite.max; index += 1) {
      limiter.consume({
        key: "oauth:endpoint:provider-invite:203.0.113.13",
        nowMs,
        rule: config.endpointRateLimits.providerContinueInvite,
      })
    }
    for (let index = 0; index < config.endpointRateLimits.providerRedeem.max; index += 1) {
      limiter.consume({
        key: "oauth:endpoint:provider-redeem:203.0.113.13",
        nowMs,
        rule: config.endpointRateLimits.providerRedeem,
      })
    }
    for (let index = 0; index < config.endpointRateLimits.verifyEmailCode.max; index += 1) {
      limiter.consume({
        key: "oauth:endpoint:provider-verify-email:203.0.113.13",
        nowMs,
        rule: config.endpointRateLimits.verifyEmailCode,
      })
    }

    const invite = await handleProviderContinueInvite({}, "203.0.113.13", limiter)
    const redeem = await handleProviderRedeem({}, "203.0.113.13", limiter)
    const verify = await handleProviderVerifyEmailCode({}, "203.0.113.13", limiter)
    expect([invite.status, redeem.status, verify.status]).toEqual([429, 429, 429])
    expect(invite.headers.get("retry-after")).not.toBeNull()
    expect(redeem.headers.get("retry-after")).not.toBeNull()
    expect(verify.headers.get("retry-after")).not.toBeNull()
  })
})

describe("provider sign-in returns for the web app", () => {
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  const start = async (params: Record<string, string>) => {
    const url = new URL("http://inline.test/v1/auth/provider/start?provider=google&purpose=app")
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
    const response = await handleProviderStart(new Request(url), "203.0.113.20", new InMemoryRateLimiter())
    return { status: response.status, text: await response.text() }
  }
  const notAllowed = "This Inline app callback is not allowed."

  it.each(["https://app.inline.chat/", "https://alpha.inline.chat/"])(
    "lets %s past the callback check",
    async (returnTo) => {
      // Without a challenge the request stops at the next check, which proves the return was accepted.
      const response = await start({ client_type: "web", return_to: returnTo })
      expect(response.status).toBe(400)
      expect(response.text).toContain("not securely bound to the app")
      expect(response.text).not.toContain(notAllowed)
    },
  )

  it.each([
    ["a case change", "https://App.inline.chat/"],
    ["an upper-case scheme", "HTTPS://app.inline.chat/"],
    ["a missing slash", "https://app.inline.chat"],
    ["an extra path", "https://app.inline.chat/c/1"],
    ["an added query", "https://app.inline.chat/?next=https://evil.example"],
    ["a fragment", "https://app.inline.chat/#x"],
    ["a userinfo trick", "https://app.inline.chat@evil.example/"],
    ["a look-alike host", "https://app.inline.chat.evil.example/"],
    ["a port", "https://app.inline.chat:444/"],
    ["plain http", "http://app.inline.chat/"],
    ["a native scheme", "inline"],
  ])("rejects a return with %s", async (_, returnTo) => {
    const response = await start({ client_type: "web", return_to: returnTo, code_challenge: challenge })
    expect(response.status).toBe(400)
    expect(response.text).toContain(notAllowed)
  })

  it("reads only the parameter of the client's own kind", async () => {
    const webWithScheme = await start({ client_type: "web", callback_scheme: "inline", code_challenge: challenge })
    expect(webWithScheme.status).toBe(400)
    expect(webWithScheme.text).toContain(notAllowed)

    for (const clientType of ["ios", "macos"]) {
      const nativeWithReturn = await start({
        client_type: clientType,
        return_to: "https://app.inline.chat/",
        code_challenge: challenge,
      })
      expect(nativeWithReturn.status).toBe(400)
      expect(nativeWithReturn.text).toContain(notAllowed)
    }

    const unknownClient = await start({ client_type: "android", return_to: "https://app.inline.chat/", code_challenge: challenge })
    expect(unknownClient.status).toBe(400)
    expect(unknownClient.text).toContain(notAllowed)
  })
})
