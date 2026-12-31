import { beforeEach, describe, expect, mock, test } from "bun:test"
import { db } from "@in/server/db"
import { authDeliveryBudgets } from "@in/server/db/schema"
import { setupTestLifecycle } from "../setup"

const DEMO = "guess-limit-demo@example.com"
const DEMO_CODE = "246810"
const PHONE = "+12025550123"
const RIGHT = "654321"
const WRONG = "123456"

const env = await import("@in/server/env")
mock.module("@in/server/env", () => ({ ...env, DEMO_EMAIL: DEMO, DEMO_CODE }))

const alerts: string[] = []
const record = (text: string) => { alerts.push(text) }
mock.module("@in/server/modules/bot-events", () => ({ sendBotEvent: record, sendInlineOnlyBotEvent: record }))

const checked: string[] = []
let providerError: Error | undefined
mock.module("@in/server/libs/prelude", () => ({
  prelude: {
    checkCode: async (_phone: string, code: string) => {
      checked.push(code)
      if (providerError) throw providerError
      return { status: code === RIGHT ? "success" : "failure" }
    },
  },
}))

const { verifyEmailAccountProof, verifyPhoneAccountProof } = await import("@in/server/modules/auth/contactProof")
const { issueEmailLoginChallenge } = await import("@in/server/modules/auth/emailLoginChallenges")

const outcome = (attempt: Promise<unknown>) => attempt.then(() => "in", (error: { type?: string }) => error.type ?? "error")
const STRANGER = "198.51.100.9"
const PERSON = "192.0.2.7"
const phone = (code: string, ip = PERSON) => outcome(verifyPhoneAccountProof({ phoneNumber: PHONE, code }, ip))
const demo = (code: string, ip = PERSON, challengeToken?: string) =>
  outcome(verifyEmailAccountProof({ email: DEMO, code, ...(challengeToken ? { challengeToken } : {}) }, ip))
const times = (count: number, attempt: () => Promise<string>) => Promise.all(Array.from({ length: count }, attempt))
const count = (results: string[], value: string) => results.filter((result) => result === value).length

describe("wrong code limits", () => {
  setupTestLifecycle()
  beforeEach(() => {
    alerts.length = 0
    checked.length = 0
    providerError = undefined
  })

  test("a stranger gets 100 wrong SMS codes a day, even at once, and the person still signs in", async () => {
    const results = await times(120, () => phone(WRONG, STRANGER))
    expect(count(results, "SMS_CODE_INVALID")).toBe(100)
    expect(count(results, "FLOOD")).toBe(20)
    expect(checked).toHaveLength(100)
    expect(await phone(RIGHT, STRANGER)).toBe("FLOOD")
    expect(await phone(RIGHT)).toBe("in")
    expect(alerts).toEqual([
      `Possible sign-in abuse: phone ${PHONE}\n100 wrong codes in 24 hours\nlast ip: ${STRANGER}`,
    ])
  })

  test("wrong codes from many networks alert without refusing anyone", async () => {
    for (let network = 0; network < 11; network++) {
      expect(count(await times(10, () => phone(WRONG, `203.0.113.${network}`)), "SMS_CODE_INVALID")).toBe(10)
    }
    expect(alerts).toHaveLength(1)
    expect(await phone(RIGHT)).toBe("in")
  })

  test("right SMS codes and provider outages use nothing up", async () => {
    for (let i = 0; i < 12; i++) expect(await phone(RIGHT)).toBe("in")
    providerError = new Error("provider unavailable")
    for (let i = 0; i < 12; i++) expect(await phone(RIGHT)).toBe("error")
    expect(await db.select().from(authDeliveryBudgets)).toEqual([])
  })

  test("a check the provider refuses for too many guesses still counts", async () => {
    providerError = Object.assign(new Error("too many checks"), { status: 429 })
    expect(count(await times(102, () => phone(WRONG)), "FLOOD")).toBe(2)
    expect(alerts).toHaveLength(1)
  })

  test("a stranger cannot guess a demo code forever or lock out App Review", async () => {
    // Each email check waits up to a second, so all guesses go at once.
    expect(count(await times(104, () => demo(WRONG, STRANGER)), "EMAIL_CODE_INVALID")).toBe(100)
    expect(await demo(DEMO_CODE, STRANGER)).toBe("FLOOD")
    expect(await demo(DEMO_CODE)).toBe("in")
    expect(alerts).toEqual([
      `Possible sign-in abuse: email ${DEMO}\n100 wrong codes in 24 hours\nlast ip: ${STRANGER}`,
    ])
  })

  test("a demo account still signs in with its own code or an emailed one", async () => {
    expect(await demo(DEMO_CODE)).toBe("in")
    expect(count(await times(11, () => demo(DEMO_CODE)), "in")).toBe(11)
    const { code, challengeToken } = await issueEmailLoginChallenge({ email: DEMO })
    expect(await demo(code, PERSON, challengeToken)).toBe("in")
    expect(await db.select().from(authDeliveryBudgets)).toEqual([])
  })

  test("other addresses keep the per-code limit only", async () => {
    const guess = () => outcome(verifyEmailAccountProof({ email: "someone@example.com", code: DEMO_CODE }))
    expect(count(await times(12, guess), "EMAIL_CODE_INVALID")).toBe(12)
    expect(await db.select().from(authDeliveryBudgets)).toEqual([])
  })
})
