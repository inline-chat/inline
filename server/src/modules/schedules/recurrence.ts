import type { ScheduleRule } from "@in/server/db/schema/schedules"

/**
 * Calendar rules in an IANA time zone, so 9:00 stays 9:00 local time across daylight-saving
 * changes. Uses Intl only; times are Unix milliseconds.
 */

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** Far enough for any rule we accept (monthly every 12 months on the 31st). */
const MAX_SCAN_DAYS = 4 * 366 + 31

export const MIN_HOURLY_INTERVAL = 1
export const MAX_INTERVAL = 365

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

const formatters = new Map<string, Intl.DateTimeFormat>()
const formatter = (timeZone: string): Intl.DateTimeFormat => {
  let found = formatters.get(timeZone)
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    })
    formatters.set(timeZone, found)
  }
  return found
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.length > 64) return false
  try {
    formatter(timeZone)
    return true
  } catch {
    return false
  }
}

export function localParts(time: number, timeZone: string): LocalParts {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {}
  for (const part of formatter(timeZone).formatToParts(new Date(time))) parts[part.type] = part.value
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday ?? ""] ?? 1,
  }
}

const offsetAt = (time: number, timeZone: string): number => {
  const p = localParts(time, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
  return asUtc - Math.floor(time / 60_000) * 60_000
}

/**
 * The instant a local wall time happens. A time skipped by a daylight-saving jump lands just after
 * the jump (2:30 becomes 3:30); a repeated hour resolves to its first occurrence.
 */
export function zonedTime(year: number, month: number, day: number, minuteOfDay: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60)
  const first = wall - offsetAt(wall, timeZone)
  const second = wall - offsetAt(first, timeZone)
  if (second === first) return first
  // Two candidates: inside a gap or an overlap. Prefer the earlier one that reads back as the wall
  // time (overlap); otherwise the later one (gap).
  const early = Math.min(first, second)
  const late = Math.max(first, second)
  const read = localParts(early, timeZone)
  const readWall = Date.UTC(read.year, read.month - 1, read.day, read.hour, read.minute)
  return readWall === wall ? early : late
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate()
const dayNumber = (year: number, month: number, day: number) => Math.floor(Date.UTC(year, month - 1, day) / DAY_MS)

export type RuleProblem =
  | "frequency"
  | "interval"
  | "weekdays"
  | "monthDays"
  | "minuteOfDay"
  | "timeZone"
  | "until"
  | "count"

export function ruleProblem(rule: ScheduleRule): RuleProblem | undefined {
  if (!["hourly", "daily", "weekly", "monthly"].includes(rule.frequency)) return "frequency"
  if (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > MAX_INTERVAL) return "interval"
  if (rule.frequency === "hourly" && rule.interval < MIN_HOURLY_INTERVAL) return "interval"
  if (rule.weekdays.length > 7 || rule.weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
    return "weekdays"
  }
  if (rule.frequency !== "weekly" && rule.frequency !== "daily" && rule.weekdays.length > 0) return "weekdays"
  if (
    rule.monthDays.length > 31 ||
    rule.monthDays.some((day) => !Number.isInteger(day) || (day !== -1 && (day < 1 || day > 31))) ||
    (rule.frequency !== "monthly" && rule.monthDays.length > 0)
  ) {
    return "monthDays"
  }
  if (!Number.isInteger(rule.minuteOfDay) || rule.minuteOfDay < 0 || rule.minuteOfDay >= 24 * 60) return "minuteOfDay"
  if (!isValidTimeZone(rule.timeZone)) return "timeZone"
  if (rule.until !== undefined && rule.until <= rule.startAt) return "until"
  if (rule.count !== undefined && (!Number.isInteger(rule.count) || rule.count < 1)) return "count"
  return undefined
}

/** First run strictly after `after` (and not before the rule's start), or undefined when there is none. */
export function nextRunAfter(rule: ScheduleRule, after: number): number | undefined {
  const floor = Math.max(after + 1, rule.startAt)
  const next = rule.frequency === "hourly" ? nextHourly(rule, floor) : nextCalendar(rule, floor)
  if (next === undefined) return undefined
  if (rule.until !== undefined && next > rule.until) return undefined
  return next
}

/** Runs due in (after, until], counted without materializing them; capped at `limit`. */
export function countRunsBetween(rule: ScheduleRule, after: number, until: number, limit = 1000): number {
  let count = 0
  let cursor = after
  while (count < limit) {
    const next = nextRunAfter(rule, cursor)
    if (next === undefined || next > until) break
    count += 1
    cursor = next
  }
  return count
}

function nextHourly(rule: ScheduleRule, floor: number): number {
  // Anchor: the first instant at or after the start whose local minute is the rule's minute.
  const minute = rule.minuteOfDay % 60
  const startMinute = Math.floor(rule.startAt / 60_000) * 60_000
  const startLocalMinute = localParts(startMinute, rule.timeZone).minute
  const delta = (minute - startLocalMinute + 60) % 60
  const anchor = startMinute + delta * 60_000 + (startMinute < rule.startAt && delta === 0 ? HOUR_MS : 0)
  const step = rule.interval * HOUR_MS
  if (floor <= anchor) return anchor
  return anchor + Math.ceil((floor - anchor) / step) * step
}

function nextCalendar(rule: ScheduleRule, floor: number): number | undefined {
  const start = localParts(rule.startAt, rule.timeZone)
  const startDay = dayNumber(start.year, start.month, start.day)
  const weekdays = rule.weekdays.length > 0 ? rule.weekdays : rule.frequency === "weekly" ? [start.weekday] : []
  const monthDays = rule.monthDays.length > 0 ? rule.monthDays : [start.day]
  // Weeks count from the Monday of the start's week.
  const startWeek = Math.floor((startDay - (start.weekday - 1) + 3) / 7)

  const from = localParts(floor, rule.timeZone)
  let cursor = Date.UTC(from.year, from.month - 1, from.day)
  // A day before, so a run late on the previous local day isn't missed near a zone boundary.
  cursor -= DAY_MS
  for (let i = 0; i < MAX_SCAN_DAYS; i += 1, cursor += DAY_MS) {
    const date = new Date(cursor)
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth() + 1
    const day = date.getUTCDate()
    const weekday = ((date.getUTCDay() + 6) % 7) + 1
    const dayIndex = dayNumber(year, month, day)
    if (dayIndex < startDay) continue

    if (rule.frequency === "daily") {
      if ((dayIndex - startDay) % rule.interval !== 0) continue
      if (weekdays.length > 0 && !weekdays.includes(weekday)) continue
    } else if (rule.frequency === "weekly") {
      const week = Math.floor((dayIndex - (weekday - 1) + 3) / 7)
      if ((week - startWeek) % rule.interval !== 0) continue
      if (!weekdays.includes(weekday)) continue
    } else {
      const months = (year - start.year) * 12 + (month - start.month)
      if (months % rule.interval !== 0) continue
      const last = daysInMonth(year, month)
      if (!monthDays.some((wanted) => (wanted === -1 ? day === last : wanted === day))) continue
    }

    const candidate = zonedTime(year, month, day, rule.minuteOfDay, rule.timeZone)
    if (candidate >= floor) return candidate
  }
  return undefined
}

/** Shortest gap between runs, used for the minimum-interval rule. */
export function minimumGapMs(rule: ScheduleRule): number {
  if (rule.frequency === "hourly") return rule.interval * HOUR_MS
  if (rule.frequency === "daily") return rule.interval * DAY_MS
  if (rule.frequency === "weekly") return rule.weekdays.length > 1 ? DAY_MS : rule.interval * 7 * DAY_MS
  return DAY_MS
}
