import { describe, expect, test } from "bun:test"
import { isNight } from "./nightSchedule"

const evening = 22 * 60
const morning = 8 * 60
const night = (startMinute = evening, endMinute = morning) => ({ enabled: true, startMinute, endMinute })
const at = (iso: string) => new Date(iso)

describe("isNight", () => {
  test("runs over midnight on the user's own clock", () => {
    // 21:59, 22:00, 3:00, 7:59 and 8:00 in New York (UTC-5).
    expect(isNight(night(), "America/New_York", at("2027-01-02T02:59:00Z"))).toBe(false)
    expect(isNight(night(), "America/New_York", at("2027-01-02T03:00:00Z"))).toBe(true)
    expect(isNight(night(), "America/New_York", at("2027-01-02T08:00:00Z"))).toBe(true)
    expect(isNight(night(), "America/New_York", at("2027-01-02T12:59:00Z"))).toBe(true)
    expect(isNight(night(), "America/New_York", at("2027-01-02T13:00:00Z"))).toBe(false)
    // The same moment in Tehran is the morning.
    expect(isNight(night(), "Asia/Tehran", at("2027-01-02T08:00:00Z"))).toBe(false)
  })

  test("keeps to the clock when it changes", () => {
    // 7:30 in New York, before and after daylight saving starts on 14 March 2027.
    expect(isNight(night(), "America/New_York", at("2027-03-13T12:30:00Z"))).toBe(true)
    expect(isNight(night(), "America/New_York", at("2027-03-15T11:30:00Z"))).toBe(true)
    expect(isNight(night(), "America/New_York", at("2027-03-15T12:30:00Z"))).toBe(false)
  })

  test("can start after midnight", () => {
    expect(isNight(night(60, 420), "UTC", at("2027-01-01T00:59:00Z"))).toBe(false)
    expect(isNight(night(60, 420), "UTC", at("2027-01-01T01:00:00Z"))).toBe(true)
    expect(isNight(night(60, 420), "UTC", at("2027-01-01T07:00:00Z"))).toBe(false)
  })

  test("is never while off, or with the same start and end", () => {
    expect(isNight({ ...night(), enabled: false }, "UTC", at("2027-01-01T23:00:00Z"))).toBe(false)
    expect(isNight(night(evening, evening), "UTC", at("2027-01-01T22:00:00Z"))).toBe(false)
  })
})
