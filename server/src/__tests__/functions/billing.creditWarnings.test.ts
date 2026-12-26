import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "../../db"
import { billingEvents, billingSubscriptions, billingWalletEntries, members, spaces, users } from "../../db/schema"
import * as btcPrice from "../../modules/billing/btcPrice"
import { warnLowCredit } from "../../modules/billing/creditWarnings"
import { getBillingHandler } from "../../realtime/handlers/billing"
import { LowCreditTemplate } from "../../utils/email"
import { setupTestLifecycle, testUtils } from "../setup"

const DAY = 86_400_000
const now = new Date("2026-06-01T12:00:00Z")
const inDays = (days: number) => new Date(now.getTime() + days * DAY)

describe("plans paid from credit", () => {
  setupTestLifecycle()
  let spaceId: number
  let subId: number
  const email = mock(async (_input: { to: string; content: any }) => {})
  const team = mock((_text: string) => {})
  const send = { email, team } as unknown as NonNullable<Parameters<typeof warnLowCredit>[1]>
  const warn = (at = now) => warnLowCredit(at, send)
  const emailed = () => email.mock.calls.map(([input]) => input.to).sort()
  const credit = (amount: number, currency = "usd") => db.insert(billingWalletEntries).values({
    spaceId, currency, amount, kind: "admin_topup",
  })
  const join = async (address: string, role: "owner" | "admin" | "member", values: Partial<typeof users.$inferInsert> = {}) => {
    const user = await testUtils.createUser(address)
    await db.update(users).set({ pendingSetup: false, ...values }).where(eq(users.id, user.id))
    await db.insert(members).values({ userId: user.id, spaceId, role })
    return user
  }
  /** A $300-a-month plan paid through `paidThrough`, so $10 of credit is about a day. */
  const planFor = async (subject: { spaceId: number } | { userId: number }, paidThrough: Date, currency = "usd") => (await db.insert(billingSubscriptions).values({
    ...subject, plan: "business", interval: "none", funding: "wallet", status: "active", seats: 10, paidThrough,
    chargeCurrency: currency, chargeInterval: "month", chargeUsdCents: 30_000,
  }).returning())[0]!.id

  beforeEach(async () => {
    email.mockReset()
    team.mockReset()
    email.mockResolvedValue(undefined)
    spaceId = (await testUtils.createSpace("Acme"))!.id
    await join("owner@example.com", "owner", { firstName: "Sam" })
    await join("admin@example.com", "admin")
    await join("member@example.com", "member")
    subId = await planFor({ spaceId }, inDays(20))
  })
  afterEach(() => btcPrice.setBtcUsdForTests(null))

  test("owners and admins hear once at 30 days and once at 7, and so does the team", async () => {
    await warn(inDays(-15))
    expect(emailed()).toEqual([])
    await warn()
    await warn()
    expect(emailed()).toEqual(["admin@example.com", "owner@example.com"])
    expect(email.mock.calls.find(([input]) => input.to === "owner@example.com")![0].content).toEqual({
      template: "lowCredit", variables: { firstName: "Sam", spaceName: "Acme", plan: "Business", runsOut: inDays(20) },
    })
    expect(team.mock.calls).toEqual([['Low credit: "Acme" (Business) runs out around June 21, 2026. Emailed 2 of 2.']])
    await warn(inDays(14))
    await warn(inDays(15))
    expect(email).toHaveBeenCalledTimes(4)
    expect(team).toHaveBeenCalledTimes(2)
  })

  test("two servers sweeping together send one email each", async () => {
    await Promise.all([warn(), warn(), warn()])
    expect(emailed()).toEqual(["admin@example.com", "owner@example.com"])
    expect(team.mock.calls.map(([text]) => text.split(". ")[1])).toEqual(["Emailed 2 of 2."])
  })

  test("a plan renewed or replaced while an earlier one is being emailed is read again", async () => {
    const other = await testUtils.createUser("solo@example.com")
    await db.update(users).set({ pendingSetup: false }).where(eq(users.id, other.id))
    const second = await planFor({ userId: other.id }, inDays(0.5))
    await db.insert(billingWalletEntries).values({ userId: other.id, currency: "usd", amount: 30_000, kind: "admin_topup" })
    const during = async (change: () => Promise<unknown>) => {
      email.mockReset()
      email.mockImplementationOnce(async () => { await change() })
      await warn()
      return email.mock.calls.filter(([input]) => input.to === "solo@example.com").map(([input]) => input.content.variables.runsOut)
    }
    expect(await during(async () => {
      await db.insert(billingWalletEntries).values({ userId: other.id, currency: "usd", amount: -30_000, kind: "plan_charge", subscriptionId: second })
      await db.update(billingSubscriptions).set({ paidThrough: inDays(29.5) }).where(eq(billingSubscriptions.id, second))
    })).toEqual([inDays(29.5)])

    await db.delete(billingEvents)
    expect(await during(() => db.update(billingSubscriptions).set({ endedAt: now, status: "replaced" }).where(eq(billingSubscriptions.id, second)))).toEqual([])
  })

  test("a top-up that lasts stops the warnings, and they start over when it runs low", async () => {
    await warn()
    await credit(60_000)
    await warn()
    await warn(inDays(14))
    expect(email).toHaveBeenCalledTimes(2)
    await warn(inDays(55))
    expect(email).toHaveBeenCalledTimes(4)
  })

  test("a price that recovers after the last warning doesn't send the first one again", async () => {
    await db.update(billingSubscriptions).set({ chargeCurrency: "btc", paidThrough: inDays(2) }).where(eq(billingSubscriptions.id, subId))
    await credit(100_000, "btc")
    btcPrice.setBtcUsdForTests(() => 30_000) // $30 of $300: about 3 more days
    await warn()
    expect(email).toHaveBeenCalledTimes(2)
    btcPrice.setBtcUsdForTests(() => 120_000) // about 12 more days
    await warn()
    expect(email).toHaveBeenCalledTimes(2)
  })

  test("no bitcoin price means no guess, and the next sweep warns", async () => {
    await db.update(billingSubscriptions).set({ chargeCurrency: "btc" }).where(eq(billingSubscriptions.id, subId))
    await credit(10_000, "btc")
    btcPrice.setBtcUsdForTests(() => null)
    await warn()
    expect(email).not.toHaveBeenCalled()
    btcPrice.setBtcUsdForTests(() => 100_000)
    await warn()
    expect(email).toHaveBeenCalledTimes(2)
  })

  test("a failed email is tried again without repeating the others", async () => {
    email.mockImplementation(async (input) => { if (input.to === "owner@example.com") throw new Error("down") })
    await warn()
    expect(team.mock.calls[0]![0]).toContain("Emailed 1 of 2.")
    email.mockClear()
    email.mockResolvedValue(undefined)
    await warn()
    expect(emailed()).toEqual(["owner@example.com"])
    expect(team).toHaveBeenCalledTimes(1)
  })

  test("the team still hears when nobody can be emailed", async () => {
    await db.update(users).set({ email: null })
    await warn()
    expect(email).not.toHaveBeenCalled()
    expect(team.mock.calls[0]![0]).toContain("Emailed 0 of 2.")
  })

  test("deleted spaces, ended plans and plans that don't draw credit stay quiet", async () => {
    await db.update(spaces).set({ deleted: now }).where(eq(spaces.id, spaceId))
    await warn()
    await db.update(spaces).set({ deleted: null })
    await db.update(billingSubscriptions).set({ endedAt: now })
    await warn()
    await db.update(billingSubscriptions).set({ endedAt: null, chargeCurrency: null, chargeInterval: null })
    await warn()
    expect(email).not.toHaveBeenCalled()
    expect(await db.select().from(billingEvents)).toEqual([])
  })

  test("a personal plan warns the person", async () => {
    await db.update(billingSubscriptions).set({ endedAt: now })
    const user = await testUtils.createUser("solo@example.com")
    await db.update(users).set({ pendingSetup: false }).where(eq(users.id, user.id))
    await planFor({ userId: user.id }, inDays(5))
    await warn()
    expect(emailed()).toEqual(["solo@example.com"])
  })

  test("the plan screen gets the price, the period and how long the credit lasts", async () => {
    const [admin] = await db.select().from(users).where(eq(users.email, "admin@example.com"))
    const read = async () => (await getBillingHandler({}, { userId: admin!.id, isBot: false } as any)).spaces[0]!
    const paidThrough = inDays(20)
    const seconds = (date: Date) => BigInt(date.getTime() / 1000)

    // Used up: the credit still shows, and it ends with the time already paid for.
    expect(await read()).toMatchObject({
      subscription: { plan: "business", interval: "month", funding: "wallet", seats: 10, renewalUsdCents: 30_000n, paidThrough: seconds(paidThrough) },
      wallet: { usdCents: 0n, coversUntil: seconds(paidThrough) },
    })
    await credit(30_000)
    expect((await read()).wallet).toMatchObject({ usdCents: 30_000n, coversUntil: seconds(new Date("2026-07-21T12:00:00Z")) })

    // Bitcoin credit is estimated at today's price, and left out without one.
    await db.update(billingSubscriptions).set({ chargeCurrency: "btc" }).where(eq(billingSubscriptions.id, subId))
    await credit(300_000, "btc")
    btcPrice.setBtcUsdForTests(() => 100_000)
    expect((await read()).wallet).toMatchObject({ usdCents: 30_000n, btcSats: 300_000n, coversUntil: seconds(new Date("2026-07-21T12:00:00Z")) })
    btcPrice.setBtcUsdForTests(() => null)
    expect((await read()).wallet?.coversUntil).toBeUndefined()

    // A price fixed in bitcoin has no fixed dollar price.
    await db.update(billingSubscriptions).set({ chargeAmount: 300_000 }).where(eq(billingSubscriptions.id, subId))
    expect((await read()).subscription?.renewalUsdCents).toBeUndefined()
    expect((await read()).wallet?.coversUntil).toBe(seconds(new Date("2026-07-21T12:00:00Z")))
  })

  test("a price source that hangs holds the plan screen up once, briefly", async () => {
    const [admin] = await db.select().from(users).where(eq(users.email, "admin@example.com"))
    await db.update(billingSubscriptions).set({ chargeCurrency: "btc" }).where(eq(billingSubscriptions.id, subId))
    await credit(300_000, "btc")
    await planFor({ userId: admin!.id }, inDays(20), "btc")
    await db.insert(billingWalletEntries).values({ userId: admin!.id, currency: "btc", amount: 300_000, kind: "btc_topup" })
    const hang = spyOn(btcPrice, "btcUsdSpot").mockImplementation(() => new Promise(() => {}))
    const started = performance.now()
    const result = await getBillingHandler({}, { userId: admin!.id, isBot: false } as any)
    hang.mockRestore()
    expect(performance.now() - started).toBeLessThan(2_500)
    expect(result.me!.wallet).toMatchObject({ btcSats: 300_000n, coversUntil: undefined })
    expect(result.spaces[0]!.wallet).toMatchObject({ btcSats: 300_000n, coversUntil: undefined })
  })

  test("other plans keep their period and get no credit dates", async () => {
    const [admin] = await db.select().from(users).where(eq(users.email, "admin@example.com"))
    await db.update(billingSubscriptions).set({ funding: "comp", chargeCurrency: null, chargeInterval: null, chargeUsdCents: null }).where(eq(billingSubscriptions.id, subId))
    const [space] = (await getBillingHandler({}, { userId: admin!.id, isBot: false } as any)).spaces
    expect(space!.subscription).toMatchObject({ interval: "none", funding: "comp" })
    expect(space!.subscription!.renewalUsdCents).toBeUndefined()
    expect(space!.wallet).toBeUndefined()
  })

  test("the email says what happens and what to do", () => {
    const runsOut = new Date("2027-02-24T06:00:00Z")
    expect(LowCreditTemplate({ firstName: "Sam", spaceName: "Acme", plan: "Business", runsOut })).toEqual({
      subject: `Credit for "Acme" runs out around February 24`,
      text: `Hey Sam,

"Acme" is on the Inline Business plan, paid from credit. The credit lasts until about February 24, 2027. After that, the space moves to the Free plan.

To add credit, just reply to this email.

Inline Team`,
    })
    expect(LowCreditTemplate({ firstName: undefined, spaceName: undefined, plan: "Pro", runsOut }).text)
      .toContain("Your account is on the Inline Pro plan, paid from credit. The credit lasts until about February 24, 2027. After that, your account moves to the Free plan.")
  })
})
