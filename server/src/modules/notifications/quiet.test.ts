import { describe, expect, test } from "bun:test"
import { quietState } from "./quiet"

const at = (iso: string) => Date.parse(iso) / 1_000
const nights = (startMinute: number, endMinute: number, skipUntil?: number) => ({
  quietHours: { enabled: true, startMinute, endMinute, skipUntil },
})
const evening = 22 * 60
const morning = 8 * 60

describe("quietState", () => {
  test("nothing set is not quiet and never changes", () => {
    expect(quietState(undefined, "UTC", at("2027-01-01T12:00:00Z"))).toEqual({ quiet: false })
    expect(quietState({}, null, at("2027-01-01T12:00:00Z"))).toEqual({ quiet: false })
  })

  test("Zen is quiet until its end, without a time zone", () => {
    const now = at("2027-01-01T12:00:00Z")
    expect(quietState({ quietUntil: now + 60 }, null, now)).toEqual({ quiet: true, changesAt: now + 60 })
    expect(quietState({ quietUntil: now }, null, now)).toEqual({ quiet: false })
    expect(quietState({ quietUntil: 0 }, null, now)).toEqual({ quiet: false })
  })

  test("a night runs over midnight in the user's time zone", () => {
    const settings = nights(evening, morning)
    // 21:59, 22:00, 03:00, 07:59 and 08:00 in New York (UTC-5).
    expect(quietState(settings, "America/New_York", at("2027-01-02T02:59:00Z"))).toEqual({
      quiet: false, changesAt: at("2027-01-02T03:00:00Z"),
    })
    for (const now of ["2027-01-02T03:00:00Z", "2027-01-02T08:00:00Z", "2027-01-02T12:59:00Z"]) {
      expect(quietState(settings, "America/New_York", at(now))).toEqual({
        quiet: true, changesAt: at("2027-01-02T13:00:00Z"),
      })
    }
    expect(quietState(settings, "America/New_York", at("2027-01-02T13:00:00Z"))).toEqual({
      quiet: false, changesAt: at("2027-01-03T03:00:00Z"),
    })
  })

  test("hours within one day work the same", () => {
    const settings = nights(13 * 60, 14 * 60 + 30)
    expect(quietState(settings, "UTC", at("2027-01-01T13:30:00Z"))).toEqual({
      quiet: true, changesAt: at("2027-01-01T14:30:00Z"),
    })
    expect(quietState(settings, "UTC", at("2027-01-01T15:00:00Z"))).toEqual({
      quiet: false, changesAt: at("2027-01-02T13:00:00Z"),
    })
  })

  test("off, equal hours and an unknown time zone have no nights", () => {
    const now = at("2027-01-01T23:00:00Z")
    expect(quietState({ quietHours: { enabled: false, startMinute: evening, endMinute: morning } }, "UTC", now)).toEqual({ quiet: false })
    expect(quietState(nights(evening, evening), "UTC", now)).toEqual({ quiet: false })
    expect(quietState(nights(evening, morning), null, now)).toEqual({ quiet: false })
    expect(quietState(nights(evening, morning), "Not/AZone", now)).toEqual({ quiet: false })
  })

  test("a night ended early stays ended, and the next one starts as usual", () => {
    const end = at("2027-01-02T08:00:00Z")
    const settings = nights(evening, morning, end)
    expect(quietState(settings, "UTC", at("2027-01-01T23:00:00Z"))).toEqual({
      quiet: false, changesAt: at("2027-01-02T22:00:00Z"),
    })
    expect(quietState(settings, "UTC", at("2027-01-02T22:00:00Z"))).toEqual({
      quiet: true, changesAt: at("2027-01-03T08:00:00Z"),
    })
  })

  test("Zen that runs into the night ends with the night", () => {
    const now = at("2027-01-01T21:55:00Z")
    expect(quietState({ ...nights(evening, morning), quietUntil: at("2027-01-01T22:10:00Z") }, "UTC", now)).toEqual({
      quiet: true, changesAt: at("2027-01-02T08:00:00Z"),
    })
  })

  test("nights keep their wall clock hours when the clocks change", () => {
    const settings = nights(evening, morning)
    // New York: clocks go forward on 2027-03-14 and back on 2027-11-07, both at 2:00.
    expect(quietState(settings, "America/New_York", at("2027-03-14T04:00:00Z")).changesAt).toBe(at("2027-03-14T12:00:00Z"))
    expect(quietState(settings, "America/New_York", at("2027-11-07T04:00:00Z")).changesAt).toBe(at("2027-11-07T13:00:00Z"))
  })
})
