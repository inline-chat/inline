import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { sessions } from "@in/server/db/schema"
import type { DbLoginTransaction } from "@in/server/db/schema/loginTransactions"
import { API_BASE_URL } from "@in/server/env"
import {
  completeHostedLogin,
  getHostedLoginByCapability,
  networkFingerprint,
} from "@in/server/modules/auth/hostedLogin/service"
import { normalizeAuthClientType } from "@in/server/modules/auth/clientType"
import { isEstablishedSession } from "@in/server/modules/sessions/establishedSession"
import { InlineError } from "@in/server/types/errors"
import { Log } from "@in/server/utils/log"

const log = new Log("auth.deviceApproval")

/**
 * Scan to sign in, as in Telegram's QR login: a signed-in first-party app
 * accepts a sign-in another device started with AuthBeginBrowser. The scanned
 * link only finds the request; the new session still goes only to the device
 * that holds the request's permanent key. Nothing declines: an unaccepted
 * request expires.
 */

/** A scanned code must be this fresh. The browser path keeps the full 10 min. */
export const DEVICE_APPROVAL_WINDOW_MS = 2 * 60 * 1_000
/** Only the native apps can approve; CLI, API, bot and OAuth sessions can't. */
const APPROVER_CLIENT_TYPES = new Set(["ios", "macos"])

export type DeviceApprovalErrorReason =
  | "login_request_invalid"
  | "login_request_expired"
  | "login_request_other_account"
  | "approver_not_allowed"
  | "approver_too_fresh"

export class DeviceApprovalError extends Error {
  constructor(readonly reason: DeviceApprovalErrorReason) {
    super(reason)
    this.name = "DeviceApprovalError"
  }
}

export type DeviceApprover = {
  userId: number
  sessionId: number
  isBot?: boolean | undefined
  /** The approver's current connection address, used only for the same-network hint. */
  ip?: string | undefined
}

export type LoginRequestInfo = {
  clientType: string
  deviceName?: string | undefined
  clientVersion?: string | undefined
  osVersion?: string | undefined
  startedAt: Date
  sameNetwork: boolean
}

/**
 * Returns the capability from a link the server issued as browser_url
 * (`<API_BASE_URL>/v1/auth/login?capability=…`), or undefined for anything else.
 */
export function capabilityFromLoginLink(link: string, apiBaseUrl = API_BASE_URL): string | undefined {
  if (link.length > 512) return undefined
  let url: URL
  let base: URL
  try {
    url = new URL(link.trim())
    base = new URL(apiBaseUrl)
  } catch {
    return undefined
  }
  if (url.origin !== base.origin || url.pathname !== "/v1/auth/login") return undefined
  const capability = url.searchParams.get("capability")
  if (!capability || !/^[A-Za-z0-9_-]{32,128}$/.test(capability)) return undefined
  return capability
}

async function assertApprover(approver: DeviceApprover, now: Date): Promise<void> {
  if (approver.isBot) throw new DeviceApprovalError("approver_not_allowed")
  const [session] = await db.select({
    id: sessions.id,
    userId: sessions.userId,
    clientType: sessions.clientType,
    date: sessions.date,
    revoked: sessions.revoked,
  }).from(sessions).where(eq(sessions.id, approver.sessionId)).limit(1)
  if (!session || session.userId !== approver.userId || session.revoked !== null) {
    throw new DeviceApprovalError("approver_not_allowed")
  }
  if (!session.clientType || !APPROVER_CLIENT_TYPES.has(session.clientType)) {
    throw new DeviceApprovalError("approver_not_allowed")
  }
  // Approving needs an established device, so one phished session can't add more.
  if (!(await isEstablishedSession({ id: session.id, userId: approver.userId, date: session.date }, now))) {
    throw new DeviceApprovalError("approver_too_fresh")
  }
}

