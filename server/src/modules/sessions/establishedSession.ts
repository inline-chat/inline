import { asc, eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { sessions } from "@in/server/db/schema"

/**
 * A session this old may approve new devices and sign out other sessions, as
 * in Telegram. A device someone was tricked into approving can't use those to
 * add more devices or lock the owner out before they notice and undo it.
 */
export const ESTABLISHED_SESSION_AGE_MS = 24 * 60 * 60 * 1_000

/**
 * True once the session is a day old. A brand-new account's first session
 * counts from the start. Revoked sessions count when finding the first, so a
 * newer session that signs the older ones out never becomes "first".
 */
export async function isEstablishedSession(
  session: { id: number; userId: number; date: Date | null },
  now: Date = new Date(),
): Promise<boolean> {
  if (session.date && now.getTime() - session.date.getTime() >= ESTABLISHED_SESSION_AGE_MS) return true
  const [first] = await db.select({ id: sessions.id }).from(sessions)
    .where(eq(sessions.userId, session.userId))
    .orderBy(asc(sessions.date), asc(sessions.id)).limit(1)
  return first?.id === session.id
}
