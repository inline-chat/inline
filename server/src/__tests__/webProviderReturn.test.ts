import { describe, expect, it, spyOn } from "bun:test"
import { randomUUID } from "node:crypto"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { ProviderAuthModel } from "@in/server/db/models/providerAuth"
import { hashProviderSecret } from "@in/server/modules/auth/provider/service"
import { createAppCodeChallenge } from "@in/server/modules/auth/provider/appHandoff"
import { handleProviderCallback, handleProviderStart } from "@in/server/modules/oauth/httpHandlers"
import { InMemoryRateLimiter } from "@in/server/modules/oauth/rateLimiter"
import { setupTestLifecycle, testUtils } from "./setup"

// Provider config is read lazily once per process; configure test credentials before any sign-in starts.
const GOOGLE_CLIENT_ID = "web-return-test.apps.googleusercontent.com"
process.env["GOOGLE_AUTH_CLIENT_ID"] = GOOGLE_CLIENT_ID
process.env["GOOGLE_AUTH_CLIENT_SECRET"] = "web-return-test-secret"

const ISSUER = "https://accounts.google.com"
const TOKEN_URL = "https://oauth2.googleapis.com/token"
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs"
// One signing key for the file: the server caches the provider's key set per process.
const signingKey = generateKeyPair("RS256", { extractable: true })

/** The URL the hand-off page sends the browser to. */
function handOffUrl(html: string): URL {
  const literal = /window\.location\.assign\(("[^"]*")\)/.exec(html)?.[1]
  if (!literal) throw new Error("The page does not send the browser anywhere")
  return new URL(JSON.parse(literal) as string)
}

async function startWebSignIn(returnTo: string, limiter: InMemoryRateLimiter) {
  const challenge = createAppCodeChallenge(`verifier-${randomUUID()}-${randomUUID()}`)
  const url = new URL("http://localhost/v1/auth/provider/start?provider=google&purpose=app&client_type=web")
  url.searchParams.set("return_to", returnTo)
  url.searchParams.set("code_challenge", challenge)
  const start = await handleProviderStart(new Request(url), "203.0.113.40", limiter)
  expect(start.status).toBe(302)
  const providerUrl = new URL(start.headers.get("location")!)
  return {
    challenge,
    state: providerUrl.searchParams.get("state")!,
    nonce: providerUrl.searchParams.get("nonce")!,
  }
}

describe("provider sign-in from the web app", () => {
  setupTestLifecycle()

  it.each(["https://app.inline.chat/", "https://alpha.inline.chat/"])(
    "hands a ticket back to %s",
    async (returnTo) => {
      const user = await testUtils.createUser(`web-${randomUUID()}@gmail.com`)
      const subject = `google-subject-${randomUUID()}`
      await ProviderAuthModel.attachIdentity({
        provider: "google",
        subjectHash: hashProviderSecret(`google\0${subject}`),
        userId: user.id,
      })
      const limiter = new InMemoryRateLimiter()
      const { challenge, state, nonce } = await startWebSignIn(returnTo, limiter)

      // Only the provider's network endpoints are faked; claims and hand-off run for real.
      const { publicKey, privateKey } = await signingKey
      const jwk = { ...(await exportJWK(publicKey)), kid: "kid-web", alg: "RS256", use: "sig" }
      const idToken = await new SignJWT({ nonce, email: user.email, email_verified: true })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .setIssuer(ISSUER)
        .setAudience(GOOGLE_CLIENT_ID)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey)
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url === TOKEN_URL) {
          return Response.json({ access_token: "provider-access", token_type: "Bearer", expires_in: 3600, id_token: idToken })
        }
        if (url === JWKS_URL) return Response.json({ keys: [jwk] })
        return new Response("unexpected request in test", { status: 404 })
      }) as unknown as typeof fetch)

      let page: Response
      try {
        const callbackUrl = new URL("http://localhost/v1/auth/provider/callback/google")
        callbackUrl.searchParams.set("state", state)
        callbackUrl.searchParams.set("code", "provider-code")
        page = await handleProviderCallback("google", new Request(callbackUrl), undefined, "203.0.113.40", limiter)
      } finally {
        fetchSpy.mockRestore()
      }

      expect(page.status).toBe(200)
      const back = handOffUrl(await page.text())
      expect(`${back.origin}${back.pathname}`).toBe(returnTo)
      expect([...back.searchParams.keys()]).toEqual(["ticket", "code_challenge"])
      expect(back.searchParams.get("ticket")).toBeTruthy()
      expect(back.searchParams.get("code_challenge")).toBe(challenge)
    },
  )

  it("sends a cancelled sign-in back to the web app with the error", async () => {
    const limiter = new InMemoryRateLimiter()
    const { challenge, state } = await startWebSignIn("https://alpha.inline.chat/", limiter)

    const callbackUrl = new URL("http://localhost/v1/auth/provider/callback/google")
    callbackUrl.searchParams.set("state", state)
    callbackUrl.searchParams.set("error", "access_denied")
    const page = await handleProviderCallback("google", new Request(callbackUrl), undefined, "203.0.113.41", limiter)

    expect(page.status).toBe(400)
    const back = handOffUrl(await page.text())
    expect(back.toString()).toBe(`https://alpha.inline.chat/?error=cancelled&code_challenge=${challenge}`)
  })

  it("explains a sign-in link that is expired or already used", async () => {
    const callbackUrl = new URL("http://localhost/v1/auth/provider/callback/google")
    callbackUrl.searchParams.set("state", "no-such-attempt")
    callbackUrl.searchParams.set("code", "code")
    const page = await handleProviderCallback(
      "google", new Request(callbackUrl), undefined, "203.0.113.42", new InMemoryRateLimiter(),
    )

    expect(page.status).toBe(400)
    expect(await page.text()).toContain("This sign-in link is no longer active")
  })
})
