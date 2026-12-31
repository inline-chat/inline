import { beforeEach, describe, expect, it, mock } from "bun:test"
import { db } from "@in/server/db"
import { authDeliveryBudgets } from "@in/server/db/schema/authDeliveryBudgets"
import { setupTestLifecycle } from "../database"

const alerts: string[] = []
const record = (text: string) => { alerts.push(text) }
mock.module("@in/server/modules/bot-events", () => ({ sendBotEvent: record, sendInlineOnlyBotEvent: record }))
const { reserveOtpDelivery } = await import("@in/server/modules/auth/otpDeliveryBudget")

describe("shared OTP delivery budgets", () => {
  setupTestLifecycle()
  beforeEach(() => { alerts.length = 0 })
  const contact = { channel: "email" as const, contact: "synthetic@example.test", ip: "192.0.2.1" }

  it("permits only one concurrent reservation for a contact and stores no raw identity", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => reserveOtpDelivery(contact)))
    expect(results.filter(Boolean)).toHaveLength(1)
    const rows = await db.select().from(authDeliveryBudgets)
    expect(rows).toHaveLength(6)
    expect(rows.every((row) => row.attempts === 1)).toBe(true)
    expect(JSON.stringify(rows)).not.toContain(contact.contact)
    expect(JSON.stringify(rows)).not.toContain(contact.ip)
  })

  it("enforces cooldown/window and allows a later window", async () => {
    const start = Date.now()
    expect(await reserveOtpDelivery(contact, new Date(start))).toBe(true)
    expect(await reserveOtpDelivery(contact, new Date(start + 59_999))).toBe(false)
    for (let i = 1; i < 5; i++) expect(await reserveOtpDelivery(contact, new Date(start + i * 60_000))).toBe(true)
    expect(await reserveOtpDelivery(contact, new Date(start + 5 * 60_000))).toBe(false)
    expect(await reserveOtpDelivery(contact, new Date(start + 10 * 60_000))).toBe(true)
  })

  it("enforces the provider cap across contacts and rolls back other dimensions on rejection", async () => {
    const previous = process.env["AUTH_OTP_EMAIL_HOURLY_LIMIT"]
    process.env["AUTH_OTP_EMAIL_HOURLY_LIMIT"] = "2"
    try {
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserveOtpDelivery({ ...contact, contact: `${i}@example.test` })))
      expect(results.filter(Boolean)).toHaveLength(2)
      expect(await db.select().from(authDeliveryBudgets)).toHaveLength(10)
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "AUTH_OTP_EMAIL_HOURLY_LIMIT")
      else process.env["AUTH_OTP_EMAIL_HOURLY_LIMIT"] = previous
    }
  })

  const minutes = (count: number) => count * 60_000

  it("sends one network at most 20 email codes a day for an address and alerts once", async () => {
    const start = Date.now()
    for (let i = 0; i < 20; i++) expect(await reserveOtpDelivery(contact, new Date(start + minutes(i * 3)))).toBe(true)
    expect(alerts).toEqual([
      "Possible sign-in abuse: email synthetic@example.test\n20 codes sent in 24 hours\nlast ip: 192.0.2.1",
    ])
    expect(await reserveOtpDelivery(contact, new Date(start + minutes(60)))).toBe(false)
    expect(await reserveOtpDelivery({ ...contact, contact: "other@example.test" }, new Date(start + minutes(60)))).toBe(true)
    expect(await reserveOtpDelivery(contact, new Date(start + minutes(24 * 60) - 1))).toBe(false)
    expect(await reserveOtpDelivery(contact, new Date(start + minutes(24 * 60)))).toBe(true)
    expect(alerts).toHaveLength(1)
  })

  it("still sends codes to the person after a stranger used up their own 20", async () => {
    const start = Date.now()
    const stranger = (i: number) => ({ ...contact, ip: `2001:db8:0:1::${i.toString(16)}` })
    for (let i = 0; i < 20; i++) expect(await reserveOtpDelivery(stranger(i), new Date(start + minutes(i * 3)))).toBe(true)
    // A new address in the same IPv6 network is still the same stranger.
    expect(await reserveOtpDelivery(stranger(99), new Date(start + minutes(60)))).toBe(false)
    expect(await reserveOtpDelivery(contact, new Date(start + minutes(60)))).toBe(true)
  })

  it("alerts when many networks ask for one address, though none reaches its own limit", async () => {
    const start = Date.now()
    for (let i = 0; i < 24; i++) {
      expect(await reserveOtpDelivery({ ...contact, ip: `198.51.100.${i}` }, new Date(start + minutes(i * 3)))).toBe(true)
    }
    expect(alerts).toEqual([
      "Possible sign-in abuse: email synthetic@example.test\n20 codes sent in 24 hours\nlast ip: 198.51.100.19",
    ])
  })

  it("does not put the daily email limit on SMS codes", async () => {
    const start = Date.now()
    const phone = { channel: "sms" as const, contact: "+12025550123", ip: "192.0.2.1" }
    for (let i = 0; i < 22; i++) expect(await reserveOtpDelivery(phone, new Date(start + minutes(i * 3)))).toBe(true)
    expect(alerts).toEqual([])
  })

  it("alerts once when the shared hourly limit is nearly used up", async () => {
    const previous = process.env["AUTH_OTP_SMS_HOURLY_LIMIT"]
    process.env["AUTH_OTP_SMS_HOURLY_LIMIT"] = "10"
    try {
      const send = (i: number) => reserveOtpDelivery({ channel: "sms", contact: `+1202555010${i}`, ip: "192.0.2.1" })
      for (let i = 0; i < 7; i++) expect(await send(i)).toBe(true)
      expect(alerts).toEqual([])
      for (let i = 7; i < 10; i++) expect(await send(i)).toBe(true)
      expect(await reserveOtpDelivery({ channel: "sms", contact: "+12025550199" })).toBe(false)
      expect(alerts).toEqual([
        "Possible abuse, SMS sign-in codes running out: 8 of 10 sent this hour\nAt 10, nobody can get an SMS code until the hour is over.",
      ])
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "AUTH_OTP_SMS_HOURLY_LIMIT")
      else process.env["AUTH_OTP_SMS_HOURLY_LIMIT"] = previous
    }
  })
})
