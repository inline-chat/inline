import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { sessions, users } from "@in/server/db/schema"
import { ESTABLISHED_SESSION_AGE_MS as DAY } from "@in/server/modules/sessions/establishedSession"
import { makeSignOutToken, readSignOutToken, SIGN_OUT_LINK_TTL_MS } from "@in/server/modules/sessions/signOutLink"
import { revokeSession } from "@in/server/modules/sessions/revokeSession"
import { revokeSessionHandler } from "@in/server/realtime/handlers/user.revokeSession"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import * as email from "@in/server/utils/email"
import { useLiveHttpApp } from "./liveHttpApp"
import { setupTestLifecycle, testUtils } from "./setup"

const MINUTE = 60_000
const WAIT = { message: "session_too_new" }
const CHECK_EMAIL = { message: "session_too_new_check_email" }
const app = useLiveHttpApp()

describe("confirming a sign-out from an email", () => {
  setupTestLifecycle()
  let sent: ReturnType<typeof spyOn<typeof email, "sendEmail">>
  beforeEach(() => { sent = spyOn(email, "sendEmail").mockResolvedValue(undefined as never) })
  afterEach(() => { sent.mockRestore() })

  const person = async (values: Partial<typeof users.$inferInsert> = {}) => {
    const user = await testUtils.createUser(`link-${crypto.randomUUID()}@example.com`)
    await db.update(users).set({ emailVerified: true, date: new Date(Date.now() - 90 * DAY), ...values }).where(eq(users.id, user.id))
    return user
  }
  const signIn = async (userId: number, ageMs: number, clientType: "ios" | "macos" | "cli" = "ios") => {
    const { session } = await testUtils.createSessionForUser(userId, {
      clientType, deviceId: crypto.randomUUID(), deviceName: "Visit evil.example",
    })
    await db.update(sessions).set({ date: new Date(Date.now() - ageMs) }).where(eq(sessions.id, session.id))
    return session.id
  }
  const isSignedIn = async (id: number) =>
    (await db.select({ revoked: sessions.revoked }).from(sessions).where(eq(sessions.id, id)))[0]?.revoked === null
  const ask = (userId: number, sessionId: number, targetId: number) => revokeSessionHandler(
    { sessionId: BigInt(targetId) },
    { userId, sessionId, connectionId: "test", sendRaw: () => {}, sendRpcReply: () => {} },
  )
  const link = (call = -1) => {
    const content = sent.mock.calls.at(call)?.[0].content
    if (content?.template !== "confirmSignOut") throw new Error("No sign-out email")
    return new URL(content.variables.url)
  }
  const open = (url: URL) => app.handle(new Request(`http://localhost${url.pathname}${url.search}`))
  const press = (token: string, device: string) => app.handle(new Request("http://localhost/v1/auth/sign-out", {
    method: "POST", body: new URLSearchParams({ token, device }),
  }))

  it("lets someone whose only device was stolen sign it out from a new one", async () => {
    const user = await person()
    const stolen = await signIn(user.id, 90 * DAY)
    const fresh = await signIn(user.id, MINUTE)
    await expect(ask(user.id, fresh, stolen)).rejects.toMatchObject(CHECK_EMAIL)
    expect(sent.mock.calls[0]![0].to).toBe(user.email!)
    expect(await isSignedIn(stolen)).toBe(true)

    // The stolen device strikes back first. The link still works.
    expect(await ask(user.id, stolen, fresh)).toMatchObject({ revoked: true })

    const page = await open(link())
    expect(page.status).toBe(200)
    expect(page.headers.get("cache-control")).toBe("no-store")
    const html = await page.text()
    expect(html).toContain("The new device is already signed out")
    expect(html).not.toContain("No, sign out the new device")
    expect(await isSignedIn(stolen)).toBe(true)

    const done = await press(link().searchParams.get("token")!, "target")
    expect(done.status).toBe(200)
    expect(await isSignedIn(stolen)).toBe(false)
    expect(await (await open(link())).text()).toContain("Already signed out")
  })

  it("lets the owner sign out the one who asked instead", async () => {
    const user = await person()
    const owner = await signIn(user.id, 90 * DAY)
    const thief = await signIn(user.id, MINUTE, "macos")
    await expect(ask(user.id, thief, owner)).rejects.toMatchObject(CHECK_EMAIL)
    expect(await (await open(link())).text()).toContain("Inline for Mac")

    expect((await press(link().searchParams.get("token")!, "caller")).status).toBe(200)
    expect(await isSignedIn(thief)).toBe(false)
    expect(await isSignedIn(owner)).toBe(true)
  })

  it("never shows text that whoever is signed in can change", async () => {
    const user = await person({ firstName: "Visit evil.example", lastName: "evil.example" })
    const owner = await signIn(user.id, 90 * DAY)
    const thief = await signIn(user.id, MINUTE)
    await expect(ask(user.id, thief, owner)).rejects.toMatchObject(CHECK_EMAIL)
    expect(JSON.stringify(sent.mock.calls)).not.toContain("evil.example")
    expect(await (await open(link())).text()).not.toContain("evil.example")
  })

  it("refuses links that were changed, have expired or name another account's device", async () => {
    const user = await person()
    const other = await person()
    const mine = await signIn(user.id, 90 * DAY)
    const fresh = await signIn(user.id, MINUTE)
    const theirs = await signIn(other.id, 90 * DAY)
    const request = { userId: user.id, callerSessionId: fresh, targetSessionId: mine }
    const token = makeSignOutToken(request)
    expect(readSignOutToken(token)).toEqual(request)

    const changed = token.replace(`.${mine}.`, `.${theirs}.`)
    const expired = makeSignOutToken(request, new Date(Date.now() - SIGN_OUT_LINK_TTL_MS))
    for (const bad of [changed, expired, `${token}x`, token.slice(0, -2), "", "1.2.3.4.5"]) {
      expect((await press(bad, "target")).status).toBe(400)
      expect((await open(new URL(`https://x/v1/auth/sign-out?token=${encodeURIComponent(bad)}`))).status).toBe(400)
    }
    expect((await press(token, "everything")).status).toBe(400)
    await press(makeSignOutToken({ ...request, targetSessionId: theirs }), "target")
    expect(await isSignedIn(mine)).toBe(true)
    expect(await isSignedIn(theirs)).toBe(true)
  })

  it("waits without a proven email, and can be tried again when sending fails", async () => {
    for (const values of [{ email: null }, { emailVerified: false }]) {
      const user = await person(values)
      const old = await signIn(user.id, 90 * DAY)
      const fresh = await signIn(user.id, MINUTE)
      await expect(ask(user.id, fresh, old)).rejects.toMatchObject(WAIT)
    }
    expect(sent).not.toHaveBeenCalled()

    const user = await person()
    const old = await signIn(user.id, 90 * DAY)
    const fresh = await signIn(user.id, MINUTE)
    sent.mockRejectedValueOnce(new Error("provider down"))
    await expect(ask(user.id, fresh, old)).rejects.toMatchObject({ code: RealtimeRpcError.Code.INTERNAL_ERROR })
    // The failed one doesn't count, so asking again works.
    await expect(ask(user.id, fresh, old)).rejects.toMatchObject(CHECK_EMAIL)
  })

  it("sends nothing for the CLI, which a session can make more of", async () => {
    const user = await person()
    const old = await signIn(user.id, 90 * DAY)
    const cli = await signIn(user.id, MINUTE, "cli")
    await expect(ask(user.id, cli, old)).rejects.toMatchObject(WAIT)
    expect(sent).not.toHaveBeenCalled()
  })

  it("limits emails for each asking device, so a thief can't use up the owner's", async () => {
    const user = await person()
    const old = await Promise.all(Array.from({ length: 11 }, () => signIn(user.id, 90 * DAY)))
    const thief = await signIn(user.id, 2 * MINUTE)
    const owner = await signIn(user.id, MINUTE)
    await expect(ask(user.id, thief, old[0]!)).rejects.toMatchObject(CHECK_EMAIL)
    await expect(ask(user.id, thief, old[0]!)).rejects.toMatchObject(CHECK_EMAIL)
    expect(sent).toHaveBeenCalledTimes(1)

    for (const target of old.slice(1, 10)) await expect(ask(user.id, thief, target)).rejects.toMatchObject(CHECK_EMAIL)
    await expect(ask(user.id, thief, old[10]!)).rejects.toMatchObject(WAIT)
    expect(sent).toHaveBeenCalledTimes(10)
    await expect(ask(user.id, owner, old[0]!)).rejects.toMatchObject(CHECK_EMAIL)
    expect(sent).toHaveBeenCalledTimes(11)
  })

  it("sends nothing for a device that is already signed out or isn't the account's", async () => {
    const user = await person()
    const other = await person()
    const old = await signIn(user.id, 90 * DAY)
    const fresh = await signIn(user.id, MINUTE)
    const theirs = await signIn(other.id, 90 * DAY)
    await revokeSession({ actor: "system", targetUserId: user.id, sessionId: old })
    for (const target of [old, theirs]) await expect(ask(user.id, fresh, target)).rejects.toMatchObject(WAIT)
    expect(sent).not.toHaveBeenCalled()
  })

  it("says the same in plain text", async () => {
    const { text, html } = await email.ConfirmSignOutTemplate({
      asking: { app: "Inline for Mac", signedIn: "Jan 1, 2027, 10:00 AM EST" },
      signingOut: { app: "Inline for iOS", signedIn: "Mar 3, 2026" },
      url: "https://x/?a=1&b=2",
    })
    const shown = html!.replace(/<!-- -->/g, "")
    for (const body of [text, shown]) {
      expect(body).toContain("New device: Inline for Mac, signed in Jan 1, 2027, 10:00 AM EST")
      expect(body).toContain("Other device: Inline for iOS, signed in Mar 3, 2026")
    }
    expect(text).toContain("https://x/?a=1&b=2")
    expect(html).toContain("https://x/?a=1&amp;b=2")
  })
})
