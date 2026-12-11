import { describe, expect, it, spyOn } from "bun:test"
import { useLiveHttpApp } from "./liveHttpApp"
import { setupTestLifecycle, testUtils } from "./setup"
import { OauthModel } from "@in/server/db/models/oauth"
import { Encryption2 } from "@in/server/modules/encryption/encryption2"
import { sha256Base64Url, sha256Hex } from "@inline-chat/oauth-core"
import { db } from "@in/server/db"
import { oauthAuthRequests, oauthAuthCodes, oauthGrants, oauthRefreshTokens, users } from "@in/server/db/schema"
import { eq, inArray } from "drizzle-orm"
import { authRequestCookieName } from "@in/server/modules/oauth/authRequestCookie"
import { oauthConfig } from "@in/server/modules/oauth/config"
import {
  hostedLoginChooser,
  hostedLoginVerificationForm,
} from "@in/server/modules/auth/hostedLogin/httpHandlers"

const app = useLiveHttpApp()

function extractSetCookieValue(setCookie: string | null): string {
  if (!setCookie) throw new Error("missing set-cookie")
  return setCookie.split(";", 1)[0]!
}

function extractHidden(html: string, name: string): string {
  const regex = new RegExp(`name=\\"${name}\\" value=\\"([^\\"]+)\\"`)
  const match = html.match(regex)
  if (!match) throw new Error(`missing hidden input: ${name}`)
  return match[1]!
}

