import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { setupTestLifecycle } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { OauthModel } from "@in/server/db/models/oauth"
import { loginTransactions } from "@in/server/db/schema"
import { handler as sendEmailCode } from "@in/server/methods/sendEmailCode"
import { requestingAppName } from "@in/server/modules/auth/clientType"
import { handleHostedLoginSendEmail } from "@in/server/modules/auth/hostedLogin/httpHandlers"
import { beginOAuthHostedLogin, issueHostedLoginCsrf } from "@in/server/modules/auth/hostedLogin/service"
import * as email from "@in/server/utils/email"

const WARNING = "Never share this code. Not you? Ignore this email."
const textOf = (html: string) => html.replace(/<[^>]*>/g, "\n")
const codeEmail = async (variables: Parameters<typeof email.CodeTemplate>[0]) => {
  const { html, text } = await email.CodeTemplate(variables)
  if (!html) throw new Error("The code email has no HTML")
  return { html, text }
}

describe("the code email", () => {
  test("names the app and warns, in gray and in plain text", async () => {
    const { html, text } = await codeEmail({
      code: "123456", firstName: "Mo", isExistingUser: true, requestedBy: "Inline for Mac",
    })
    for (const body of [text, textOf(html)]) {
      expect(body).toContain("Requested by Inline for Mac.")
      expect(body).toContain(WARNING)
      expect(body.indexOf("123456")).toBeLessThan(body.indexOf("Requested by"))
      expect(body.indexOf(WARNING)).toBeLessThan(body.lastIndexOf("Inline Team"))
    }
    expect(html.match(/#73737a/g)).toHaveLength(2)
  })

  test("only warns when the app is unknown", async () => {
    const { html, text } = await codeEmail({ code: "123456", firstName: undefined, isExistingUser: false })
    for (const body of [text, textOf(html)]) {
      expect(body).not.toContain("Requested by")
      expect(body).toContain(WARNING)
    }
  })

  test("takes the name from our own list, never from the caller", () => {
    expect(requestingAppName("ios")).toBe("Inline for iOS")
    expect(requestingAppName(" cli ")).toBe("Inline CLI")
    for (const sent of [undefined, null, "", "api", "Call +1 555 0100 to keep your account"]) {
      expect(requestingAppName(sent)).toBeUndefined()
    }
  })
})

describe("asking for a code by email", () => {
  setupTestLifecycle()
  const sent = spyOn(email, "sendEmail").mockResolvedValue(undefined as never)
  afterEach(() => { sent.mockClear() })
  const requestedBy = () => {
    const content = sent.mock.calls.at(-1)?.[0].content
    return content?.template === "code" ? content.variables.requestedBy : "no code email"
  }

  test("passes the app on, and leaves the device name out", async () => {
    const context = { ip: undefined, source: "/v1/sendEmailCode" }
    await sendEmailCode({ email: "code-web@example.com", clientType: "web", deviceName: "Visit evil.example" }, context)
    expect(requestedBy()).toBe("Inline Web")
    expect(JSON.stringify(sent.mock.calls)).not.toContain("evil.example")

    await sendEmailCode({ email: "code-odd@example.com", clientType: "Visit evil.example" }, context)
    expect(requestedBy()).toBeUndefined()
  })

  test("names no app when the sign-in page is connecting another tool", async () => {
    const nowMs = Date.now()
    const client = await OauthModel.createClient({
      clientId: crypto.randomUUID(), redirectUris: ["https://tool.example/callback"], clientName: "Visit evil.example", nowMs,
    })
    const request = await OauthModel.createAuthRequest({
      id: crypto.randomUUID(), clientId: client.clientId, redirectUri: "https://tool.example/callback", state: "state",
      scope: "messages:read", resource: "https://mcp.inline.chat", codeChallenge: "challenge", csrfToken: "csrf",
      deviceId: crypto.randomUUID(), nowMs, expiresAtMs: nowMs + 60_000,
    })
    const { browserUrl } = await beginOAuthHostedLogin({
      oauthAuthRequestId: request.id, client: { clientType: "web", deviceName: "Visit evil.example" },
    })
    const capability = new URL(browserUrl).searchParams.get("capability")!
    const [transaction] = await db.select().from(loginTransactions)
      .where(eq(loginTransactions.oauthAuthRequestId, request.id))
    const response = await handleHostedLoginSendEmail(
      new Request("http://localhost/v1/auth/login/send-email-code", {
        method: "POST", headers: { cookie: `inline_hl=${capability}` },
      }),
      { csrf: await issueHostedLoginCsrf(transaction!.id), email: "code-tool@example.com" },
    )
    expect(response.status).toBe(200)
    expect(sent).toHaveBeenCalledTimes(1)
    expect(requestedBy()).toBeUndefined()
    expect(JSON.stringify(sent.mock.calls)).not.toContain("evil.example")
  })
})
