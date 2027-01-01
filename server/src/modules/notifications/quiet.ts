import type { QuietHours, UserSettingsGeneral } from "@in/server/db/models/userSettings/types"

/**
 * While a user is quiet nothing rings and the badge is 0; only an urgent nudge gets through.
 * Zen (`quietUntil`) and the nightly `quietHours` are the two reasons, with one and the same effect.
 * Mirrors `QuietState` on Apple clients, which decide their own banners and badge.
 */
export type QuietState = {
  quiet: boolean
  /** The Unix second at which `quiet` next flips. Absent when nothing is set. */
  changesAt?: number
}

type QuietSettings = Pick<UserSettingsGeneral["notifications"], "quietUntil" | "quietHours">
type Span = { start: number; end: number }

export const quietState = (
  settings: QuietSettings | undefined,
  timeZone: string | null | undefined,
  nowSeconds: number,
): QuietState => {
  const spans = settings?.quietHours ? nightSpans(settings.quietHours, timeZone, nowSeconds) : []
  if (settings?.quietUntil) spans.push({ start: Number.NEGATIVE_INFINITY, end: settings.quietUntil })

  const covering = (at: number) => spans.filter((span) => span.start <= at && at < span.end)
  let end = nowSeconds
  // Zen can run into the night and the other way round: quiet ends when nothing covers the moment any more.
  for (let current = covering(end); current.length > 0; current = covering(end)) {
    end = Math.max(...current.map((span) => span.end))
  }
  if (end > nowSeconds) return { quiet: true, changesAt: end }

  const starts = spans.map((span) => span.start).filter((start) => start > nowSeconds)
  return starts.length > 0 ? { quiet: false, changesAt: Math.min(...starts) } : { quiet: false }
}

/** The nights around now, each from its start to its end in the user's time zone. */
const nightSpans = (hours: QuietHours, timeZone: string | null | undefined, nowSeconds: number): Span[] => {
  if (!hours.enabled || !timeZone || hours.startMinute === hours.endMinute) return []
  const today = localTime(nowSeconds, timeZone)
  if (!today) return []
  // An end before the start is the next morning.
  const endDay = hours.endMinute < hours.startMinute ? 1 : 0
  const skipUntil = hours.skipUntil ?? 0
  const spans: Span[] = []
  for (const day of [-1, 0, 1, 2]) {
    const start = instant({ ...today, day: today.day + day }, hours.startMinute, timeZone)
    const end = instant({ ...today, day: today.day + day + endDay }, hours.endMinute, timeZone)
    const from = Math.max(start, skipUntil)
    if (from < end) spans.push({ start: from, end })
  }
  return spans
}

type LocalDate = { year: number; month: number; day: number }

/** The Unix second at which a wall clock in `timeZone` shows this date and minute. */
const instant = (date: LocalDate, minute: number, timeZone: string): number => {
  const wall = Date.UTC(date.year, date.month - 1, date.day, 0, minute) / 1_000
  const guess = wall - offsetSeconds(wall, timeZone)
  // The clocks may change between the guess and the answer.
  const exact = wall - offsetSeconds(guess, timeZone)
  // A time the clocks skip has no answer and moves forward with them.
  return exact + offsetSeconds(exact, timeZone) === wall ? exact : guess
}

const offsetSeconds = (at: number, timeZone: string): number => {
  const local = localTime(at, timeZone)
  return local ? Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) / 1_000 - at : 0
}

const formatters = new Map<string, Intl.DateTimeFormat>()

const localTime = (
  at: number,
  timeZone: string,
): (LocalDate & { hour: number; minute: number; second: number }) | undefined => {
  try {
    let formatter = formatters.get(timeZone)
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone, hourCycle: "h23", calendar: "gregory", numberingSystem: "latn",
        year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
      })
      formatters.set(timeZone, formatter)
    }
    const parts = new Map(formatter.formatToParts(new Date(at * 1_000)).map((part) => [part.type, Number(part.value)]))
    const read = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? 0
    return {
      year: read("year"), month: read("month"), day: read("day"),
      hour: read("hour"), minute: read("minute"), second: read("second"),
    }
  } catch {
    // An unknown time zone has no nights.
    return undefined
  }
}
