/**
 * The text on files, voice messages and video badges.
 *
 * Mac parity:
 * - File sizes: `ByteCountFormatter` with `.file` style (`InlineKit/Files/FileHelpers.swift`):
 *   decimal units (1 KB = 1000 bytes), bytes, KB with no decimals, MB with
 *   one, GB with two. Numbers go through `Intl.NumberFormat`; unit labels are
 *   the Mac's.
 * - Durations: `m:ss`, `h:mm:ss` from one hour (`NewVideoView.swift`,
 *   `VoiceMessageBubble.swift`).
 */

export type FormatLocale = string | readonly string[] | undefined

const numberFormat = (locale: FormatLocale, fractionDigits: number): Intl.NumberFormat => {
  const options: Intl.NumberFormatOptions = { maximumFractionDigits: fractionDigits, minimumFractionDigits: 0 }
  try {
    return new Intl.NumberFormat(locale as string | string[] | undefined, options)
  } catch {
    return new Intl.NumberFormat(undefined, options)
  }
}

const byteUnits = [
  { label: "KB", factor: 1e3, digits: 0 },
  { label: "MB", factor: 1e6, digits: 1 },
  { label: "GB", factor: 1e9, digits: 2 },
] as const

/** "512 bytes", "52 KB", "9.5 MB", "1.25 GB". Negative or non-finite sizes are 0. */
export const formatFileSize = (bytes: number, locale?: FormatLocale): string => {
  const value = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0
  if (value < 1000) return `${numberFormat(locale, 0).format(value)} ${value === 1 ? "byte" : "bytes"}`
  for (let index = 0; index < byteUnits.length; index += 1) {
    const unit = byteUnits[index]
    if (!unit) break
    const scaled = value / unit.factor
    const rounded = Math.round(scaled * 10 ** unit.digits) / 10 ** unit.digits
    if (rounded < 1000 || index === byteUnits.length - 1) {
      return `${numberFormat(locale, unit.digits).format(rounded)} ${unit.label}`
    }
  }
  return `${value} bytes`
}

/** "0:07", "1:15", "1:02:03". Rounds to whole seconds; negative or non-finite is 0. */
export const formatDuration = (seconds: number): string => {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const two = (value: number) => String(value).padStart(2, "0")
  return hours > 0 ? `${hours}:${two(minutes)}:${two(secs)}` : `${minutes}:${two(secs)}`
}
