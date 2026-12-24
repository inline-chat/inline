/**
 * The code step, kept for a reload. A phone drops the tab while its owner is in
 * the mail app reading the code, and a reload throws the page away: without
 * this the code just sent is useless.
 *
 * The app passes `sessionStorage`: the record belongs to this tab, survives its
 * reload and goes when the tab closes. It never holds a code the user typed;
 * the challenge token is worth nothing without the code from the message.
 */

import type { KeyValueStorage } from "./device"

/** Email challenges live ten minutes (emailLoginChallenges.ts:13); a code step older than that starts over. */
export const EMAIL_CODE_LIFETIME_MS = 10 * 60_000

export const PENDING_CODE_STORAGE_KEY = "inline:pending-code"

export type PendingCode = {
  method: "email" | "phone"
  step: "invite" | "code"
  /** The email or formatted number, as shown. */
  contact: string
  /** The email, or the number in E.164 form, as the server knows it. */
  address: string
  challengeToken: string | null
  existingUser: boolean | null
  /** The accepted access invite code. */
  inviteCode: string | null
  sentAt: number
  resendAt: number
}

export class PendingCodeStore {
  constructor(
    private readonly storage: KeyValueStorage,
    private readonly key = PENDING_CODE_STORAGE_KEY,
  ) {}

  save(pending: PendingCode) {
    try {
      this.storage.setItem(this.key, JSON.stringify({ version: 1, ...pending }))
    } catch {
      // Storage full or unavailable: a reload starts over, as without it.
    }
  }

  /** The code step to go back to, if the code can still be good. */
  load(now: number): PendingCode | null {
    try {
      const value = JSON.parse(this.storage.getItem(this.key) ?? "null") as Record<string, unknown> | null
      if (value?.["version"] !== 1) return null
      const { method, step, contact, address, challengeToken, existingUser, inviteCode, sentAt, resendAt } = value
      if (
        (method !== "email" && method !== "phone") ||
        (step !== "invite" && step !== "code") ||
        typeof contact !== "string" ||
        typeof address !== "string" ||
        typeof sentAt !== "number" ||
        typeof resendAt !== "number"
      ) {
        return null
      }
      const age = now - sentAt
      if (!(age >= 0 && age < EMAIL_CODE_LIFETIME_MS)) return null
      return {
        method,
        step,
        contact,
        address,
        challengeToken: typeof challengeToken === "string" ? challengeToken : null,
        existingUser: typeof existingUser === "boolean" ? existingUser : null,
        inviteCode: typeof inviteCode === "string" ? inviteCode : null,
        sentAt,
        resendAt,
      }
    } catch {
      return null
    }
  }

  clear() {
    try {
      this.storage.removeItem(this.key)
    } catch {
      // A record left behind is ignored once its code has expired.
    }
  }
}
