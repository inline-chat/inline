import type { NightSchedule } from "@in/server/db/models/userSettings/types"
import { getCachedUserName } from "@in/server/modules/cache/userNames"

/** Whether the schedule covers this moment on a clock in the user's time zone. */
export const isNight = (schedule: NightSchedule, timeZone: string, at: Date): boolean => {
  const { enabled, startMinute, endMinute } = schedule
  if (!enabled) return false
  const minute = minuteOfDay(timeZone, at)
  if (startMinute <= endMinute) return startMinute <= minute && minute < endMinute
  return minute >= startMinute || minute < endMinute
}

export const isNightForUser = async (
  userId: number,
  schedule: NightSchedule | undefined,
  at = new Date(),
): Promise<boolean> => {
  if (!schedule?.enabled) return false
  // The one the user picked by hand, or else their device's.
  const timeZone = (await getCachedUserName(userId))?.timeZone
  return timeZone ? isNight(schedule, timeZone, at) : false
}

const minuteOfDay = (timeZone: string, at: Date): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", hour: "numeric", minute: "numeric",
  }).formatToParts(at)
  const read = (type: "hour" | "minute") => Number(parts.find((part) => part.type === type)?.value)
  return read("hour") * 60 + read("minute")
}
