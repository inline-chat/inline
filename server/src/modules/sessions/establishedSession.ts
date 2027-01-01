import { and, eq, inArray } from "drizzle-orm"
import { db } from "@in/server/db"
import { sessions, users } from "@in/server/db/schema"

/** How long a session must be signed in before it may sign out the others, as in Telegram. */
export const ESTABLISHED_SESSION_AGE_MS = 24 * 60 * 60 * 1_000

/**
 * Whether a session has been signed in long enough to sign out another. Someone who just got into
 * an account can't use a new session to lock the owner out before they notice.
 *
 * Two cases never wait:
 * - An account less than a day old, where no device has been signed in for long. This goes by when
 *   the account was made, because logging out deletes sessions.
 * - A CLI session newer than the caller, so the Mac app can take back one it just made and couldn't
 *   hand over.
 */
export async function maySignOut(
  input: { userId: number; callerSessionId: number; targetSessionId: number },
  now: Date = new Date(),
): Promise<boolean> {
  // Only old rows lack a date.
  const isEstablished = (date: Date | null) => !date || now.getTime() - date.getTime() >= ESTABLISHED_SESSION_AGE_MS

  const rows = await db.select({ id: sessions.id, date: sessions.date, clientType: sessions.clientType }).from(sessions)
    .where(and(eq(sessions.userId, input.userId), inArray(sessions.id, [input.callerSessionId, input.targetSessionId])))
  const caller = rows.find((row) => row.id === input.callerSessionId)
  if (!caller) return false
  if (isEstablished(caller.date)) return true

  const target = rows.find((row) => row.id === input.targetSessionId)
  if (target?.clientType === "cli" && target.id > caller.id) return true

  const [account] = await db.select({ date: users.date }).from(users).where(eq(users.id, input.userId)).limit(1)
  return account !== undefined && !isEstablished(account.date)
}
