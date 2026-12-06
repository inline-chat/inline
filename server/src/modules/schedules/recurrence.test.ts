import { describe, expect, test } from "bun:test"
import type { ScheduleRule } from "@in/server/db/schema/schedules"
import { countRunsBetween, localParts, nextRunAfter, ruleProblem, zonedTime } from "./recurrence"

const TORONTO = "America/Toronto"
const rule = (overrides: Partial<ScheduleRule>): ScheduleRule => ({
  frequency: "daily",
  interval: 1,
  weekdays: [],
  monthDays: [],
  minuteOfDay: 9 * 60,
  timeZone: TORONTO,
  startAt: Date.parse("2026-12-03T12:00:00Z"),
  ...overrides,
})
const iso = (time: number | undefined) => (time === undefined ? undefined : new Date(time).toISOString())

describe("zonedTime", () => {
  test("converts local wall time in winter and summer", () => {
    expect(iso(zonedTime(2026, 12, 4, 9 * 60, TORONTO))).toBe("2026-12-04T14:00:00.000Z")
    expect(iso(zonedTime(2026, 7, 4, 9 * 60, TORONTO))).toBe("2026-07-04T13:00:00.000Z")
  })

  test("a skipped spring-forward time lands after the jump", () => {
    // 2027-03-14 02:30 does not exist in Toronto; clocks go 02:00 -> 03:00 (07:00Z).
    const time = zonedTime(2027, 3, 14, 2 * 60 + 30, TORONTO)
    expect(time).toBeGreaterThanOrEqual(Date.parse("2027-03-14T07:00:00Z"))
    expect(localParts(time, TORONTO).hour).toBe(3)
  })

  test("a repeated fall-back hour resolves to its first occurrence", () => {
    // 2026-11-01 01:30 happens twice; the first is 05:30Z (EDT).
    expect(iso(zonedTime(2026, 11, 1, 90, TORONTO))).toBe("2026-11-01T05:30:00.000Z")
  })
})

describe("nextRunAfter", () => {
  test("daily keeps 9:00 local across the daylight-saving change", () => {
    const daily = rule({ startAt: Date.parse("2027-03-12T00:00:00Z") })
    const first = nextRunAfter(daily, daily.startAt)!
    const second = nextRunAfter(daily, first)!
    const third = nextRunAfter(daily, second)!
    expect([iso(first), iso(second), iso(third)]).toEqual([
      "2027-03-12T14:00:00.000Z",
      "2027-03-13T14:00:00.000Z",
      "2027-03-14T13:00:00.000Z",
    ])
  })

  test("weekdays skip the weekend", () => {
    // 2026-12-04 is a Friday.
    const weekdays = rule({ weekdays: [1, 2, 3, 4, 5] })
    const friday = nextRunAfter(weekdays, Date.parse("2026-12-03T15:00:00Z"))!
    expect(iso(friday)).toBe("2026-12-04T14:00:00.000Z")
    expect(iso(nextRunAfter(weekdays, friday))).toBe("2026-12-07T14:00:00.000Z")
  })

  test("weekly every two weeks on Monday and Thursday", () => {
    const weekly = rule({ frequency: "weekly", interval: 2, weekdays: [1, 4] })
    const runs: (string | undefined)[] = []
    let cursor = weekly.startAt
    for (let i = 0; i < 4; i += 1) {
      const next = nextRunAfter(weekly, cursor)!
      runs.push(iso(next))
      cursor = next
    }
    // Start week has Thursday Dec 3 (9:00 local is 14:00Z, after the 12:00Z start), then skip a week.
    expect(runs).toEqual([
      "2026-12-03T14:00:00.000Z",
      "2026-12-14T14:00:00.000Z",
      "2026-12-17T14:00:00.000Z",
      "2026-12-28T14:00:00.000Z",
    ])
  })

  test("monthly on the last day and on the 31st", () => {
    const last = rule({ frequency: "monthly", monthDays: [-1], startAt: Date.parse("2027-01-15T00:00:00Z") })
    const jan = nextRunAfter(last, last.startAt)!
    expect(iso(jan)).toBe("2027-01-31T14:00:00.000Z")
    expect(iso(nextRunAfter(last, jan))).toBe("2027-02-28T14:00:00.000Z")

    const thirtyFirst = rule({ frequency: "monthly", monthDays: [31], startAt: Date.parse("2027-01-15T00:00:00Z") })
    const first = nextRunAfter(thirtyFirst, thirtyFirst.startAt)!
    // February and April have no 31st; they are skipped, not moved.
    expect(iso(nextRunAfter(thirtyFirst, first))).toBe("2027-03-31T13:00:00.000Z")
  })

  test("hourly stays on its minute and interval", () => {
    const hourly = rule({ frequency: "hourly", interval: 2, minuteOfDay: 15 })
    const first = nextRunAfter(hourly, hourly.startAt)!
    expect(iso(first)).toBe("2026-12-03T12:15:00.000Z")
    expect(iso(nextRunAfter(hourly, first))).toBe("2026-12-03T14:15:00.000Z")
    expect(iso(nextRunAfter(hourly, Date.parse("2026-12-03T20:00:00Z")))).toBe("2026-12-03T20:15:00.000Z")
  })

  test("until ends the rule", () => {
    const ending = rule({ until: Date.parse("2026-12-05T00:00:00Z") })
    const first = nextRunAfter(ending, ending.startAt)!
    expect(iso(first)).toBe("2026-12-03T14:00:00.000Z")
    expect(iso(nextRunAfter(ending, first))).toBe("2026-12-04T14:00:00.000Z")
    expect(nextRunAfter(ending, nextRunAfter(ending, first)!)).toBeUndefined()
  })

  test("counts runs missed during downtime", () => {
    const daily = rule({})
    expect(countRunsBetween(daily, Date.parse("2026-12-03T15:00:00Z"), Date.parse("2026-12-07T15:00:00Z"))).toBe(4)
  })
})

describe("ruleProblem", () => {
  test("accepts a valid rule and names the first problem", () => {
    expect(ruleProblem(rule({}))).toBeUndefined()
    expect(ruleProblem(rule({ interval: 0 }))).toBe("interval")
    expect(ruleProblem(rule({ timeZone: "Mars/Olympus" }))).toBe("timeZone")
    expect(ruleProblem(rule({ weekdays: [8] }))).toBe("weekdays")
    expect(ruleProblem(rule({ frequency: "hourly", weekdays: [1] }))).toBe("weekdays")
    expect(ruleProblem(rule({ monthDays: [3] }))).toBe("monthDays")
    expect(ruleProblem(rule({ minuteOfDay: 1440 }))).toBe("minuteOfDay")
  })
})
