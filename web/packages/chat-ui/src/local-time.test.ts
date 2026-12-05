import { describe, expect, it } from "vitest"
import { peerLocalTime, zoneOffsetMinutes } from "./local-time"

const noonUtc = new Date(Date.UTC(2026, 0, 15, 12, 0))

describe("peerLocalTime (Mac TimeZoneFormatter)", () => {
  it("shows the peer's time and the hour difference", () => {
    expect(peerLocalTime("Asia/Tokyo", "Europe/London", noonUtc, "en-US")).toBe("9:00 PM (+9 hr)")
    expect(peerLocalTime("America/New_York", "Europe/London", noonUtc, "en-US")).toBe("7:00 AM (-5 hr)")
    expect(peerLocalTime("Asia/Kolkata", "Europe/London", noonUtc, "en-US")).toBe("5:30 PM (+5.5 hr)")
  })

  it("shows nothing for the same zone, the same offset, no zone or an unknown one", () => {
    expect(peerLocalTime("Europe/London", "Europe/London", noonUtc)).toBeUndefined()
    expect(peerLocalTime("Africa/Abidjan", "Europe/London", noonUtc)).toBeUndefined()
    expect(peerLocalTime(undefined, "Europe/London", noonUtc)).toBeUndefined()
    expect(peerLocalTime("Not/AZone", "Europe/London", noonUtc)).toBeUndefined()
  })

  it("follows daylight saving", () => {
    expect(zoneOffsetMinutes("America/New_York", new Date(Date.UTC(2026, 6, 1, 12)))).toBe(-240)
    expect(zoneOffsetMinutes("America/New_York", noonUtc)).toBe(-300)
  })
})