describe("OAuth controller", () => {
  setupTestLifecycle()

  async function consentFixture() {
    const nowMs = Date.now()
    const user = await testUtils.createUser(`consent-${crypto.randomUUID()}@example.com`)
    await db.update(users).set({ firstName: "Test", username: `test-${crypto.randomUUID()}` }).where(eq(users.id, user.id))
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(), redirectUris: ["https://example.com/callback"], clientName: "consent-test", nowMs,
    })
    const request = await OauthModel.createAuthRequest({
      id: crypto.randomUUID(), clientId: client.clientId, redirectUri: "https://example.com/callback",
      state: "state", scope: "messages:read", resource: "https://mcp.inline.chat",
      codeChallenge: await sha256Base64Url("test-verifier"), csrfToken: "test-csrf", deviceId: crypto.randomUUID(),
      nowMs, expiresAtMs: nowMs + 60_000,
    })
    const { token } = await testUtils.createSessionForUser(user.id)
    await OauthModel.setAuthRequestInlineSession({
      id: request.id,
      inlineUserId: user.id,
      inlineTokenEncrypted: Encryption2.encrypt(Buffer.from(token, "utf8")),
      authMethod: "email",
    })
    const submit = () => app.handle(new Request("http://localhost/oauth/authorize/consent", {
      method: "POST",
      headers: { cookie: `${authRequestCookieName(oauthConfig())}=${request.id}` },
      body: new URLSearchParams({ csrf: request.csrfToken, allow_dms: "1" }),
    }))
    return { request, client, submit }
  }

  it("preserves hosted backing credentials through continuation and consent", async () => {
    const { request, submit } = await consentFixture()
    const before = await OauthModel.getAuthRequest(request.id, Date.now())
    const response = await app.handle(new Request("http://localhost/oauth/authorize/continue", {
      headers: { cookie: `${authRequestCookieName(oauthConfig())}=${request.id}` },
    }))
    expect(response.status).toBe(200)
    const after = await OauthModel.getAuthRequest(request.id, Date.now())
    expect(after?.inlineTokenEncrypted).toEqual(before?.inlineTokenEncrypted)
    expect((await submit()).status).toBe(302)
  })

  it("rejects consent without backing credentials and preserves the request", async () => {
    const { request, client, submit } = await consentFixture()
    await db.update(oauthAuthRequests).set({ inlineTokenEncrypted: null })
      .where(eq(oauthAuthRequests.id, request.id))
    expect((await submit()).status).toBe(400)
    expect(await db.select().from(oauthGrants).where(eq(oauthGrants.clientId, client.clientId))).toHaveLength(0)
    expect(await db.select().from(oauthAuthCodes).where(eq(oauthAuthCodes.clientId, client.clientId))).toHaveLength(0)
    expect(await OauthModel.getAuthRequest(request.id, Date.now())).not.toBeNull()
  })

  it("issues only one grant and code for concurrent consent submissions", async () => {
    const { request, client, submit } = await consentFixture()
    const responses = await Promise.all([submit(), submit()])
    expect(responses.map((response) => response.status).sort()).toEqual([302, 400])
    expect(await db.select().from(oauthGrants).where(eq(oauthGrants.clientId, client.clientId))).toHaveLength(1)
    expect(await db.select().from(oauthAuthCodes).where(eq(oauthAuthCodes.clientId, client.clientId))).toHaveLength(1)
    expect(await OauthModel.getAuthRequest(request.id, Date.now())).toBeNull()
  })

  it("rolls back consent consumption and the grant when code issuance fails", async () => {
    const { request, client, submit } = await consentFixture()
    const issueCode = spyOn(OauthModel, "createAuthCode").mockRejectedValueOnce(new Error("injected issuance failure"))
    try {
      expect((await submit()).status).toBe(500)
    } finally {
      issueCode.mockRestore()
    }
    expect(await OauthModel.getAuthRequest(request.id, Date.now())).not.toBeNull()
    expect(await db.select().from(oauthGrants).where(eq(oauthGrants.clientId, client.clientId))).toHaveLength(0)
    expect((await submit()).status).toBe(302)
  })

  it("cleans expired OAuth rows with typed timestamp predicates", async () => {
    const nowMs = Date.now()
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(),
      redirectUris: ["https://example.com/callback"],
      clientName: "cleanup-client",
      nowMs,
    })
    const expiredId = crypto.randomUUID()
    const liveId = crypto.randomUUID()

    for (const [id, expiresAtMs] of [
      [expiredId, nowMs - 1_000],
      [liveId, nowMs + 60_000],
    ] as const) {
      await OauthModel.createAuthRequest({
        id,
        clientId: client.clientId,
        redirectUri: "https://example.com/callback",
        state: `state-${id}`,
        scope: "messages:read",
        resource: "https://mcp.inline.chat",
        codeChallenge: `challenge-${id}`,
        csrfToken: `csrf-${id}`,
        deviceId: `device-${id}`,
        nowMs,
        expiresAtMs,
      })
    }

    await expect(OauthModel.cleanupExpired(nowMs)).resolves.toBeUndefined()

    const remaining = await db
      .select({ id: oauthAuthRequests.id })
      .from(oauthAuthRequests)
      .where(inArray(oauthAuthRequests.id, [expiredId, liveId]))
    expect(remaining).toEqual([{ id: liveId }])
  })

  it("renders the hosted login chooser without stranding a second user agent", async () => {
    const registerRes = await app.handle(
      new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://example.com/callback"] }),
      }),
    )

    expect(registerRes.status).toBe(201)
    const registerBody = await registerRes.json()
    const clientId = String(registerBody.client_id)

    const verifier = "oauth-verifier"
    const challenge = await sha256Base64Url(verifier)

    const authorizeUrl = new URL("http://localhost/oauth/authorize")
    authorizeUrl.searchParams.set("response_type", "code")
    authorizeUrl.searchParams.set("client_id", clientId)
    authorizeUrl.searchParams.set("redirect_uri", "https://example.com/callback")
    authorizeUrl.searchParams.set("state", "state-1")
    authorizeUrl.searchParams.set("scope", "messages:read spaces:read offline_access")
    authorizeUrl.searchParams.set("resource", "https://mcp.inline.chat/mcp/v2")
    authorizeUrl.searchParams.set("code_challenge", challenge)
    authorizeUrl.searchParams.set("code_challenge_method", "S256")

    const authorizeRes = await app.handle(new Request(authorizeUrl.toString(), { method: "GET" }))
    expect(authorizeRes.status).toBe(303)
    const oauthCookie = extractSetCookieValue(authorizeRes.headers.get("set-cookie"))
    const authRequestId = oauthCookie.split("=", 2)[1]!
    expect((await OauthModel.getAuthRequest(authRequestId, Date.now()))?.resource).toBe("https://mcp.inline.chat")
    expect(authorizeRes.headers.get("set-cookie")).toContain("Path=/;")
    const location = authorizeRes.headers.get("location")
    expect(location).toContain("/v1/auth/login?capability=")

    // Link resolvers and security preflights may visit the URL without sharing
    // their cookies with the user's browser. The pending capability must remain
    // sufficient for the real browser to establish its own session.
    const preflightRes = await app.handle(new Request(location!))
    expect(preflightRes.status).toBe(200)

    const establishRes = await app.handle(new Request(location!, { headers: { cookie: oauthCookie } }))
    expect(establishRes.status).toBe(200)
    expect(establishRes.headers.get("referrer-policy")).toBe("no-referrer")
    const hostedCookies = establishRes.headers.getSetCookie().map(extractSetCookieValue)
    expect(hostedCookies).toHaveLength(3)
    expect(hostedCookies).toContain(oauthCookie)
    const cookie = [oauthCookie, ...hostedCookies].join("; ")

    const chooserHtml = await establishRes.text()
    expect(chooserHtml).toContain('href="/v1/auth/login?method=email"')
    expect(chooserHtml).toContain('href="/v1/auth/login?method=phone"')
    expect(chooserHtml).toContain("provider=google&amp;purpose=hosted_login")
    expect(chooserHtml).toContain("provider=apple&amp;purpose=hosted_login")
    expect(chooserHtml.match(/<a class="button" href=/g)).toHaveLength(4)
    expect(chooserHtml).not.toContain("Confirm that this code matches")
    expect(chooserHtml).not.toContain("CLI code")
    expect(chooserHtml).not.toContain('name="email"')
    expect(chooserHtml).not.toContain('name="phone_number"')
    expect(chooserHtml).not.toContain('name="invite_code"')
    expect(chooserHtml).not.toContain("<script")

    const chooserRes = await app.handle(new Request("http://localhost/v1/auth/login", { headers: { cookie } }))
    expect(chooserRes.status).toBe(200)

    const emailRes = await app.handle(new Request("http://localhost/v1/auth/login?method=email", {
      headers: { cookie },
    }))
    expect(emailRes.status).toBe(200)
    const emailHtml = await emailRes.text()
    expect(extractHidden(emailHtml, "csrf").length).toBeGreaterThan(20)
    expect(emailHtml).toContain('action="/v1/auth/login/send-email-code"')
    expect(emailHtml).toContain('name="email"')
    expect(emailHtml).not.toContain('name="phone_number"')
    expect(emailHtml).not.toContain("CLI code")
    expect(emailHtml).not.toContain('name="invite_code"')

    const phoneRes = await app.handle(new Request("http://localhost/v1/auth/login?method=phone", {
      headers: { cookie },
    }))
    expect(phoneRes.status).toBe(200)
    const phoneHtml = await phoneRes.text()
    expect(extractHidden(phoneHtml, "csrf").length).toBeGreaterThan(20)
    expect(phoneHtml).toContain('action="/v1/auth/login/send-sms-code"')
    expect(phoneHtml).toContain('name="phone_number"')
    expect(phoneHtml).not.toContain('name="email"')
    expect(phoneHtml).not.toContain("CLI code")
    expect(phoneHtml).not.toContain('name="invite_code"')
  })

  it("never shows the CLI code in the browser and names who is asking", async () => {
    const oauthChooserHtml = await hostedLoginChooser("oauth_authorization", {
      kind: "verified-app", label: "ChatGPT", detail: "chatgpt.com",
    }).text()
    expect(oauthChooserHtml).toContain("Sign in to connect ChatGPT to your Inline account.")

    const cliChooserHtml = await hostedLoginChooser("inline_protocol_key", {
      kind: "cli", label: "Inline CLI", detail: "Mo’s MacBook",
    }).text()
    expect(cliChooserHtml).toContain("Sign in to connect the Inline CLI to your account.")
    expect(cliChooserHtml).toContain("Mo’s MacBook")
    expect(cliChooserHtml).not.toContain("Confirm that this code matches")

    const oauthHtml = await hostedLoginVerificationForm(
      "oauth_authorization",
      "csrf-token",
      "email",
      "person@example.com",
    ).text()
    expect(oauthHtml).toContain("We sent a 6-digit code to <strong>person@example.com</strong>.")
    expect(oauthHtml).not.toContain('name="invite_code"')

    const cliHtml = await hostedLoginVerificationForm(
      "inline_protocol_key",
      "csrf-token",
      "email",
      "person@example.com",
    ).text()
    expect(cliHtml).not.toContain("CLI code")
    expect(cliHtml).toContain("<summary>Have an invite code?</summary>")
    expect(cliHtml).toContain('name="invite_code"')
  })

  it("issues two-hour access and one-year refresh tokens without requiring offline_access", async () => {
    const nowMs = Date.now()
    const user = await testUtils.createUser("oauth-token-user@example.com")
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(),
      redirectUris: ["https://example.com/callback"],
      clientName: "test",
      nowMs,
    })

    const grant = await OauthModel.createGrant({
      id: crypto.randomUUID(),
      clientId: client.clientId,
      inlineUserId: user.id,
      scope: "messages:read spaces:read",
      resource: "https://mcp.inline.chat",
      spaceIds: [1n, 2n],
      allowDms: true,
      allowHomeThreads: true,
      inlineTokenEncrypted: Encryption2.encrypt(Buffer.from("1001:inline-session-token", "utf8")),
      nowMs,
    })

    const verifier = "verifier-123"
    const challenge = await sha256Base64Url(verifier)
    const authCode = "mcp_ac_test-code"

    await OauthModel.createAuthCode({
      code: authCode,
      grantId: grant.id,
      clientId: client.clientId,
      redirectUri: "https://example.com/callback",
      codeChallenge: challenge,
      nowMs,
      expiresAtMs: nowMs + 5 * 60_000,
    })

    const tokenForm = new FormData()
    tokenForm.set("grant_type", "authorization_code")
    tokenForm.set("code", authCode)
    tokenForm.set("client_id", client.clientId)
    tokenForm.set("redirect_uri", "https://example.com/callback")
    tokenForm.set("code_verifier", verifier)
    tokenForm.set("resource", "https://mcp.inline.chat/mcp/v2")

    const tokenRes = await app.handle(new Request("http://localhost/oauth/token", { method: "POST", body: tokenForm }))
    expect(tokenRes.status).toBe(200)

    const tokenBody = await tokenRes.json()
    expect(typeof tokenBody.access_token).toBe("string")
    expect(typeof tokenBody.refresh_token).toBe("string")
    expect(tokenBody.token_type).toBe("bearer")
    expect(tokenBody.expires_in).toBe(2 * 60 * 60)
    expect(tokenRes.headers.get("pragma")).toBe("no-cache")

    const accessHash = await sha256Hex(String(tokenBody.access_token))
    const refreshHash = await sha256Hex(String(tokenBody.refresh_token))

    const persistedAccess = await OauthModel.getAccessToken(accessHash, Date.now())
    const persistedRefresh = await OauthModel.getRefreshToken(refreshHash, Date.now())

    expect(persistedAccess?.grantId).toBe(grant.id)
    expect(persistedRefresh?.grantId).toBe(grant.id)
    expect(persistedAccess && persistedAccess.expiresAtMs - persistedAccess.createdAtMs).toBe(2 * 60 * 60_000)
    expect(persistedRefresh && persistedRefresh.expiresAtMs - persistedRefresh.createdAtMs).toBe(365 * 24 * 60 * 60_000)
  })

  it("requires matching client_id for refresh_token grants", async () => {
    const nowMs = Date.now()
    const user = await testUtils.createUser("oauth-refresh-user@example.com")
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(),
      redirectUris: ["https://example.com/callback"],
      clientName: "refresh-client",
      nowMs,
    })
    const otherClient = await OauthModel.createClient({
      clientId: crypto.randomUUID(),
      redirectUris: ["https://example.com/callback"],
      clientName: "other-client",
      nowMs,
    })

    const grant = await OauthModel.createGrant({
      id: crypto.randomUUID(),
      clientId: client.clientId,
      inlineUserId: user.id,
      scope: "messages:read spaces:read offline_access",
      resource: "https://mcp.inline.chat",
      spaceIds: [1n],
      allowDms: false,
      allowHomeThreads: false,
      inlineTokenEncrypted: Encryption2.encrypt(Buffer.from("1003:inline-session-token", "utf8")),
      nowMs,
    })

    const refreshToken = "mcp_rt_client_binding_test"
    await OauthModel.createRefreshToken({
      tokenHash: await sha256Hex(refreshToken),
      grantId: grant.id,
      nowMs,
      expiresAtMs: nowMs + 60_000,
    })

    const missingClientIdForm = new FormData()
    missingClientIdForm.set("grant_type", "refresh_token")
    missingClientIdForm.set("refresh_token", refreshToken)
    const missingClientIdRes = await app.handle(
      new Request("http://localhost/oauth/token", { method: "POST", body: missingClientIdForm }),
    )
    expect(missingClientIdRes.status).toBe(400)
    expect((await missingClientIdRes.json()).error).toBe("missing_client_id")

    const wrongClientIdForm = new FormData()
    wrongClientIdForm.set("grant_type", "refresh_token")
    wrongClientIdForm.set("refresh_token", refreshToken)
    wrongClientIdForm.set("client_id", otherClient.clientId)
    const wrongClientIdRes = await app.handle(
      new Request("http://localhost/oauth/token", { method: "POST", body: wrongClientIdForm }),
    )
    expect(wrongClientIdRes.status).toBe(400)
    expect((await wrongClientIdRes.json()).error).toBe("invalid_grant")

    const refreshRequest = () => {
      const form = new FormData()
      form.set("grant_type", "refresh_token")
      form.set("refresh_token", refreshToken)
      form.set("client_id", client.clientId)
      form.set("resource", "https://mcp.inline.chat/mcp/v2")
      return app.handle(new Request("http://localhost/oauth/token", { method: "POST", body: form }))
    }
    // Two processes sharing one credential refresh at once: both succeed, and
    // whichever result the client keeps can still refresh.
    const refreshResponses = await Promise.all([refreshRequest(), refreshRequest()])
    expect(refreshResponses.map((response) => response.status)).toEqual([200, 200])
    const bodies = await Promise.all(refreshResponses.map((response) => response.json()))
    for (const body of bodies) {
      expect(typeof body.access_token).toBe("string")
      expect(typeof body.refresh_token).toBe("string")
      expect(body.token_type).toBe("bearer")
    }
    const live = await Promise.all(
      bodies.map(async (body) => OauthModel.getRefreshToken(await sha256Hex(String(body.refresh_token)), Date.now())),
    )
    expect(live.filter((token) => token != null)).toHaveLength(1)
    const superseded = bodies[live.findIndex((token) => token == null)]!
    expect((await refreshWith(client.clientId, String(superseded.refresh_token))).status).toBe(200)
  })

  async function refreshGrantFixture(label: string) {
    const nowMs = Date.now()
    const user = await testUtils.createUser(`oauth-${label}-${crypto.randomUUID()}@example.com`)
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(),
      redirectUris: ["https://example.com/callback"],
      clientName: label,
      nowMs,
    })
    const grant = await OauthModel.createGrant({
      id: crypto.randomUUID(),
      clientId: client.clientId,
      inlineUserId: user.id,
      scope: "messages:read",
      resource: "https://mcp.inline.chat",
      spaceIds: [1n],
      allowDms: false,
      allowHomeThreads: false,
      inlineTokenEncrypted: Encryption2.encrypt(Buffer.from("1004:inline-session-token", "utf8")),
      nowMs,
    })
    const refreshToken = `mcp_rt_${label}_${crypto.randomUUID()}`
    await OauthModel.createRefreshToken({
      tokenHash: await sha256Hex(refreshToken),
      grantId: grant.id,
      nowMs,
      expiresAtMs: nowMs + 60 * 60_000,
    })
    return { client, grant, refreshToken }
  }

  function refreshWith(clientId: string, refreshToken: string): Promise<Response> {
    const form = new FormData()
    form.set("grant_type", "refresh_token")
    form.set("refresh_token", refreshToken)
    form.set("client_id", clientId)
    form.set("resource", "https://mcp.inline.chat/mcp/v2")
    return app.handle(new Request("http://localhost/oauth/token", { method: "POST", body: form }))
  }

  async function refreshedToken(response: Response): Promise<string> {
    expect(response.status).toBe(200)
    return String((await response.json()).refresh_token)
  }

  it("keeps a rotated refresh token usable until its replacement is used", async () => {
    const { client, grant, refreshToken: rt0 } = await refreshGrantFixture("grace")

    const rt1 = await refreshedToken(await refreshWith(client.clientId, rt0))
    // The client lost that response and retries with the token it still has.
    const rt2 = await refreshedToken(await refreshWith(client.clientId, rt0))
    expect(await OauthModel.getRefreshToken(await sha256Hex(rt1), Date.now())).toBeNull()

    // Using rt2 ends the grace of every token before it.
    const rt3 = await refreshedToken(await refreshWith(client.clientId, rt2))
    for (const stale of [rt0, rt1]) {
      const res = await refreshWith(client.clientId, stale)
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe("invalid_grant")
    }

    // rt2 itself stays usable until rt3 is used; then it is dead too.
    const rt4 = await refreshedToken(await refreshWith(client.clientId, rt3))
    const late = await refreshWith(client.clientId, rt2)
    expect(late.status).toBe(400)
    expect((await late.json()).error).toBe("invalid_grant")
    expect((await OauthModel.getGrant(grant.id))?.revokedAtMs).toBeNull()
    expect(await OauthModel.getRefreshToken(await sha256Hex(rt4), Date.now())).not.toBeNull()
  })

  it("ends refresh grace a few minutes after rotation even if the replacement is unused", async () => {
    const { client, grant, refreshToken: rt0 } = await refreshGrantFixture("grace-window")
    const rt1 = await refreshedToken(await refreshWith(client.clientId, rt0))

    // An idle client never used rt1; rt0 was rotated just past the grace window.
    const graceMs = oauthConfig().refreshTokenGraceMs
    await db
      .update(oauthRefreshTokens)
      .set({ revokedAt: new Date(Date.now() - graceMs - 1_000) })
      .where(eq(oauthRefreshTokens.tokenHash, await sha256Hex(rt0)))

    const stale = await refreshWith(client.clientId, rt0)
    expect(stale.status).toBe(400)
    expect((await stale.json()).error).toBe("invalid_grant")

    // The model refuses it too, and the live token and grant are untouched.
    const nowMs = Date.now()
    expect(
      await OauthModel.rotateRefreshToken({
        currentTokenHash: await sha256Hex(rt0),
        replacementTokenHash: await sha256Hex(`mcp_rt_${crypto.randomUUID()}`),
        grantId: grant.id,
        nowMs,
        graceMs,
        accessTokenHash: await sha256Hex(`mcp_at_${crypto.randomUUID()}`),
        accessTokenExpiresAtMs: nowMs + 60_000,
        refreshTokenExpiresAtMs: nowMs + 60_000,
      }),
    ).toBe(false)
    expect(await OauthModel.getRefreshToken(await sha256Hex(rt1), Date.now())).not.toBeNull()
    expect((await OauthModel.getGrant(grant.id))?.revokedAtMs).toBeNull()
    expect((await refreshWith(client.clientId, rt1)).status).toBe(200)
  })

  it("does not rotate a refresh token whose grant was revoked after lookup", async () => {
    const { grant, refreshToken } = await refreshGrantFixture("grant-race")
    const nowMs = Date.now()
    // The handler already found the grant live; the revoke lands before rotation.
    await OauthModel.revokeGrant(grant.id, nowMs)
    const replacementHash = await sha256Hex(`mcp_rt_${crypto.randomUUID()}`)
    expect(
      await OauthModel.rotateRefreshToken({
        currentTokenHash: await sha256Hex(refreshToken),
        replacementTokenHash: replacementHash,
        grantId: grant.id,
        nowMs,
        graceMs: oauthConfig().refreshTokenGraceMs,
        accessTokenHash: await sha256Hex(`mcp_at_${crypto.randomUUID()}`),
        accessTokenExpiresAtMs: nowMs + 60_000,
        refreshTokenExpiresAtMs: nowMs + 60_000,
      }),
    ).toBe(false)
    expect(await OauthModel.getRefreshToken(replacementHash, Date.now())).toBeNull()
  })

  it("does not apply refresh grace to a revoked grant", async () => {
    const { client, refreshToken: rt0 } = await refreshGrantFixture("grace-revoked")
    const rt1 = await refreshedToken(await refreshWith(client.clientId, rt0))

    const form = new FormData()
    form.set("token", rt1)
    expect((await app.handle(new Request("http://localhost/oauth/revoke", { method: "POST", body: form }))).status).toBe(200)

    for (const token of [rt0, rt1]) {
      const res = await refreshWith(client.clientId, token)
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe("invalid_grant")
    }
  })

  it("rate limits refreshes per grant rather than per client IP", async () => {
    const limit = oauthConfig().endpointRateLimits.tokenRefreshPerGrant.max
    const busy = await refreshGrantFixture("limit-busy")
    const other = await refreshGrantFixture("limit-other")

    let token = busy.refreshToken
    for (let i = 0; i < limit; i++) {
      token = await refreshedToken(await refreshWith(busy.client.clientId, token))
    }
    const limited = await refreshWith(busy.client.clientId, token)
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).not.toBeNull()

    // Another grant behind the same IP is unaffected.
    expect((await refreshWith(other.client.clientId, other.refreshToken)).status).toBe(200)
  })

  it("rejects introspection without shared secret header", async () => {
    const form = new FormData()
    form.set("token", "mcp_at_test_token")

    const res = await app.handle(new Request("http://localhost/oauth/introspect", { method: "POST", body: form }))
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe("unauthorized")
  })

  it("revokes grants and refresh tokens from revoke endpoint", async () => {
    const nowMs = Date.now()
    const user = await testUtils.createUser("oauth-revoke-user@example.com")
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(),
      redirectUris: ["https://example.com/callback"],
      clientName: "test",
      nowMs,
    })

    const grant = await OauthModel.createGrant({
      id: crypto.randomUUID(),
      clientId: client.clientId,
      inlineUserId: user.id,
      scope: "messages:read spaces:read offline_access",
      resource: "https://mcp.inline.chat",
      spaceIds: [1n],
      allowDms: false,
      allowHomeThreads: false,
      inlineTokenEncrypted: Encryption2.encrypt(Buffer.from("1002:inline-session-token", "utf8")),
      nowMs,
    })

    const refreshToken = "mcp_rt_revoke_test"
    await OauthModel.createRefreshToken({
      tokenHash: await sha256Hex(refreshToken),
      grantId: grant.id,
      nowMs,
      expiresAtMs: nowMs + 60_000,
    })

    const form = new FormData()
    form.set("token", refreshToken)

    const revokeRes = await app.handle(new Request("http://localhost/oauth/revoke", { method: "POST", body: form }))
    expect(revokeRes.status).toBe(200)

    const revokedGrant = await OauthModel.getGrant(grant.id)
    expect(revokedGrant?.revokedAtMs).not.toBeNull()

    const revokedRefresh = await OauthModel.getRefreshToken(await sha256Hex(refreshToken), Date.now())
    expect(revokedRefresh).toBeNull()
  })
})
