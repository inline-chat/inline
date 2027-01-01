import { describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { sessions, users } from "@in/server/db/schema"
import { ESTABLISHED_SESSION_AGE_MS } from "@in/server/modules/sessions/establishedSession"
import { handler as logout } from "@in/server/methods/logout"
import { revokeSessionHandler } from "@in/server/realtime/handlers/user.revokeSession"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { setupTestLifecycle, testUtils } from "./setup"

const MINUTE = 60_000

describe("signing out other devices", () => {
  setupTestLifecycle()

  const person = async (email: string, ageMs = 90 * ESTABLISHED_SESSION_AGE_MS) => {
    const user = await testUtils.createUser(email)
    await db.update(users).set({ date: new Date(Date.now() - ageMs) }).where(eq(users.id, user.id))
    return user
  }

  /** A device that signed in `ageMs` ago. */
  const signIn = async (userId: number, ageMs: number, clientType: "ios" | "macos" | "cli" = "ios") => {
    const { session } = await testUtils.createSessionForUser(userId, { clientType, deviceId: crypto.randomUUID() })
    await db.update(sessions).set({ date: new Date(Date.now() - ageMs) }).where(eq(sessions.id, session.id))
    return session.id
  }

  const signOut = (userId: number, callerId: number, targetId: number) =>
    revokeSessionHandler(
      { sessionId: BigInt(targetId) },
      { userId, sessionId: callerId, connectionId: "test", sendRaw: () => {}, sendRpcReply: () => {} },
    )

  const isSignedIn = async (id: number) => {
    const [row] = await db.select({ revoked: sessions.revoked }).from(sessions).where(eq(sessions.id, id))
    return row?.revoked === null
  }

  it("a device signed in for less than a day can't sign out the others", async () => {
    const user = await person("too-new@example.com")
    const owner = await signIn(user.id, 30 * ESTABLISHED_SESSION_AGE_MS)
    const thief = await signIn(user.id, ESTABLISHED_SESSION_AGE_MS - MINUTE)

    await expect(signOut(user.id, thief, owner)).rejects.toMatchObject({
      code: RealtimeRpcError.Code.BAD_REQUEST,
      message: "session_too_new",
    })
    expect(await isSignedIn(owner)).toBe(true)

    // The owner can throw the new device out at once.
    expect(await signOut(user.id, owner, thief)).toMatchObject({ revoked: true })
    expect(await isSignedIn(thief)).toBe(false)
  })

  it("can after a day", async () => {
    const user = await person("day-old@example.com")
    const older = await signIn(user.id, 30 * ESTABLISHED_SESSION_AGE_MS)
    const dayOld = await signIn(user.id, ESTABLISHED_SESSION_AGE_MS + MINUTE)
    expect(await signOut(user.id, dayOld, older)).toMatchObject({ revoked: true })
  })

  it("nobody waits while the account itself is less than a day old", async () => {
    const user = await person("new-account@example.com", 2 * 60 * MINUTE)
    const web = await signIn(user.id, 60 * MINUTE)
    const mac = await signIn(user.id, MINUTE)
    expect(await signOut(user.id, mac, web)).toMatchObject({ revoked: true })
  })

  it("logging out doesn't make an old account new again", async () => {
    const user = await person("logged-out@example.com")
    const only = await signIn(user.id, 30 * ESTABLISHED_SESSION_AGE_MS)
    await logout({}, { currentUserId: user.id, currentSessionId: only, ip: undefined })
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(0)

    const again = await signIn(user.id, 2 * MINUTE)
    const thief = await signIn(user.id, MINUTE)
    await expect(signOut(user.id, thief, again)).rejects.toMatchObject({ message: "session_too_new" })
  })

  it("counts an account without a date as old", async () => {
    const user = await person("no-account-date@example.com")
    await db.update(users).set({ date: null }).where(eq(users.id, user.id))
    const first = await signIn(user.id, 2 * MINUTE)
    const second = await signIn(user.id, MINUTE)
    await expect(signOut(user.id, second, first)).rejects.toMatchObject({ message: "session_too_new" })
  })

  it("a new device can take back a newer CLI session, but not an older one", async () => {
    const user = await person("cli-cleanup@example.com")
    const olderCli = await signIn(user.id, 30 * ESTABLISHED_SESSION_AGE_MS, "cli")
    const mac = await signIn(user.id, 2 * MINUTE, "macos")
    const newerCli = await signIn(user.id, MINUTE, "cli")
    expect(await signOut(user.id, mac, newerCli)).toMatchObject({ revoked: true })
    await expect(signOut(user.id, mac, olderCli)).rejects.toMatchObject({ message: "session_too_new" })
  })

  it("counts a session without a date as old", async () => {
    const user = await person("no-date@example.com")
    const undated = await signIn(user.id, 0)
    await db.update(sessions).set({ date: null }).where(eq(sessions.id, undated))
    const fresh = await signIn(user.id, MINUTE)
    await expect(signOut(user.id, fresh, undated)).rejects.toMatchObject({ message: "session_too_new" })
    expect(await signOut(user.id, undated, fresh)).toMatchObject({ revoked: true })
  })

  it("refuses a caller session of another account", async () => {
    const user = await person("mine@example.com")
    const other = await person("other@example.com")
    const mine = await signIn(user.id, 30 * ESTABLISHED_SESSION_AGE_MS)
    const theirs = await signIn(other.id, 30 * ESTABLISHED_SESSION_AGE_MS)
    await expect(signOut(user.id, theirs, mine)).rejects.toMatchObject({ message: "session_too_new" })
    expect(await isSignedIn(mine)).toBe(true)
  })
})
