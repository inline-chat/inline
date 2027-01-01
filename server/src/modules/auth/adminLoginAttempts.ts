import { db } from "@in/server/db"
import { superadminUsers, type DbSuperadminUser } from "@in/server/db/schema/superadminUsers"
import { superadminSessions } from "@in/server/db/schema/superadminSessions"
import type { Transaction } from "@in/server/db/types"
import { keyedFingerprint } from "@in/server/modules/encryption/encryption"
import { and, eq, isNull, ne, sql } from "drizzle-orm"
import { timingSafeEqual } from "node:crypto"

const MAX_ATTEMPTS = 5
const LOCK_MS = 15 * 60_000
const RESET_MS = 24 * 60 * 60_000

/**
 * Kept by a browser after it signs in as this admin. Wrong tries from strangers lock sign-in
 * only for browsers without it, so they can't keep the admin out. A new password ends every
 * earlier proof.
 */
export const adminBrowserProof = (adminId: number, passwordHash: string): string =>
  keyedFingerprint("admin-browser", `${adminId}:${passwordHash}`).toString("base64url")

export const isKnownAdminBrowser = (admin: DbSuperadminUser, proof: string | undefined): boolean => {
  if (!admin.passwordHash || !proof) return false
  const expected = Buffer.from(adminBrowserProof(admin.id, admin.passwordHash))
  const provided = Buffer.from(proof)
  return expected.length === provided.length && timingSafeEqual(expected, provided)
}

export async function recordAdminLoginFailure(id: number, now = new Date()): Promise<Date | null> {
  const next = sql<number>`case when ${superadminUsers.lastLoginAttemptAt} < ${new Date(now.getTime() - RESET_MS).toISOString()}::timestamp
    then 1 else ${superadminUsers.failedLoginAttempts} + 1 end`
  const [row] = await db.update(superadminUsers).set({
    failedLoginAttempts: next,
    lastLoginAttemptAt: now,
    loginLockedUntil: sql`case
      when ${superadminUsers.loginLockedUntil} > ${now.toISOString()}::timestamp then ${superadminUsers.loginLockedUntil}
      when ${next} >= ${MAX_ATTEMPTS} then ${new Date(now.getTime() + LOCK_MS).toISOString()}::timestamp
      else null end`,
  }).where(eq(superadminUsers.id, id)).returning({ lockedUntil: superadminUsers.loginLockedUntil })
  if (!row) throw new Error("Admin account no longer exists")
  return row.lockedUntil
}

/**
 * Recheck authority after expensive verification; session and success reset commit together.
 * A known browser neither obeys nor resets the lock, which belongs to everyone else.
 */
export async function completeAdminPasswordLogin<T>(
  verified: DbSuperadminUser,
  createSession: (tx: Transaction) => Promise<T>,
  now = new Date(),
  knownBrowser = false,
): Promise<T | undefined> {
  return db.transaction(async (tx) => {
    const current = await lockUnchangedAdmin(tx, verified)
    if (!current) return undefined
    if (knownBrowser) return createSession(tx)
    if (current.loginLockedUntil && current.loginLockedUntil > now) return undefined
    await tx.update(superadminUsers).set({
      failedLoginAttempts: 0, loginLockedUntil: null, lastLoginAttemptAt: now,
    }).where(eq(superadminUsers.id, verified.id))
    return createSession(tx)
  })
}

/** Changes a password that was just verified and signs out every other admin session of that person. */
export async function changeAdminPassword(
  verified: DbSuperadminUser,
  input: { passwordHash: string; sessionId: number; userId: number },
  now = new Date(),
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!await lockUnchangedAdmin(tx, verified)) return false
    await tx.update(superadminUsers).set({
      passwordHash: input.passwordHash, passwordSetAt: now, totpLastUsedAt: now,
      failedLoginAttempts: 0, loginLockedUntil: null,
    }).where(eq(superadminUsers.id, verified.id))
    await tx.update(superadminSessions).set({ revokedAt: now }).where(and(
      eq(superadminSessions.userId, input.userId),
      ne(superadminSessions.id, input.sessionId),
      isNull(superadminSessions.revokedAt),
    ))
    return true
  })
}

/** Locks the row and returns it if what was verified before still holds. */
async function lockUnchangedAdmin(tx: Transaction, verified: DbSuperadminUser): Promise<DbSuperadminUser | undefined> {
  const [current] = await tx.select().from(superadminUsers)
    .where(eq(superadminUsers.id, verified.id)).for("update")
  const unchanged = current !== undefined && !current.disabledAt &&
    current.passwordHash === verified.passwordHash &&
    current.totpEnabledAt?.getTime() === verified.totpEnabledAt?.getTime() &&
    sameBytes(current.totpSecretEncrypted, verified.totpSecretEncrypted) &&
    sameBytes(current.totpSecretIv, verified.totpSecretIv) &&
    sameBytes(current.totpSecretTag, verified.totpSecretTag)
  return unchanged ? current : undefined
}

const sameBytes = (a: Buffer | null, b: Buffer | null): boolean =>
  a === null || b === null ? a === b : a.equals(b)
