/**
 * A direct chat's peer's local time for the chat header (Mac
 * `TimeZoneFormatter.formatTimeZoneInfo`): "3:42 PM (+2 hr)", the hour
 * difference from the viewer with one decimal when not whole ("+5.5 hr").
 * Nothing when the zones are the same, a zone is unknown, or the offsets
 * match (same time, another name). Pure: the caller passes the moment.
 */

/** Minutes east of UTC for `timeZone` at `date`. */
export const zoneOffsetMinutes = (timeZone: string, date: Date): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(date)
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"))
  return Math.round((asUtc - Math.floor(date.getTime() / 60_000) * 60_000) / 60_000)
}

export const peerLocalTime = (
  peerTimeZone: string | undefined,
  viewerTimeZone: string,
  now: Date,
  locale?: string,
): string | undefined => {
  if (!peerTimeZone || peerTimeZone === viewerTimeZone) return undefined
  let difference: number
  let time: string
  try {
    difference = (zoneOffsetMinutes(peerTimeZone, now) - zoneOffsetMinutes(viewerTimeZone, now)) / 60
    time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: peerTimeZone }).format(now)
  } catch {
    // An unknown zone name.
    return undefined
  }
  if (difference === 0) return undefined
  const rounded = Math.round(difference * 10) / 10
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return `${time} (${rounded > 0 ? "+" : ""}${text} hr)`
}
