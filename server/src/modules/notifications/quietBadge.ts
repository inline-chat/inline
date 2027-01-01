import { db } from "@in/server/db"
import { UserSettingsModel } from "@in/server/db/models/userSettings"
import { userSettings } from "@in/server/db/schema"
import { sendBadgeToUser } from "@in/server/modules/notifications/sendToUser"
import { Log } from "@in/server/utils/log"
import { asc, lte } from "drizzle-orm"

const log = new Log("notifications.quietBadge")

/** The phone's badge follows 22:00 and 8:00 within this time. */
const SWEEP_INTERVAL_MS = 15_000
const MAX_SWEEP_BATCH = 200

/**
 * Updates the phone's badge when quiet starts or ends: 0 while quiet, the unread count after.
 *
 * Nothing else happens at 22:00 or 8:00, so the moment is stored with the settings
 * (`quiet_changes_at`). Claiming it moves it to the next change, so one server sends each update
 * and a moment missed during a restart is handled by the next sweep.
 */
export async function updateBadgeForQuietChange(userId: number, now = new Date()): Promise<boolean> {
  if (!(await UserSettingsModel.claimQuietChange(userId, now))) return false
  await sendBadgeToUser(userId)
  return true
}

export async function sweepQuietChanges(now = new Date()): Promise<number> {
  const due = await db
    .select({ userId: userSettings.userId })
    .from(userSettings)
    .where(lte(userSettings.quietChangesAt, now))
    .orderBy(asc(userSettings.quietChangesAt))
    .limit(MAX_SWEEP_BATCH)

  let updated = 0
  for (const { userId } of due) {
    try {
      if (await updateBadgeForQuietChange(userId, now)) updated += 1
    } catch (error) {
      log.warn("Could not update the badge for a quiet change", { userId, error })
    }
  }
  return updated
}

let timer: ReturnType<typeof setInterval> | undefined
let inFlight: Promise<unknown> | undefined

export function startQuietBadgeSweeper(): void {
  if (timer) return
  timer = setInterval(() => {
    if (inFlight) return
    inFlight = sweepQuietChanges()
      .catch((error: unknown) => log.warn("Quiet change sweep failed", { error }))
      .finally(() => {
        inFlight = undefined
      })
  }, SWEEP_INTERVAL_MS)
  timer.unref?.()
}

export async function stopQuietBadgeSweeper(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  await inFlight
}
