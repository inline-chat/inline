import { timingSafeEqual } from "node:crypto"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@in/server/db"
import { sessions, users, type DbSession } from "@in/server/db/schema"
import { API_BASE_URL } from "@in/server/env"
import { requestingAppName } from "@in/server/modules/auth/clientType"
import { refundAuthBudgets, spendAuthBudgets } from "@in/server/modules/auth/otpDeliveryBudget"
import { keyedFingerprint } from "@in/server/modules/encryption/encryption"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { sendEmail } from "@in/server/utils/email"
import { Log } from "@in/server/utils/log"

const log = new Log("sessions.signOutLink")

const MINUTE = 60_000
export const SIGN_OUT_LINK_TTL_MS = 60 * MINUTE
const LINKS_PER_DAY = 10

/** A new device asking to sign out another one, for the owner to confirm from their email. */
export type SignOutRequest = { userId: number; callerSessionId: number; targetSessionId: number }

const signature = (payload: string): Buffer => keyedFingerprint("sign-out-link", payload)

export function makeSignOutToken(request: SignOutRequest, now = new Date()): string {
  const payload = [request.userId, request.callerSessionId, request.targetSessionId, now.getTime() + SIGN_OUT_LINK_TTL_MS].join(".")
  return `${payload}.${signature(payload).toString("base64url")}`
}

/** What the link asks for, or nothing when it has expired or isn't ours. */
export function readSignOutToken(token: string, now = new Date()): SignOutRequest | undefined {
  const match = /^((\d{1,15})\.(\d{1,15})\.(\d{1,15})\.(\d{1,15}))\.([\w-]{43})$/.exec(token)
  if (!match) return undefined
  const [, payload, userId, callerSessionId, targetSessionId, expiresAt, mac] = match as unknown as string[]
  const expected = signature(payload!)
  const provided = Buffer.from(mac!, "base64url")
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return undefined
  if (Number(expiresAt) <= now.getTime()) return undefined
  return { userId: Number(userId), callerSessionId: Number(callerSessionId), targetSessionId: Number(targetSessionId) }
}

/**
 * Both devices of a request, as its account has them. Only fixed app names and dates describe
 * them: a device picks its own name, so a thief's could hold a message.
 */
export async function signOutDevices(request: SignOutRequest) {
  const rows = await db.select().from(sessions).where(and(
    eq(sessions.userId, request.userId),
    inArray(sessions.id, [request.callerSessionId, request.targetSessionId]),
  ))
  return {
    caller: rows.find((row) => row.id === request.callerSessionId),
    target: rows.find((row) => row.id === request.targetSessionId),
  }
}

export const describeDevice = (
  session: Pick<DbSession, "clientType" | "date">,
  timeZone?: string | null,
  options?: { time: boolean },
) => ({
  app: requestingAppName(session.clientType) ?? "Another app",
  signedIn: session.date ? formatDate(session.date, timeZone, options) : undefined,
})

export function formatDate(date: Date, timeZone?: string | null, options?: { time: boolean }): string {
  const format = (zone: string) => new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", timeZone: zone,
    ...(options?.time ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } : {}),
  }).format(date)
  try { return format(timeZone || "UTC") } catch { return format("UTC") }
}

/**
 * Emails the owner a link to confirm a sign-out that the asking device is too new to do itself.
 * A stolen code alone doesn't open the owner's email, and someone whose only device was stolen
 * doesn't have to wait. Returns whether a link is on its way, and throws when sending failed, so
 * the person tries again instead of waiting a day.
 */
export async function emailSignOutLink(request: SignOutRequest, now = new Date()): Promise<boolean> {
  const [user] = await db.select({
    email: users.email, emailVerified: users.emailVerified, timeZone: users.timeZone,
  }).from(users).where(eq(users.id, request.userId)).limit(1)
  if (!user?.email || user.emailVerified !== true) return false
  const { caller, target } = await signOutDevices(request)
  if (!caller || !target || target.revoked) return false
  // The CLI can't ask, and a session can make more of them, each with its own allowance below.
  if (caller.clientType === "cli") return false

  // Counted per asking device, not per account: a thief could use up an account's and keep the owner out.
  const cooldown = { key: `sign-out:${request.callerSessionId}:${request.targetSessionId}`, limit: 1, window: MINUTE }
  const day = { key: `sign-out-day:${request.callerSessionId}`, limit: LINKS_PER_DAY, window: 24 * 60 * MINUTE }
  if (!await spendAuthBudgets([cooldown], now)) return true
  if (!await spendAuthBudgets([day], now)) {
    await refundAuthBudgets([cooldown])
    return false
  }

  try {
    await sendEmail({
      to: user.email,
      content: {
        template: "confirmSignOut",
        variables: {
          // No first name either: whoever is signed in can change it.
          asking: describeDevice(caller, user.timeZone, { time: true }),
          signingOut: describeDevice(target, user.timeZone),
          url: `${API_BASE_URL}/v1/auth/sign-out?token=${makeSignOutToken(request, now)}`,
        },
      },
    })
    return true
  } catch (error) {
    log.error("Failed to email a sign-out link", error, { userId: request.userId })
    await refundAuthBudgets([cooldown, day])
    throw RealtimeRpcError.InternalError()
  }
}
