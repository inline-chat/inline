import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Method, type ClientMessage } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { superadminUsers } from "@in/server/db/schema"
import { handler as createPrivateChat } from "@in/server/methods/createPrivateChat"
import { getOrCreateUserByEmailForSignup } from "@in/server/modules/auth/signupInvites"
import { recordAIUsage } from "@in/server/libs/aiUsage"
import * as abuseAlerts from "@in/server/modules/monitoring/abuseAlerts"
import type { AbuseSignal } from "@in/server/modules/monitoring/abuseAlerts.config"
import { InMemoryRateLimiter } from "@in/server/modules/oauth/rateLimiter"
import { handleMessage } from "@in/server/realtime/message"
import { useLiveHttpApp } from "../liveHttpApp"
import { setupTestLifecycle, testUtils } from "../setup"

/** Each place that refuses or allows something silently has to report it. */
describe("abuse alert hooks", () => {
  setupTestLifecycle()
  const app = useLiveHttpApp()
  const remoteAddress = "203.0.113.7"
  let signal: ReturnType<typeof spyOn<typeof abuseAlerts, "recordAbuseSignal">>
  let invalidToken: ReturnType<typeof spyOn<typeof abuseAlerts, "recordInvalidToken">>
  let limitHit: ReturnType<typeof spyOn<typeof abuseAlerts, "recordLimitHit">>
  let refused: ReturnType<typeof spyOn<typeof abuseAlerts, "recordRefusedResponse">>

  beforeEach(() => {
    signal = spyOn(abuseAlerts, "recordAbuseSignal")
    invalidToken = spyOn(abuseAlerts, "recordInvalidToken")
    limitHit = spyOn(abuseAlerts, "recordLimitHit")
    refused = spyOn(abuseAlerts, "recordRefusedResponse")
  })
  afterEach(() => {
    signal.mockRestore()
    invalidToken.mockRestore()
    limitHit.mockRestore()
    refused.mockRestore()
  })

  const signals = (name: AbuseSignal) => signal.mock.calls.filter(([kind]) => kind === name)
  const adminPost = (path: string, body: Record<string, string>) =>
    app.handle(new Request(`http://localhost/admin/auth/${path}`, {
      method: "POST",
      headers: { origin: "http://localhost:5174", "user-agent": "abuse-test", "content-type": "application/json" },
      body: JSON.stringify(body),
    }), { remoteAddress })

  test("every refused admin sign-in is reported, a good one is not", async () => {
    const email = "abuse-admin@example.com"
    await db.insert(superadminUsers).values({
      email, passwordHash: await Bun.password.hash("right-password"), passwordSetAt: new Date(),
    })
    const attempt = async (path: string, body: Record<string, string>) => {
      refused.mockClear()
      signal.mockClear()
      const { status } = await adminPost(path, body)
      const seen = refused.mock.calls.filter(([, code]) => code >= 400)
      // The answer itself reports a refusal; a code request answers 200, so it reports on its own.
      return { status, refused: seen, reported: signals("adminSignIn").length }
    }

    for (const [path, body, status] of [
      ["login", { email, password: "wrong-password" }, 401],
      ["login", { email: "stranger@example.com", password: "wrong-password" }, 401],
      ["login", { email: "not an email", password: "x" }, 400],
      ["verify-email-code", { email, code: "123456" }, 401],
    ] as const) {
      expect(await attempt(path, body)).toMatchObject({
        status, refused: [[`/admin/auth/${path}`, status, remoteAddress]],
      })
    }
    // Not even the fields we ask for, as in a script that guesses at the form.
    const malformed = await attempt("login", { nothing: "useful" })
    expect(malformed.status).toBeGreaterThanOrEqual(400)
    expect(malformed.refused).toHaveLength(1)

    expect(await attempt("send-email-code", { email: "stranger@example.com" })).toEqual({ status: 200, refused: [], reported: 1 })
    expect(await attempt("send-email-code", { email })).toEqual({ status: 200, refused: [], reported: 1 })
    expect(await attempt("login", { email, password: "right-password" })).toEqual({ status: 200, refused: [], reported: 0 })
  })

  test("an AI call is reported with what it cost", () => {
    recordAIUsage({ feature: "voice_message_transcription", model: "gpt-transcribe", audioSeconds: 600 })
    expect(signals("aiSpend")).toEqual([["aiSpend", { amount: 0.045, what: "voice_message_transcription" }]])
  })

  test("an unknown bot token is reported with the caller's address", async () => {
    const response = await app.handle(new Request("http://localhost/bot/getMe", {
      headers: { authorization: "Bearer 1:not-a-real-token" },
    }), { remoteAddress })
    expect(response.status).toBe(401)
    expect(invalidToken).toHaveBeenCalledTimes(1)
    expect(invalidToken.mock.calls[0]![0]).toMatchObject({ failure: "invalid_auth" })
    expect(invalidToken.mock.calls[0]![1]).toBe(remoteAddress)
  })

  test("looking people up without signing in is reported", async () => {
    const message = {
      id: 1n, seq: 1,
      body: { oneofKind: "rpcCall", rpcCall: {
        method: Method.GET_USERS, input: { oneofKind: "getUsers", getUsers: { userIds: [1n] } },
      } },
    } as ClientMessage
    await handleMessage(message, {
      connectionId: "abuse-signed-out",
      ws: { id: "abuse-signed-out", close() {}, raw: { sendBinary: (bytes) => bytes.length } },
      requestMetadata: { ip: remoteAddress },
    })
    expect(signals("signedOutLookup")).toEqual([["signedOutLookup", { ip: remoteAddress }]])
  })

  test("only a new direct chat and a new account count", async () => {
    const me = await testUtils.createUser("abuse-me@example.com")
    const peer = await testUtils.createUser("abuse-peer@example.com")
    const context = { currentUserId: me.id, currentSessionId: 0, ip: remoteAddress }
    await createPrivateChat({ userId: String(peer.id) }, context)
    await createPrivateChat({ userId: String(peer.id) }, context)
    await createPrivateChat({ userId: String(me.id) }, context)
    expect(signals("newDirectMessages")).toEqual([["newDirectMessages", { userId: me.id }]])

    const { user } = await getOrCreateUserByEmailForSignup("abuse-new@example.com")
    await getOrCreateUserByEmailForSignup("abuse-new@example.com")
    expect(signals("newAccounts")).toEqual([["newAccounts", { userId: user.id }]])
  })

  test("a caller past a limit is reported with the limit's key", () => {
    const limiter = new InMemoryRateLimiter()
    const call = () => limiter.consume({ key: "translate:42", nowMs: 0, rule: { max: 1, windowMs: 1_000 } })
    call()
    expect(limitHit).not.toHaveBeenCalled()
    call()
    expect(limitHit.mock.calls).toEqual([["translate:42"]])
  })
})
