import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { NODE_ENV } from "@in/server/env"
import { Log } from "@in/server/utils/log"

/**
 * Dev outbox: a maintenance shaft for local end-to-end verification (scripts/verify).
 *
 * With `INLINE_DEV_OUTBOX=<dir>` on a development server, emails and APNs pushes are written to
 * files in that directory instead of leaving the machine:
 *
 * - `emails.jsonl`: one line per email; `codes/<email>.txt` holds the latest sign-in code.
 * - `pushes.jsonl`: one line per APNs notification, with the device token, headers and the exact
 *   payload APNs gets. With `INLINE_DEV_OUTBOX_APNS=1` pushes also go to APNs (sandbox), so a
 *   simulator's real device token gets them through its notification service extension. Pushes for
 *   Android are written the same way, with the data the app gets; they also go to Google if the
 *   server has a key for that.
 *   Browser pushes are written before encryption, with the push service's host as the token, and
 *   never sent.
 *
 * Never active in production or tests, whatever the environment says.
 */
const log = new Log("devOutbox")

export const devOutboxDir = (env: Record<string, string | undefined> = process.env, nodeEnv = NODE_ENV) => {
  if (nodeEnv !== "development") return undefined
  const dir = env["INLINE_DEV_OUTBOX"]?.trim()
  return dir ? dir : undefined
}

/** Whether outbox pushes also go to APNs (sandbox in development), for real simulator delivery. */
export const devOutboxDeliversToApns = (env: Record<string, string | undefined> = process.env, nodeEnv = NODE_ENV) =>
  devOutboxDir(env, nodeEnv) !== undefined && env["INLINE_DEV_OUTBOX_APNS"] === "1"

const append = (dir: string, file: string, record: Record<string, unknown>) => {
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, file), JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n")
}

/** File name for an email address's latest code: lowercased, path characters removed. */
export const codeFileName = (email: string) => email.trim().toLowerCase().replace(/[^a-z0-9@._+-]/g, "_") + ".txt"

export const recordDevEmail = (
  input: { to: string; subject: string; text: string; code?: string },
  dir = devOutboxDir(),
): boolean => {
  if (!dir) return false
  try {
    append(dir, "emails.jsonl", input)
    if (input.code) {
      mkdirSync(join(dir, "codes"), { recursive: true })
      writeFileSync(join(dir, "codes", codeFileName(input.to)), input.code)
    }
    return true
  } catch (error) {
    log.error("Failed to write dev outbox email", { error })
    return false
  }
}

export type DevPushRecord = {
  userId: number
  sessionId: number
  token: string
  topic?: string
  headers: Record<string, unknown>
  payload: unknown
}

export const recordDevPush = (record: DevPushRecord, dir = devOutboxDir()): boolean => {
  if (!dir) return false
  try {
    append(dir, "pushes.jsonl", record)
    return true
  } catch (error) {
    log.error("Failed to write dev outbox push", { error })
    return false
  }
}
