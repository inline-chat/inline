import { describe, expect, it } from "bun:test"
import { ipNetwork, limitSource, makeAbuseMonitor } from "./abuseAlerts"
import { ABUSE_SIGNALS, REPEAT_ALERT_AFTER, type AbuseSignal } from "./abuseAlerts.config"

const MINUTE = 60_000

const setup = () => {
  const alerts: { signal: AbuseSignal; text: string; summary: string }[] = []
  let nowMs = 0
  const record = makeAbuseMonitor({ alert: (alert) => alerts.push(alert), now: () => nowMs })
  return { alerts, record, wait: (ms: number) => { nowMs += ms } }
}

describe("abuse alerts", () => {
  it("reports failed admin sign-ins from different addresses together", () => {
    const { alerts, record } = setup()
    record("adminSignIn", { ip: "203.0.113.1" })
    record("adminSignIn", { ip: "203.0.113.2" })
    expect(alerts).toHaveLength(0)
    record("adminSignIn", { ip: "203.0.113.3" })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.text).toBe(
      "Possible abuse, failed admin sign-ins: 3 in 60 min\nlast from: 203.0.113.3\n" + ABUSE_SIGNALS.adminSignIn.next,
    )
  })

  it("counts each person apart, so many people inviting a few others is quiet", () => {
    const { alerts, record } = setup()
    for (let userId = 1; userId <= 50; userId++) {
      for (let i = 0; i < 5; i++) record("invites", { userId })
    }
    expect(alerts).toHaveLength(0)
    for (let i = 0; i < 15; i++) record("invites", { userId: 7 })
    expect(alerts.map((alert) => alert.text.split("\n")[1])).toEqual(["from: user 7"])
  })

  it("stays quiet when a busy sender keeps going just under the limit", () => {
    const { alerts, record, wait } = setup()
    for (let window = 0; window < 12; window++) {
      for (let i = 0; i < ABUSE_SIGNALS.messageFlood.alertAt - 1; i++) record("messageFlood", { userId: 1 })
      wait(10 * MINUTE)
    }
    expect(alerts).toHaveLength(0)
  })

  it("does not take one app stuck on an old token for guessing", () => {
    const { alerts, record } = setup()
    for (let i = 0; i < 500; i++) record("tokenGuessing", { ip: "203.0.113.1", distinct: "same" })
    expect(alerts).toHaveLength(0)
    for (let i = 0; i < 20; i++) record("tokenGuessing", { ip: "203.0.113.1", distinct: `token-${i}` })
    expect(alerts).toHaveLength(1)
  })

  it("alerts once, then again after two hours if it goes on", () => {
    const { alerts, record, wait } = setup()
    for (let minute = 0; minute < 119; minute++) {
      for (let i = 0; i < 10; i++) record("signedOutLookup", { ip: "203.0.113.1" })
      wait(MINUTE)
    }
    expect(alerts).toHaveLength(1)
    for (let minute = 0; minute < 5; minute++) {
      for (let i = 0; i < 10; i++) record("signedOutLookup", { ip: "203.0.113.1" })
      wait(MINUTE)
    }
    expect(alerts).toHaveLength(2)
    expect(alerts[1]!.summary).toContain("since the last alert")
  })

  it("adds up AI spend in dollars and names the last feature", () => {
    const { alerts, record } = setup()
    for (let i = 0; i < 9; i++) record("aiSpend", { amount: 0.11, what: "translation_text" })
    record("aiSpend", { amount: 0, what: "translation_text" })
    expect(alerts).toHaveLength(0)
    record("aiSpend", { amount: 0.05, what: "voice_message_transcription" })
    expect(alerts.map((alert) => alert.text)).toEqual([
      "Possible abuse, AI spend: $1.04 in 60 min\nlast call: voice_message_transcription\n" + ABUSE_SIGNALS.aiSpend.next,
    ])
  })

  it("goes off exactly at the number in the settings, for every alert", () => {
    for (const [name, settings] of Object.entries(ABUSE_SIGNALS)) {
      const { alerts, record } = setup()
      for (let i = 1; i < settings.alertAt; i++) record(name as AbuseSignal, { userId: 1 })
      expect(alerts).toHaveLength(0)
      record(name as AbuseSignal, { userId: 1 })
      expect(alerts.map((alert) => alert.signal)).toEqual([name as AbuseSignal])
      expect(settings.within).toBeLessThanOrEqual(REPEAT_ALERT_AFTER)
    }
  })

  it("keeps addresses and user ids out of the summary that goes to Telegram", () => {
    const { alerts, record } = setup()
    for (let i = 0; i < 50; i++) record("connectionFlood", { ip: "203.0.113.9" })
    for (let i = 0; i < 20; i++) record("invites", { userId: 4242 })
    expect(alerts).toHaveLength(2)
    for (const { summary } of alerts) expect(summary).not.toMatch(/203\.0\.113\.9|4242/)
  })
})

describe("ipNetwork", () => {
  it("counts one IPv6 network as one caller", () => {
    expect(ipNetwork("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64")
    expect(ipNetwork("2001:0DB8:0001:0002:0:0:0:9")).toBe("2001:db8:1:2::/64")
    expect(ipNetwork("2001:db8::1")).toBe("2001:db8:0:0::/64")
  })

  it("keeps IPv4 addresses, also when they are written as IPv6", () => {
    expect(ipNetwork("203.0.113.1")).toBe("203.0.113.1")
    expect(ipNetwork("::ffff:203.0.113.1")).toBe("203.0.113.1")
  })
})

describe("limitSource", () => {
  it("names the limit and the caller", () => {
    expect(limitSource("translate:42")).toEqual({ what: "translate", userId: 42, ip: undefined })
    expect(limitSource("oauth:endpoint:register:2001:db8::1")).toEqual({
      what: "oauth:endpoint:register", userId: undefined, ip: "2001:db8::1",
    })
  })

  it("never shows a contact, even a hashed one", () => {
    const source = limitSource("oauth:abuse:verify-email:email:9f2c41aa:203.0.113.1")
    expect(source).toEqual({ what: "oauth:abuse:verify-email:email", userId: undefined, ip: undefined })
  })
})
