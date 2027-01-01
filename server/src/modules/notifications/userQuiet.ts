import { getCachedUserName } from "@in/server/modules/cache/userNames"
import { getCachedUserSettings } from "@in/server/modules/cache/userSettings"
import { quietState } from "@in/server/modules/notifications/quiet"
import { Log } from "@in/server/utils/log"

const log = new Log("notifications.userQuiet")

/** Whether only urgent nudges may reach this user now. Unreadable settings never hold a notification back. */
export const isUserQuiet = async (userId: number, nowSeconds = Math.floor(Date.now() / 1_000)): Promise<boolean> => {
  try {
    const settings = (await getCachedUserSettings(userId))?.notifications
    if (!settings?.quietUntil && !settings?.quietHours?.enabled) return false
    const timeZone = settings.quietHours?.enabled ? (await getCachedUserName(userId))?.timeZone : undefined
    return quietState(settings, timeZone, nowSeconds).quiet
  } catch (error) {
    log.warn("Quiet state unavailable; not quiet", { error, userId })
    return false
  }
}
