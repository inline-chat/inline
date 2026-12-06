import { describe, expect, it, spyOn } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { inlineProtocolAuthKeys, loginTransactions } from "@in/server/db/schema"
import {
  beginInlineProtocolBrowserLogin,
  completeHostedLogin,
  inlineProtocolBrowserLoginStatus,
  issueHostedLoginCsrf,
  networkFingerprint,
} from "@in/server/modules/auth/hostedLogin/service"
import { setupTestLifecycle, testUtils } from "./setup"
import {
  continueHostedLoginAfterProof,
  handleHostedLoginConfirm,
  handleHostedLoginGet,
  hostedLoginConfirmPage,
} from "@in/server/modules/auth/hostedLogin/httpHandlers"
import { connectionManager } from "@in/server/ws/connections"

describe("hosted login transactions", () => {
  setupTestLifecycle()

  it("authorizes exactly the bound V3 key without putting credentials in the browser URL", async () => {
    const user = await testUtils.createUser("hosted-login@example.com")
    const authKeyId = crypto.getRandomValues(new Uint8Array(8))
    await db.insert(inlineProtocolAuthKeys).values({
      authKeyId: Buffer.from(authKeyId),
      authKeyEncrypted: Buffer.alloc(284, 7),
      keyEncryptionKeyId: "test",
      currentServerSalt: 1n,
    })

    const deviceId = crypto.randomUUID()
    const previous = await testUtils.createSessionForUser(user.id, { deviceId })
    const begun = await beginInlineProtocolBrowserLogin({
      authKeyId,
      client: { clientType: "cli", deviceId, deviceName: "test CLI" },
    })
    expect(begun.verificationCode).toMatch(/^\d{6}$/)
    expect(begun.browserUrl).not.toContain(Buffer.from(authKeyId).toString("hex"))
    expect(await inlineProtocolBrowserLoginStatus({
      transactionId: begun.loginTransactionId,
      authKeyId,
    })).toEqual({ kind: "pending" })

    const close = spyOn(connectionManager, "closeConnectionForSession")
    try {
      await completeHostedLogin({
        transactionId: begun.loginTransactionId,
        account: { userId: user.id, method: "email" },
      })
      expect(close).toHaveBeenCalledWith(user.id, previous.session.id, { authenticationInvalidated: true }, undefined)
    } finally {
      close.mockRestore()
    }
    const status = await inlineProtocolBrowserLoginStatus({
      transactionId: begun.loginTransactionId,
      authKeyId,
    })
    expect(status.kind).toBe("authorized")
    if (status.kind === "authorized") {
      expect(status.user.id).toBe(user.id)
      expect(status.accountSessionId).toBeGreaterThan(0)
    }
    await expect(completeHostedLogin({
      transactionId: begun.loginTransactionId,
      account: { userId: user.id, method: "email" },
    })).rejects.toBeDefined()

    const [transaction] = await db.select().from(loginTransactions)
      .where(eq(loginTransactions.id, begun.loginTransactionId))
    expect(transaction?.status).toBe("complete")
    expect(transaction?.authMethod).toBe("email")
  })

  it("does not disclose another key's transaction status", async () => {
    const authKeyId = crypto.getRandomValues(new Uint8Array(8))
    await db.insert(inlineProtocolAuthKeys).values({
      authKeyId: Buffer.from(authKeyId),
      authKeyEncrypted: Buffer.alloc(284, 9),
      keyEncryptionKeyId: "test",
      currentServerSalt: 2n,
    })
    const begun = await beginInlineProtocolBrowserLogin({ authKeyId, client: { clientType: "cli" } })
    await expect(inlineProtocolBrowserLoginStatus({
      transactionId: begun.loginTransactionId,
      authKeyId: crypto.getRandomValues(new Uint8Array(8)),
    })).rejects.toBeDefined()
  })

  const beginCliLogin = async (fill: number) => {
    const authKeyId = crypto.getRandomValues(new Uint8Array(8))
    await db.insert(inlineProtocolAuthKeys).values({
      authKeyId: Buffer.from(authKeyId),
      authKeyEncrypted: Buffer.alloc(284, fill),
      keyEncryptionKeyId: "test",
      currentServerSalt: BigInt(fill),
    })
    const begun = await beginInlineProtocolBrowserLogin({
      authKeyId,
      client: { clientType: "cli", deviceName: "Attacker laptop", requestNetwork: "net-a" },
    })
    const capability = new URL(begun.browserUrl).searchParams.get("capability")!
    const [transaction] = await db.select().from(loginTransactions).where(eq(loginTransactions.id, begun.loginTransactionId))
    if (!transaction) throw new Error("Missing transaction")
    return { authKeyId, begun, capability, transaction }
  }

  const confirm = (capability: string, values: Record<string, string>, ip?: string) => handleHostedLoginConfirm(
    new Request("http://localhost/v1/auth/login/confirm", { method: "POST", headers: { cookie: `inline_hl=${capability}` } }),
    values,
    ip,
  )

  /** The capability the proving browser receives; the original link's capability is rotated away. */
  const provenCapability = (response: Response): string => {
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith("inline_hl="))
    const capability = cookie ? decodeURIComponent(cookie.slice("inline_hl=".length).split(";")[0] ?? "") : ""
    if (!capability) throw new Error("Missing rotated capability cookie")
    expect(cookie).toContain("HttpOnly")
    return capability
  }

  it("signing in alone never authorizes the CLI; the terminal code is required", async () => {
    const user = await testUtils.createUser("cli-confirm@example.com")
    const { authKeyId, begun, capability: originalCapability, transaction } = await beginCliLogin(11)

    const page = await continueHostedLoginAfterProof({ transaction, account: { userId: user.id, method: "email" } })
    const capability = provenCapability(page)
    expect(capability).not.toBe(originalCapability)
    const html = await page.text()
    expect(html).toContain("Sign in the Inline CLI?")
    expect(html).toContain("Attacker laptop")
    expect(html).not.toContain(begun.verificationCode)
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
    if (!csrf) throw new Error("Missing csrf")
    expect(await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId }))
      .toEqual({ kind: "pending" })

    const wrong = begun.verificationCode === "000000" ? "111111" : "000000"
    const rejected = await confirm(capability, { csrf, code: wrong, decision: "confirm" })
    expect(rejected.status).toBe(400)
    expect(await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId }))
      .toEqual({ kind: "pending" })

    const accepted = await confirm(capability, { csrf, code: begun.verificationCode, decision: "confirm" })
    expect(accepted.status).toBe(200)
    const status = await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId })
    expect(status.kind).toBe("authorized")
  })

  it("on the CLI's own network no terminal code is asked", async () => {
    const user = await testUtils.createUser("cli-same-network@example.com")
    const { authKeyId, begun, transaction } = await beginCliLogin(14)
    await db.update(loginTransactions)
      .set({ client: { ...transaction.client, requestNetwork: networkFingerprint("203.0.113.5")! } })
      .where(eq(loginTransactions.id, begun.loginTransactionId))
    const [onNetwork] = await db.select().from(loginTransactions).where(eq(loginTransactions.id, begun.loginTransactionId))
    if (!onNetwork) throw new Error("Missing transaction")

    const page = await continueHostedLoginAfterProof({
      transaction: onNetwork,
      account: { userId: user.id, method: "email" },
      ip: "203.0.113.5",
    })
    const capability = provenCapability(page)
    const html = await page.text()
    expect(html).not.toContain('name="code"')
    expect(html).toContain("Same as this browser")
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
    if (!csrf) throw new Error("Missing csrf")

    // The submit is checked again: from another network the code is still needed.
    expect((await confirm(capability, { csrf, decision: "confirm" }, "198.51.100.7")).status).toBe(400)
    expect(await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId }))
      .toEqual({ kind: "pending" })

    expect((await confirm(capability, { csrf, decision: "confirm" }, "203.0.113.5")).status).toBe(200)
    expect((await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId })).kind)
      .toBe("authorized")
  })

  it("from another network the page asks for the terminal's code, not the email code", async () => {
    const html = await hostedLoginConfirmPage({
      transaction: {
        client: { clientType: "cli", deviceName: "Build server", requestNetwork: networkFingerprint("198.51.100.4") },
        createdAt: new Date(),
      },
      csrf: "csrf",
      browserIp: "203.0.113.5",
    }).text()
    expect(html).toContain("Code shown in your terminal")
    expect(html).toContain("Not the email or text code")
    expect(html).toContain('name="code"')
  })

  it("cancelling at the confirmation step leaves the CLI unauthorized", async () => {
    const user = await testUtils.createUser("cli-cancel@example.com")
    const { authKeyId, begun, transaction } = await beginCliLogin(12)
    const page = await continueHostedLoginAfterProof({ transaction, account: { userId: user.id, method: "email" } })
    const capability = provenCapability(page)
    const html = await page.text()
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
    if (!csrf) throw new Error("Missing csrf")
    const cancelled = await confirm(capability, { csrf, decision: "cancel" })
    expect(await cancelled.text()).toContain("Sign-in cancelled")
    expect(await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId }))
      .toEqual({ kind: "cancelled" })
  })

  it("a phisher holding the original link cannot confirm after the victim signs in", async () => {
    const victim = await testUtils.createUser("cli-phish-victim@example.com")
    // The attacker ran `inline login`: they hold the link capability and see the code.
    const { authKeyId, begun, capability: attackerCapability, transaction } = await beginCliLogin(13)

    // The victim opens the link and proves their account in their own browser.
    const proof = await continueHostedLoginAfterProof({ transaction, account: { userId: victim.id, method: "email" } })
    const victimCapability = provenCapability(proof)

    // Re-opening the original link no longer yields a session or CSRF for this transaction.
    const reopened = await handleHostedLoginGet(
      new Request(`http://localhost/v1/auth/login?capability=${encodeURIComponent(attackerCapability)}`),
    )
    expect(reopened.headers.getSetCookie().some((value) => value.startsWith("inline_hl="))).toBe(false)
    expect(await reopened.text()).toContain("invalid or expired")

    // Even with a CSRF value for the transaction, the original capability cannot confirm.
    const csrf = await issueHostedLoginCsrf(begun.loginTransactionId)
    const forged = await confirm(attackerCapability, { csrf, code: begun.verificationCode, decision: "confirm" })
    expect(await forged.text()).toContain("invalid or expired")
    expect(await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId }))
      .toEqual({ kind: "pending" })

    // The proving browser still completes with the code from the terminal.
    const accepted = await confirm(victimCapability, { csrf, code: begun.verificationCode, decision: "confirm" })
    expect(accepted.status).toBe(200)
    expect((await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId })).kind)
      .toBe("authorized")
  })

  it("names the network only when the CLI started on this browser's network", async () => {
    const page = async (browserIp: string | undefined, requestIp: string | null = "203.0.113.5") =>
      hostedLoginConfirmPage({
        transaction: {
          client: { clientType: "cli", deviceName: "My laptop", requestNetwork: networkFingerprint(requestIp ?? undefined) },
          createdAt: new Date(),
        },
        csrf: "csrf",
        browserIp,
      }).text()

    expect(await page("203.0.113.5")).toContain("<dt>Network</dt><dd>Same as this browser</dd>")
    // IPv6 temporary addresses within the same /64 still match.
    expect(await page("2001:db8:1:2::abcd", "2001:db8:1:2::1")).toContain("Same as this browser")

    // A mismatch (often IPv4 vs IPv6, or an agent host) or a missing address shows no network row at all.
    for (const html of [await page("198.51.100.7"), await page("2001:db8::1"), await page(undefined), await page("203.0.113.5", null)]) {
      expect(html).toContain("Sign in the Inline CLI?")
      expect(html).not.toContain("<dt>Network</dt>")
      expect(html).not.toContain("Different from this browser")
      expect(html).not.toContain("Unknown</dd>")
    }
  })
})
