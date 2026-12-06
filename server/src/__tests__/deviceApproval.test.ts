import { describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { inlineProtocolAuthKeys, loginTransactions, sessions } from "@in/server/db/schema"
import {
  DEVICE_APPROVAL_WINDOW_MS,
  acceptLoginRequest,
  capabilityFromLoginLink,
  getLoginRequestForApproval,
} from "@in/server/modules/auth/deviceApproval"
import { ESTABLISHED_SESSION_AGE_MS } from "@in/server/modules/sessions/establishedSession"
import { revokeSessionHandler } from "@in/server/realtime/handlers/user.revokeSession"
import type { HandlerContext } from "@in/server/realtime/types"
import {
  beginInlineProtocolBrowserLogin,
  inlineProtocolBrowserLoginStatus,
  networkFingerprint,
} from "@in/server/modules/auth/hostedLogin/service"
import { API_BASE_URL } from "@in/server/env"
import { setupTestLifecycle, testUtils } from "./setup"

const DAY = 24 * 60 * 60 * 1_000

describe("device approval (scan to sign in)", () => {
  setupTestLifecycle()

  let keyFill = 1
  const beginLogin = async (client: Record<string, string> = {}) => {
    const authKeyId = crypto.getRandomValues(new Uint8Array(8))
    const fill = keyFill++
    await db.insert(inlineProtocolAuthKeys).values({
      authKeyId: Buffer.from(authKeyId),
      authKeyEncrypted: Buffer.alloc(284, fill),
      keyEncryptionKeyId: "test",
      currentServerSalt: BigInt(fill),
    })
    const begun = await beginInlineProtocolBrowserLogin({
      authKeyId,
      client: { clientType: "macos", deviceName: "MacBook Pro", osVersion: "27.2", clientVersion: "1.9.0", ...client },
    })
    return { authKeyId, begun, link: begun.browserUrl }
  }

  /** An approver whose session is old enough, plus a newer session so the oldest-session exception can't apply. */
  const establishedApprover = async (email: string, clientType: "ios" | "macos" | "cli" | "web" = "ios") => {
    const user = await testUtils.createUser(email)
    const { session } = await testUtils.createSessionForUser(user.id, { clientType, deviceId: crypto.randomUUID() })
    await db.update(sessions).set({ date: new Date(Date.now() - 2 * DAY) }).where(eq(sessions.id, session.id))
    return { user, session, approver: { userId: user.id, sessionId: session.id, ip: "203.0.113.7" } }
  }

  it("parses only links the server issued", () => {
    const capability = "a".repeat(43)
    expect(capabilityFromLoginLink(`${API_BASE_URL}/v1/auth/login?capability=${capability}`)).toBe(capability)
    expect(capabilityFromLoginLink(`https://evil.example/v1/auth/login?capability=${capability}`)).toBeUndefined()
    expect(capabilityFromLoginLink(`${API_BASE_URL}/v1/auth/other?capability=${capability}`)).toBeUndefined()
    expect(capabilityFromLoginLink(`${API_BASE_URL}/v1/auth/login?capability=short`)).toBeUndefined()
    expect(capabilityFromLoginLink("not a url")).toBeUndefined()
  })

  it("shows the request and signs the scanning device's key in on approval", async () => {
    const { approver, user } = await establishedApprover("approve@example.com")
    const { authKeyId, begun, link } = await beginLogin({ requestNetwork: networkFingerprint("203.0.113.7")! })

    const info = await getLoginRequestForApproval({ link, approver })
    expect(info).toMatchObject({
      clientType: "macos",
      deviceName: "MacBook Pro",
      osVersion: "27.2",
      clientVersion: "1.9.0",
      sameNetwork: true,
    })

    const accepted = await acceptLoginRequest({ link, approver })
    expect(accepted.sessionId).toBeGreaterThan(0)

    const status = await inlineProtocolBrowserLoginStatus({ transactionId: begun.loginTransactionId, authKeyId })
    expect(status.kind).toBe("authorized")
    if (status.kind === "authorized") {
      expect(status.user.id).toBe(user.id)
      expect(status.accountSessionId).toBe(accepted.sessionId)
    }
    const [transaction] = await db.select().from(loginTransactions).where(eq(loginTransactions.id, begun.loginTransactionId))
    expect(transaction?.authMethod).toBe("app_approval")

    // One use only.
    await expect(acceptLoginRequest({ link, approver })).rejects.toMatchObject({ reason: "login_request_expired" })
  })

  it("does not claim the same network without a match", async () => {
    const { approver } = await establishedApprover("other-net@example.com")
    const { link } = await beginLogin({ requestNetwork: networkFingerprint("198.51.100.4")! })
    expect((await getLoginRequestForApproval({ link, approver })).sameNetwork).toBe(false)
    const { link: noNetwork } = await beginLogin()
    expect((await getLoginRequestForApproval({ link: noNetwork, approver: { ...approver, ip: undefined } })).sameNetwork).toBe(false)
  })

  it("rejects requests older than the scan window", async () => {
    const { approver } = await establishedApprover("stale@example.com")
    const { begun, link } = await beginLogin()
    await db.update(loginTransactions)
      .set({ createdAt: new Date(Date.now() - DEVICE_APPROVAL_WINDOW_MS - 1_000) })
      .where(eq(loginTransactions.id, begun.loginTransactionId))
    await expect(getLoginRequestForApproval({ link, approver })).rejects.toMatchObject({ reason: "login_request_expired" })
    await expect(acceptLoginRequest({ link, approver })).rejects.toMatchObject({ reason: "login_request_expired" })
  })

  it("only first-party apps can approve", async () => {
    for (const clientType of ["cli", "web"] as const) {
      const { approver } = await establishedApprover(`${clientType}-approver@example.com`, clientType)
      const { link } = await beginLogin()
      await expect(acceptLoginRequest({ link, approver })).rejects.toMatchObject({ reason: "approver_not_allowed" })
    }
    const { approver } = await establishedApprover("bot-approver@example.com")
    const { link } = await beginLogin()
    await expect(acceptLoginRequest({ link, approver: { ...approver, isBot: true } }))
      .rejects.toMatchObject({ reason: "approver_not_allowed" })
  })

  it("a session under a day old can approve only when it is the account's oldest", async () => {
    const user = await testUtils.createUser("fresh@example.com")
    const first = await testUtils.createSessionForUser(user.id, { clientType: "macos", deviceId: crypto.randomUUID() })
    await db.update(sessions).set({ date: new Date(Date.now() - 60 * 60 * 1_000) }).where(eq(sessions.id, first.session.id))
    const second = await testUtils.createSessionForUser(user.id, { clientType: "ios", deviceId: crypto.randomUUID() })

    const { link } = await beginLogin()
    await expect(acceptLoginRequest({ link, approver: { userId: user.id, sessionId: second.session.id } }))
      .rejects.toMatchObject({ reason: "approver_too_fresh" })
    // The brand-new account's first device may link its second.
    const approved = await acceptLoginRequest({ link, approver: { userId: user.id, sessionId: first.session.id } })
    expect(approved.sessionId).toBeGreaterThan(0)

    // Once a day old, any first-party session may approve.
    await db.update(sessions).set({ date: new Date(Date.now() - ESTABLISHED_SESSION_AGE_MS - 1_000) })
      .where(eq(sessions.id, second.session.id))
    const { link: next } = await beginLogin()
    expect((await acceptLoginRequest({ link: next, approver: { userId: user.id, sessionId: second.session.id } })).sessionId)
      .toBeGreaterThan(0)
  })

  it("a fresh session that signed the older ones out still can't approve", async () => {
    const user = await testUtils.createUser("took-over@example.com")
    const first = await testUtils.createSessionForUser(user.id, { clientType: "ios", deviceId: crypto.randomUUID() })
    await db.update(sessions).set({ date: new Date(Date.now() - 3 * DAY), revoked: new Date() })
      .where(eq(sessions.id, first.session.id))
    const fresh = await testUtils.createSessionForUser(user.id, { clientType: "macos", deviceId: crypto.randomUUID() })

    const { link } = await beginLogin()
    await expect(acceptLoginRequest({ link, approver: { userId: user.id, sessionId: fresh.session.id } }))
      .rejects.toMatchObject({ reason: "approver_too_fresh" })
  })

  it("shows the client type the session will get, not an unknown one the device claimed", async () => {
    const { approver } = await establishedApprover("claimed-type@example.com")
    const { link } = await beginLogin({ clientType: "toaster" })
    expect((await getLoginRequestForApproval({ link, approver })).clientType).toBe("api")
  })

  it("a requesting device can't claim the approver's device id to sign it out", async () => {
    const { approver, session } = await establishedApprover("same-device@example.com")
    const [row] = await db.select({ deviceId: sessions.deviceId }).from(sessions).where(eq(sessions.id, session.id))
    const { link } = await beginLogin({ deviceId: row!.deviceId! })
    await expect(acceptLoginRequest({ link, approver })).rejects.toMatchObject({ reason: "login_request_invalid" })
    const [after] = await db.select({ revoked: sessions.revoked }).from(sessions).where(eq(sessions.id, session.id))
    expect(after?.revoked).toBeNull()
  })

  it("rejects a revoked or another user's session as approver", async () => {
    const { approver, session } = await establishedApprover("revoked@example.com")
    const other = await establishedApprover("someone-else@example.com")
    const { link } = await beginLogin()
    await expect(acceptLoginRequest({ link, approver: { ...approver, userId: other.user.id } }))
      .rejects.toMatchObject({ reason: "approver_not_allowed" })
    await db.update(sessions).set({ revoked: new Date() }).where(eq(sessions.id, session.id))
    await expect(acceptLoginRequest({ link, approver })).rejects.toMatchObject({ reason: "approver_not_allowed" })
  })

  describe("signing out other sessions", () => {
    const context = (userId: number, sessionId: number) =>
      ({ userId, sessionId, connectionId: "test", sendRaw: () => {}, sendRpcReply: () => {} }) satisfies HandlerContext
    const revoke = (userId: number, callerId: number, targetId: number) =>
      revokeSessionHandler({ sessionId: BigInt(targetId) }, context(userId, callerId))

    it("a session under a day old can't sign out the others", async () => {
      const { user, session: older } = await establishedApprover("revoke-fresh@example.com")
      const { session: fresh } = await testUtils.createSessionForUser(user.id, { clientType: "macos", deviceId: crypto.randomUUID() })

      await expect(revoke(user.id, fresh.id, older.id)).rejects.toMatchObject({ message: "session_too_new" })
      const [after] = await db.select({ revoked: sessions.revoked }).from(sessions).where(eq(sessions.id, older.id))
      expect(after?.revoked).toBeNull()

      // The established one can sign out the new one, as Undo does.
      expect(await revoke(user.id, older.id, fresh.id)).toMatchObject({ revoked: true })
    })

    it("a brand-new account's first session can sign out its second", async () => {
      const user = await testUtils.createUser("revoke-first@example.com")
      const { session: first } = await testUtils.createSessionForUser(user.id, { clientType: "ios", deviceId: crypto.randomUUID() })
      const { session: second } = await testUtils.createSessionForUser(user.id, { clientType: "cli", deviceId: crypto.randomUUID() })
      await db.update(sessions).set({ date: new Date(Date.now() - 60_000) }).where(eq(sessions.id, first.id))
      expect(await revoke(user.id, first.id, second.id)).toMatchObject({ revoked: true })
    })
  })
})