async function loadApprovableRequest(input: {
  link: string
  approver: DeviceApprover
  now: Date
}): Promise<{ transaction: DbLoginTransaction; capability: string }> {
  const capability = capabilityFromLoginLink(input.link)
  if (!capability) throw new DeviceApprovalError("login_request_invalid")
  await assertApprover(input.approver, input.now)

  const transaction = await getHostedLoginByCapability(capability, input.now)
  if (!transaction || transaction.targetKind !== "inline_protocol_key" || !transaction.inlineProtocolAuthKeyId) {
    throw new DeviceApprovalError("login_request_expired")
  }
  if (input.now.getTime() - transaction.createdAt.getTime() > DEVICE_APPROVAL_WINDOW_MS) {
    throw new DeviceApprovalError("login_request_expired")
  }
  // A browser already proved a different account for this request.
  if (transaction.userId !== null && transaction.userId !== input.approver.userId) {
    throw new DeviceApprovalError("login_request_other_account")
  }
  return { transaction, capability }
}

async function assertNotReplacingApprover(transaction: DbLoginTransaction, approver: DeviceApprover): Promise<void> {
  // A same-device login replaces that device's session. The requesting device
  // chooses its device id, so it must never be able to sign the approver out.
  const deviceId = transaction.client.deviceId?.trim()
  if (!deviceId) return
  const [session] = await db.select({ deviceId: sessions.deviceId }).from(sessions)
    .where(eq(sessions.id, approver.sessionId)).limit(1)
  if (session?.deviceId && session.deviceId === deviceId) {
    throw new DeviceApprovalError("login_request_invalid")
  }
}

function requestInfo(transaction: DbLoginTransaction, approverIp: string | undefined): LoginRequestInfo {
  const requestNetwork = transaction.client.requestNetwork
  const approverNetwork = networkFingerprint(approverIp)
  return {
    // What the session will be created as, not what the device claimed.
    clientType: normalizeAuthClientType(transaction.client.clientType, "deviceApproval") ?? "unknown",
    deviceName: transaction.client.deviceName?.trim() || undefined,
    clientVersion: transaction.client.clientVersion?.trim() || undefined,
    osVersion: transaction.client.osVersion?.trim() || undefined,
    startedAt: transaction.createdAt,
    sameNetwork: requestNetwork !== undefined && approverNetwork !== undefined && requestNetwork === approverNetwork,
  }
}

export async function getLoginRequestForApproval(input: {
  link: string
  approver: DeviceApprover
  now?: Date
}): Promise<LoginRequestInfo> {
  const now = input.now ?? new Date()
  const { transaction } = await loadApprovableRequest({ link: input.link, approver: input.approver, now })
  return requestInfo(transaction, input.approver.ip)
}

/** Signs the requesting device in to the approver's account and returns its new session id. */
export async function acceptLoginRequest(input: {
  link: string
  approver: DeviceApprover
  now?: Date
}): Promise<{ sessionId: number }> {
  const now = input.now ?? new Date()
  const { transaction, capability } = await loadApprovableRequest({
    link: input.link,
    approver: input.approver,
    now,
  })

  await assertNotReplacingApprover(transaction, input.approver)
  let completed: Awaited<ReturnType<typeof completeHostedLogin>>
  try {
    completed = await completeHostedLogin({
      transactionId: transaction.id,
      account: { userId: input.approver.userId, method: "app_approval" },
      now,
      approval: {
        capability,
        startedAfter: new Date(now.getTime() - DEVICE_APPROVAL_WINDOW_MS),
      },
    })
  } catch (error) {
    // Lost a race under the row lock: rotated, expired or claimed meanwhile.
    if (error instanceof InlineError && error.type === "UNAUTHORIZED") {
      throw new DeviceApprovalError("login_request_expired")
    }
    throw error
  }
  if (completed.accountSessionId === undefined) throw new DeviceApprovalError("login_request_expired")
  log.info("Approved a device sign-in", {
    userId: input.approver.userId,
    approverSessionId: input.approver.sessionId,
    transactionId: transaction.id,
    sessionId: completed.accountSessionId,
    clientType: transaction.client.clientType,
  })
  return { sessionId: completed.accountSessionId }
}
