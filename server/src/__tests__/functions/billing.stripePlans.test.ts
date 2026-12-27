import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "../../db"
import { billingEvents, billingOrders, billingSubscriptions, billingTeamSeats, billingWalletEntries, members, spaces, users } from "../../db/schema"
import { adminEndPlan, adminSetPlan } from "../../modules/billing/admin"
import * as teamChat from "../../modules/bot-events"
import { setBtcUsdForTests } from "../../modules/billing/btcPrice"
import { checkoutService, CheckoutServiceError, type CheckoutConfig, type CheckoutSubscriptionInfo } from "../../modules/billing/checkoutClient"
import { recoverPendingCheckouts } from "../../modules/billing/recovery"
import { reportOwedRefunds } from "../../modules/billing/refunds"
import {
  applyNotification, createCheckout, createPortal, salesOpen, setBillingOpenForTests, setCheckoutConfigForTests, reviewTeamSeats, sweepBilling, sweepTeamSeats, syncSeats,
} from "../../modules/billing/service"
import { recheckStripePlans, stopEndedPlans } from "../../modules/billing/stripePlans"
import { handler as deleteSpace } from "../../methods/deleteSpace"
import { getBillingHandler } from "../../realtime/handlers/billing"
import { setupTestLifecycle, testUtils } from "../setup"

const DAY = 86_400
const config: CheckoutConfig = {
  baseUrl: "https://checkout.example", appId: "inline", live: true, annualSeatReviews: true,
  apiToken: "t".repeat(40), webhookSecret: "s".repeat(40), plans: ["pro-monthly", "pro-yearly", "team-monthly", "team-yearly"],
}
const context = (userId: number) => ({ userId, sessionId: 1, connectionId: "stripe-plans", sendRaw: () => {}, sendRpcReply: () => {} })
const nowS = () => Math.floor(Date.now() / 1000)

describe("plans Stripe owns", () => {
  setupTestLifecycle()
  let userId: number
  let serial = 0
  let reads: string[] = []
  let writes: string[] = []
  let cancelFails = false
  /** Orders the team was told to refund, and the ones a test expects. Compared after every test. */
  let refunds: string[] = []
  let owed: string[] = []
  const remotes = new Map<string, CheckoutSubscriptionInfo>()
  const spies: { mockRestore: () => void }[] = []

  const change = (id: string, values: Partial<CheckoutSubscriptionInfo>) => {
    const next = { ...remotes.get(id)!, ...values }
    remotes.set(id, next)
    return structuredClone(next)
  }

  beforeEach(async () => {
    remotes.clear()
    reads = []
    writes = []
    cancelFails = false
    refunds = []
    owed = []
    setCheckoutConfigForTests(config)
    setBillingOpenForTests(true)
    userId = (await testUtils.createUser(`buyer${++serial}@customer.example`)).id
    spies.push(
      spyOn(teamChat, "sendInlineOnlyBotEvent").mockImplementation((text) => {
        const order = /^Refund needed: \S+ order (\S+) /.exec(text)?.[1]
        if (order) refunds.push(order)
      }),
      spyOn(checkoutService, "createSession").mockImplementation(async (_, input) => ({
        id: `cs_live_${input.orderId.replace(/[^A-Za-z0-9]/g, "")}`, url: `https://checkout.stripe.com/${input.orderId}`,
        status: "open", paymentStatus: "unpaid", subscriptionId: null, paymentIntentId: null, orderId: input.orderId, plan: input.plan,
      })),
      spyOn(checkoutService, "getSubscription").mockImplementation(async (_, id) => {
        reads.push(id)
        const remote = remotes.get(id)
        if (!remote) throw new CheckoutServiceError(404, "not_found")
        return structuredClone(remote)
      }),
      spyOn(checkoutService, "cancelSubscription").mockImplementation(async (_, id, input) => {
        const remote = remotes.get(id)!
        expect(input).toEqual({ orderId: remote.orderId!, plan: remote.plan! })
        if (cancelFails) throw new CheckoutServiceError(502, "stripe_request_failed")
        writes.push(`cancel:${id}`)
        return change(id, { status: "canceled" })
      }),
      spyOn(checkoutService, "setRenewalSeats").mockImplementation(async (_, id, input) => {
        if (remotes.get(id)!.quantity !== input.target) writes.push(`renew:${id}:${input.target}/${input.paid}`)
        return change(id, { quantity: input.target })
      }),
      spyOn(checkoutService, "stopEmptyRenewal").mockImplementation(async (_, id) => {
        writes.push(`stop:${id}`)
        return change(id, { cancelAtPeriodEnd: true })
      }),
      spyOn(checkoutService, "createPortal").mockImplementation(async () => ({ url: "https://billing.stripe.com/x" })),
    )
  })
  afterEach(() => {
    setBtcUsdForTests(null)
    for (const spy of spies.splice(0)) spy.mockRestore()
    setCheckoutConfigForTests(undefined)
    setBillingOpenForTests(undefined)
    expect(refunds).toEqual(owed)
  })

  const invoice = (id: string, start: number, end: number, quantity = 1, reason = "subscription_cycle") => ({
    id, reason, status: "paid", periodStart: start, periodEnd: end, quantity, previousQuantity: null, paidAt: start + 60, paymentIntentId: `pi_${id.slice(3)}`,
  })
  const send = (type: string, orderId: string, plan: string, sub: string, extra: Record<string, unknown> = {}) =>
    applyNotification(config, { id: `evt_${++serial}`, type, created: nowS(), livemode: true, appId: "inline", orderId, plan, objectId: sub, subscriptionId: sub, ...extra } as never)
  /** Pays order `orderId` with a new subscription whose first period ends at `endsAt`. */
  const pay = (orderId: string, plan: string, sub: string, endsAt: number, quantity = 1) => {
    const first = invoice(`in_${sub.slice(4)}1`, endsAt - (plan.endsWith("yearly") ? 365 : 30) * DAY, endsAt, quantity, "subscription_create")
    remotes.set(sub, { id: sub, orderId, plan, status: "active", cancelAtPeriodEnd: false, currentPeriodEnd: endsAt, quantity, latestInvoice: first })
    return send("invoice.paid", orderId, plan, sub, { objectId: first.id, invoice: first, paymentIntentId: first.paymentIntentId })
  }
  const buy = async (plan: string, sub: string, endsAt: number, spaceId?: number, quantity = 1) => {
    const { orderId } = await createCheckout({ userId, planCode: plan, ...(spaceId ? { spaceId } : {}) })
    await pay(orderId, plan, sub, endsAt, quantity)
    return orderId
  }
  const refund = (orderId: string, plan: string, sub: string) => {
    const paid = remotes.get(sub)!.latestInvoice!
    return send("charge.refunded", orderId, plan, sub, { objectId: "ch_1", invoice: paid, paymentIntentId: paid.paymentIntentId, fullyRefunded: true })
  }
  /** Lets the sweep visit every order again. */
  const wait = (days = 2) => db.update(billingOrders).set({ updatedAt: new Date(Date.now() - days * DAY * 1000) })
  const sweep = async () => {
    await wait()
    await recheckStripePlans()
    await wait()
    await stopEndedPlans()
    // Two servers sweep at once, and still say it once.
    await Promise.all([reportOwedRefunds(), reportOwedRefunds()])
    await sweepBilling()
  }
  const plan = async (sub: string) => (await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.stripeSubscriptionId, sub)))[0]!
  const orderOf = async (id: string) => (await db.select().from(billingOrders).where(eq(billingOrders.id, id)))[0]!
  const isPro = async () => (await db.select({ isPro: users.isPro }).from(users).where(eq(users.id, userId)))[0]!.isPro
  const newSpace = async (extra = 0) => {
    const space = (await testUtils.createSpace())!
    await db.insert(members).values({ spaceId: space.id, userId, role: "owner" })
    const people: number[] = []
    for (let i = 0; i < extra; i++) people.push(await join(space.id))
    return { id: space.id, people }
  }
  const join = async (spaceId: number) => {
    const member = await testUtils.createUser(`member${++serial}@customer.example`)
    await db.insert(members).values({ spaceId, userId: member.id, role: "member", invitedBy: userId })
    return member.id
  }

  test("a failed card pauses Pro but keeps the plan, so it can be fixed and never bought twice", async () => {
    const renewal = nowS() - 4 * DAY
    const orderId = await buy("pro-monthly", "sub_Card", renewal)
    const next = invoice("in_Card2", renewal, renewal + 30 * DAY)
    change("sub_Card", { status: "past_due", currentPeriodEnd: next.periodEnd, latestInvoice: { ...next, status: "open", paidAt: null } })
    await send("invoice.payment_failed", orderId, "pro-monthly", "sub_Card")
    await sweep()

    expect(await plan("sub_Card")).toMatchObject({ status: "past_due", endedAt: null })
    expect(await isPro()).toBe(false)
    expect((await createPortal({ userId })).url).toContain("billing.stripe.com")
    await expect(createCheckout({ userId, planCode: "pro-monthly" })).rejects.toThrow("already_subscribed")
    await expect(adminSetPlan({ userId }, { plan: "pro", funding: "comp", paidThrough: null }, null)).rejects.toThrow("stripe_managed")
    await expect(adminEndPlan({ userId })).rejects.toThrow("stripe_managed")
    const { me } = await getBillingHandler({}, context(userId))
    expect(me).toMatchObject({ isPro: false, subscription: { status: "past_due", canManage: true } })

    // The card works on a later retry.
    change("sub_Card", { status: "active", latestInvoice: next })
    await send("invoice.paid", orderId, "pro-monthly", "sub_Card", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
    expect(await isPro()).toBe(true)
    expect(await db.select().from(billingSubscriptions)).toHaveLength(1)
    expect(writes).toEqual([])
  })

  test("when Stripe gives up, the plan ends, nothing is left running and a new one can be bought", async () => {
    const renewal = nowS() - 15 * DAY
    await buy("pro-monthly", "sub_Unpaid", renewal)
    change("sub_Unpaid", { status: "unpaid", currentPeriodEnd: renewal + 30 * DAY, latestInvoice: null })
    await sweep()
    expect(await plan("sub_Unpaid")).toMatchObject({ status: "canceled", note: "unpaid" })
    expect(writes).toEqual(["cancel:sub_Unpaid"])
    await buy("pro-monthly", "sub_Again", nowS() + 30 * DAY)
    expect(await isPro()).toBe(true)
    await sweep()
    expect(writes).toEqual(["cancel:sub_Unpaid"])
  })

  test("a purchase asks Stripe first, so a cancellation we never heard about doesn't block the buyer", async () => {
    await buy("pro-monthly", "sub_Gone", nowS() - 4 * DAY)
    change("sub_Gone", { status: "canceled" })
    expect((await createCheckout({ userId, planCode: "pro-monthly" })).url).toContain("checkout.stripe.com")
    expect(await plan("sub_Gone")).toMatchObject({ status: "canceled" })
  })

  test("a lost renewal message heals from Stripe before any access is lost", async () => {
    const renewal = nowS() - 4 * DAY
    await buy("pro-monthly", "sub_Lost", renewal)
    change("sub_Lost", { currentPeriodEnd: renewal + 30 * DAY, latestInvoice: invoice("in_Lost2", renewal, renewal + 30 * DAY) })
    const receipts = (await db.select().from(billingEvents)).length
    await sweep()
    expect((await plan("sub_Lost")).paidThrough!.getTime()).toBe((renewal + 30 * DAY) * 1000)
    expect(await isPro()).toBe(true)
    expect(await db.select().from(billingEvents)).toHaveLength(receipts)
  })

  test("Stripe calling a plan active is not proof that the renewal was paid", async () => {
    const renewal = nowS() - 4 * DAY
    await buy("pro-monthly", "sub_Draft", renewal)
    change("sub_Draft", { currentPeriodEnd: renewal + 30 * DAY, latestInvoice: { ...invoice("in_Draft2", renewal, renewal + 30 * DAY), status: "open", paidAt: null } })
    await sweep()
    expect(await plan("sub_Draft")).toMatchObject({ endedAt: null, paidThrough: new Date(renewal * 1000) })
    expect(await isPro()).toBe(false)
  })

  test("an unreachable Stripe ends nothing, and a healthy plan is read once a day", async () => {
    await buy("pro-monthly", "sub_Calm", nowS() + 20 * DAY)
    await wait()
    reads = []
    await recheckStripePlans()
    await recheckStripePlans()
    await wait(0.5)
    await recheckStripePlans()
    expect(reads).toEqual(["sub_Calm"])

    await db.update(billingSubscriptions).set({ paidThrough: new Date(Date.now() - 4 * DAY * 1000) })
    const down = spyOn(checkoutService, "getSubscription").mockRejectedValue(new CheckoutServiceError(502, "stripe_request_failed"))
    await sweep()
    expect(await plan("sub_Calm")).toMatchObject({ endedAt: null, status: "active" })
    expect((await createPortal({ userId })).url).toContain("billing.stripe.com")
    down.mockRestore()
  })

  test("a 404 is a setup or network mistake, never the end of a plan", async () => {
    await buy("pro-monthly", "sub_Missing", nowS() - 4 * DAY)
    // The proxy in front of a restarting service, then the service itself on a wrong key.
    for (const code of ["invalid_response", "not_found"]) {
      const lost = spyOn(checkoutService, "getSubscription").mockRejectedValue(new CheckoutServiceError(404, code))
      await sweep()
      expect(await plan("sub_Missing")).toMatchObject({ endedAt: null, status: "active" })
      await expect(createCheckout({ userId, planCode: "pro-monthly" })).rejects.toThrow("already_subscribed")
      lost.mockRestore()
    }
  })

  test("a refund that arrives before its payment message still stops the subscription", async () => {
    const { orderId } = await createCheckout({ userId, planCode: "pro-monthly" })
    const end = nowS() + 30 * DAY
    const first = invoice("in_Fast1", end - 30 * DAY, end, 1, "subscription_create")
    remotes.set("sub_Fast", { id: "sub_Fast", orderId, plan: "pro-monthly", status: "active", cancelAtPeriodEnd: false, currentPeriodEnd: end, quantity: 1, latestInvoice: first })
    await refund(orderId, "pro-monthly", "sub_Fast")
    await send("invoice.paid", orderId, "pro-monthly", "sub_Fast", { objectId: first.id, invoice: first, paymentIntentId: first.paymentIntentId })
    expect(await isPro()).toBe(false)
    await sweep()
    expect(writes).toEqual(["cancel:sub_Fast"])
    expect(await orderOf(orderId)).toMatchObject({ status: "refunded" })
    expect((await createCheckout({ userId, planCode: "pro-monthly" })).url).toContain("checkout.stripe.com")

    // A renewal that slipped in before the stop grants nothing and goes back on the refund list.
    const next = invoice("in_Fast2", end, end + 30 * DAY)
    change("sub_Fast", { latestInvoice: next, currentPeriodEnd: next.periodEnd })
    await send("invoice.paid", orderId, "pro-monthly", "sub_Fast", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
    expect(await isPro()).toBe(false)
    expect(await orderOf(orderId)).toMatchObject({ status: "refund_due" })
    await sweep()
    owed = [orderId]
    await refund(orderId, "pro-monthly", "sub_Fast")
    expect(await orderOf(orderId)).toMatchObject({ status: "refunded" })
  })

  test("refunding the last paid month while the renewal is failing ends the plan", async () => {
    const renewal = nowS() - DAY
    const orderId = await buy("pro-monthly", "sub_Failing", renewal)
    const paid = remotes.get("sub_Failing")!.latestInvoice!
    const next = invoice("in_Failing2", renewal, renewal + 30 * DAY)
    change("sub_Failing", { status: "past_due", currentPeriodEnd: next.periodEnd, latestInvoice: { ...next, status: "open", paidAt: null } })
    await send("invoice.payment_failed", orderId, "pro-monthly", "sub_Failing")
    expect(await plan("sub_Failing")).toMatchObject({ status: "past_due", endedAt: null })
    await send("charge.refunded", orderId, "pro-monthly", "sub_Failing", { objectId: "ch_1", invoice: paid, paymentIntentId: paid.paymentIntentId, fullyRefunded: true })
    expect(await plan("sub_Failing")).toMatchObject({ status: "refunded" })
    expect(await isPro()).toBe(false)
    await sweep()
    expect(writes).toEqual(["cancel:sub_Failing"])
  })

  test("a renewal Stripe collected but hasn't reported revives the plan instead of being cancelled", async () => {
    const end = nowS() + DAY
    const orderId = await buy("pro-monthly", "sub_Quiet", end)
    await refund(orderId, "pro-monthly", "sub_Quiet")
    change("sub_Quiet", { currentPeriodEnd: end + 30 * DAY, latestInvoice: invoice("in_Quiet2", end, end + 30 * DAY) })
    await sweep()
    expect(writes).toEqual([])
    expect(await isPro()).toBe(true)
  })

  test("an ended plan never comes back beside a newer one", async () => {
    const end = nowS() + DAY
    const first = await buy("pro-monthly", "sub_Before", end)
    await refund(first, "pro-monthly", "sub_Before")
    await buy("pro-yearly", "sub_After", nowS() + 365 * DAY)
    const next = invoice("in_Before2", end, end + 30 * DAY)
    change("sub_Before", { currentPeriodEnd: next.periodEnd, latestInvoice: next })
    await send("invoice.paid", first, "pro-monthly", "sub_Before", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
    await sweep()
    owed = [first]
    expect(writes).toEqual(["cancel:sub_Before"])
    expect(await plan("sub_After")).toMatchObject({ status: "active", endedAt: null })
    expect(await plan("sub_Before")).toMatchObject({ status: "canceled", note: "replaced" })
  })

  test("a refunded Team plan that renews never pushes out a plan paid from credit", async () => {
    const space = await newSpace()
    const end = nowS() + DAY
    const orderId = await buy("team-monthly", "sub_Team", end, space.id)
    await refund(orderId, "team-monthly", "sub_Team")
    await db.insert(billingSubscriptions).values({
      spaceId: space.id, plan: "business", interval: "none", funding: "wallet", status: "active", seats: 1,
      paidThrough: new Date(Date.now() + 20 * DAY * 1000), chargeCurrency: "usd", chargeInterval: "month", chargeUsdCents: 3_000,
    })
    change("sub_Team", { currentPeriodEnd: end + 30 * DAY, latestInvoice: invoice("in_Team2", end, end + 30 * DAY) })
    await sweep()
    owed = [orderId]
    expect(writes).toEqual(["cancel:sub_Team"])
    expect(await plan("sub_Team")).toMatchObject({ status: "canceled", note: "replaced" })
    expect((await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.funding, "wallet")))[0]).toMatchObject({ status: "active", endedAt: null })
  })

  test("a plan Stripe gave up on is still stopped if Stripe calls it active again without a payment", async () => {
    const renewal = nowS() - 15 * DAY
    await buy("pro-monthly", "sub_Void", renewal)
    change("sub_Void", { status: "unpaid", currentPeriodEnd: renewal + 30 * DAY, latestInvoice: null })
    await wait()
    await recheckStripePlans()
    change("sub_Void", { status: "active" })
    await sweep()
    expect(writes).toEqual(["cancel:sub_Void"])
    expect(await plan("sub_Void")).toMatchObject({ status: "canceled", note: "unpaid" })
  })

  test("a first payment whose messages were all lost settles later instead of blocking the buyer", async () => {
    const start = async (sub: string, status: string, latestInvoice: CheckoutSubscriptionInfo["latestInvoice"]) => {
      const { orderId } = await createCheckout({ userId, planCode: "pro-monthly" })
      remotes.set(sub, { id: sub, orderId, plan: "pro-monthly", status, cancelAtPeriodEnd: false, currentPeriodEnd: nowS() + 30 * DAY, quantity: 1, latestInvoice })
      await db.update(billingOrders).set({ stripeSubscriptionId: sub, createdAt: new Date(Date.now() - 3 * DAY * 1000) }).where(eq(billingOrders.id, orderId))
      return orderId
    }
    const failed = await start("sub_Nope", "incomplete_expired", null)
    await expect(createCheckout({ userId, planCode: "pro-monthly" })).rejects.toThrow("checkout_in_progress")
    await sweep()
    expect(await orderOf(failed)).toMatchObject({ status: "failed" })

    const paid = await start("sub_Yes", "active", invoice("in_Yes1", nowS() - DAY, nowS() + 30 * DAY, 1, "subscription_create"))
    change("sub_Yes", { currentPeriodEnd: remotes.get("sub_Yes")!.latestInvoice!.periodEnd })
    await sweep()
    expect(await orderOf(paid)).toMatchObject({ status: "paid" })
    expect(await isPro()).toBe(true)
  })

  test("a full refund stops the plan at Stripe, retrying until it does, and only once", async () => {
    const orderId = await buy("pro-monthly", "sub_Refund", nowS() + 20 * DAY)
    await refund(orderId, "pro-monthly", "sub_Refund")
    expect(await isPro()).toBe(false)
    cancelFails = true
    await sweep()
    expect(await plan("sub_Refund")).toMatchObject({ status: "refunded" })
    cancelFails = false
    await sweep()
    await sweep()
    expect(writes).toEqual(["cancel:sub_Refund"])
    expect(await plan("sub_Refund")).toMatchObject({ status: "canceled", note: "refunded" })
    // Stripe's own cancellation message, and a replay, change nothing.
    await send("customer.subscription.deleted", orderId, "pro-monthly", "sub_Refund")
    expect(await isPro()).toBe(false)
  })

  test("a renewal collected just before the refunded plan is stopped is not cancelled", async () => {
    const end = nowS() + DAY
    const orderId = await buy("pro-monthly", "sub_Race", end)
    await refund(orderId, "pro-monthly", "sub_Race")
    const next = invoice("in_Race2", end, end + 30 * DAY)
    change("sub_Race", { currentPeriodEnd: next.periodEnd, latestInvoice: next })
    await send("invoice.paid", orderId, "pro-monthly", "sub_Race", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
    await sweep()
    expect(writes).toEqual([])
    expect(await isPro()).toBe(true)
  })

  test("a plan paid again while others are being stopped is left alone", async () => {
    const first = await buy("pro-monthly", "sub_First", nowS() + DAY)
    await refund(first, "pro-monthly", "sub_First")
    userId = (await testUtils.createUser(`buyer${++serial}@customer.example`)).id
    const end = nowS() + DAY
    const second = await buy("pro-monthly", "sub_Second", end)
    await refund(second, "pro-monthly", "sub_Second")
    await wait()
    await db.update(billingOrders).set({ updatedAt: new Date(Date.now() - 3 * DAY * 1000) }).where(eq(billingOrders.id, first))
    const next = invoice("in_Second2", end, end + 30 * DAY)
    const cancel = spyOn(checkoutService, "cancelSubscription").mockImplementation(async (_, id) => {
      writes.push(`cancel:${id}`)
      // The other plan renews while this one is being cancelled.
      change("sub_Second", { currentPeriodEnd: next.periodEnd, latestInvoice: next })
      await send("invoice.paid", second, "pro-monthly", "sub_Second", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
      return change(id, { status: "canceled" })
    })
    await stopEndedPlans()
    cancel.mockRestore()
    expect(writes).toEqual(["cancel:sub_First"])
    expect(await isPro()).toBe(true)
  })

  test("if two plans are ever paid, the older one is stopped at Stripe", async () => {
    owed = [await buy("pro-monthly", "sub_Old", nowS() + 20 * DAY)]
    await db.insert(billingOrders).values({ id: "ord_Second", buyerUserId: userId, userId, planCode: "pro-yearly", status: "pending", livemode: true })
    await pay("ord_Second", "pro-yearly", "sub_New", nowS() + 365 * DAY)
    await sweep()
    expect(writes).toEqual(["cancel:sub_Old"])
    expect(await plan("sub_Old")).toMatchObject({ status: "canceled", note: "replaced" })
    expect(await plan("sub_New")).toMatchObject({ status: "active", endedAt: null })
  })

  for (const code of ["team-monthly", "team-yearly"] as const) {
    test(`deleting a space stops its ${code} plan`, async () => {
      const space = await newSpace()
      await buy(code, "sub_Space", nowS() + 20 * DAY, space.id)
      await deleteSpace({ spaceId: String(space.id) } as never, { currentUserId: userId, currentSessionId: 1 } as never)
      await sweep()
      await sweep()
      expect(writes).toEqual(["cancel:sub_Space"])
      expect(await plan("sub_Space")).toMatchObject({ status: "canceled" })
      expect((await plan("sub_Space")).endedAt).not.toBeNull()
    })
  }

  test("a deleted space stops drawing its credit", async () => {
    const space = await newSpace()
    await db.insert(billingWalletEntries).values({ spaceId: space.id, currency: "usd", amount: 100_000, kind: "admin_topup" })
    await db.insert(billingSubscriptions).values({
      spaceId: space.id, plan: "business", interval: "none", funding: "wallet", status: "active", seats: 3,
      paidThrough: new Date(Date.now() - 1000), chargeCurrency: "usd", chargeInterval: "month", chargeUsdCents: 9_000,
    })
    await db.update(spaces).set({ deleted: new Date() }).where(eq(spaces.id, space.id))
    await sweepBilling()
    expect(await db.select().from(billingWalletEntries)).toHaveLength(1)
    expect((await db.select().from(billingSubscriptions))[0]).toMatchObject({ status: "expired" })
  })

  test("a held payment is stopped at Stripe, never grants, and frees the space to buy again", async () => {
    const space = await newSpace()
    const { orderId } = await createCheckout({ userId, planCode: "team-monthly", spaceId: space.id })
    await adminSetPlan({ spaceId: space.id }, { plan: "business", funding: "comp", paidThrough: null }, null)
    await pay(orderId, "team-monthly", "sub_Held", nowS() + 30 * DAY)
    expect(await orderOf(orderId)).toMatchObject({ status: "reconcile" })
    await adminEndPlan({ spaceId: space.id })
    await expect(createCheckout({ userId, planCode: "team-monthly", spaceId: space.id })).rejects.toThrow("checkout_in_progress")

    await sweep()
    expect(writes).toEqual(["cancel:sub_Held"])
    owed = [orderId]
    expect(await orderOf(orderId)).toMatchObject({ status: "refund_due", subscriptionId: null })
    expect((await createCheckout({ userId, planCode: "team-monthly", spaceId: space.id })).url).toContain("checkout.stripe.com")

    await refund(orderId, "team-monthly", "sub_Held")
    expect(await orderOf(orderId)).toMatchObject({ status: "refunded" })
    const paid = remotes.get("sub_Held")!.latestInvoice!
    await send("invoice.paid", orderId, "team-monthly", "sub_Held", { objectId: paid.id, invoice: paid, paymentIntentId: paid.paymentIntentId })
    expect(await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.funding, "stripe"))).toHaveLength(0)
  })

  test("a held payment refunded before it was stopped is still stopped", async () => {
    const space = await newSpace()
    const { orderId } = await createCheckout({ userId, planCode: "team-monthly", spaceId: space.id })
    await db.update(spaces).set({ isPublic: true }).where(eq(spaces.id, space.id))
    await pay(orderId, "team-monthly", "sub_Early", nowS() + 30 * DAY)
    await refund(orderId, "team-monthly", "sub_Early")
    expect(await orderOf(orderId)).toMatchObject({ status: "reconcile" })
    await sweep()
    expect(writes).toEqual(["cancel:sub_Early"])
    expect(await orderOf(orderId)).toMatchObject({ status: "refunded" })
  })

  test("a yearly team renews at its current members, never above the seats it paid for", async () => {
    const { id: spaceId, people } = await newSpace(4)
    const end = nowS() + 20 * DAY
    const orderId = await buy("team-yearly", "sub_Year", end, spaceId, 5)
    await db.delete(members).where(eq(members.userId, people[0]!))
    await db.delete(members).where(eq(members.userId, people[1]!))
    await sweep()
    expect(writes).toEqual([]) // Too early: a seat bought now is priced from the paid quantity.

    const near = nowS() + 5 * DAY
    const base = { ...remotes.get("sub_Year")!.latestInvoice!, id: "in_Near1", paymentIntentId: "pi_Near1", periodEnd: near }
    change("sub_Year", { currentPeriodEnd: near, latestInvoice: base })
    await db.update(billingSubscriptions).set({ paidThrough: new Date(near * 1000) })
    await sweep()
    expect(writes).toEqual(["renew:sub_Year:3/5"])
    // The current term keeps its five seats and no payment review opens.
    await sweep()
    expect((await plan("sub_Year")).seats).toBe(5)
    expect((await db.select().from(billingTeamSeats))[0]).toMatchObject({ status: "pending", openedAt: null })
    for (let i = 0; i < 4; i++) await join(spaceId)
    await sweep()
    expect(writes.at(-1)).toBe("renew:sub_Year:5/5")

    await db.delete(members).where(eq(members.userId, people[2]!))
    await db.delete(members).where(eq(members.userId, people[3]!))
    const left = await db.select().from(members).where(eq(members.spaceId, spaceId))
    await db.delete(members).where(eq(members.userId, left.at(-1)!.userId))
    await sweep()
    expect(writes.at(-1)).toBe("renew:sub_Year:4/5")
    const next = invoice("in_Year2", near, near + 365 * DAY, 4)
    change("sub_Year", { currentPeriodEnd: next.periodEnd, latestInvoice: next })
    await send("invoice.paid", orderId, "team-yearly", "sub_Year", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
    expect(await plan("sub_Year")).toMatchObject({ seats: 4, paidThrough: new Date(next.periodEnd * 1000) })
  })

  test("a yearly team that grows again just before renewal can still pay for the new seats", async () => {
    const { id: spaceId, people } = await newSpace(4)
    const near = nowS() + 5 * DAY
    await buy("team-yearly", "sub_Grow", near, spaceId, 5)
    await db.delete(members).where(eq(members.userId, people[0]!))
    await db.delete(members).where(eq(members.userId, people[1]!))
    await sweep()
    expect(writes).toEqual(["renew:sub_Grow:3/5"])
    for (let i = 0; i < 3; i++) await join(spaceId)
    // The checkout service prices an increase from the paid seats, so it refuses any other quantity.
    const review = spyOn(checkoutService, "seatReview").mockImplementation(async (_, id, input) => {
      if (remotes.get(id)!.quantity !== input.paid) throw new CheckoutServiceError(409, "seat_review_changed")
      return { url: "https://billing.stripe.com/review", target: input.target } as never
    })
    const account = (await getBillingHandler({}, context(userId))).spaces[0]!
    expect(account.seatReview).toMatchObject({ targetSeats: 6 })
    expect((await reviewTeamSeats(userId, spaceId, account.seatReview!.reviewKey!)).url).toContain("/review")
    expect(writes).toEqual(["renew:sub_Grow:3/5", "renew:sub_Grow:5/5"])
    // While the payer decides, the sweep leaves the count alone.
    await sweep()
    expect(remotes.get("sub_Grow")!.quantity).toBe(5)
    review.mockRestore()
  })

  test("an empty monthly team stops renewing even with yearly seat reviews off", async () => {
    const space = await newSpace()
    await buy("team-monthly", "sub_Empty", nowS() + 20 * DAY, space.id)
    await db.delete(members).where(eq(members.spaceId, space.id))
    setCheckoutConfigForTests({ ...config, annualSeatReviews: false })
    await syncSeats()
    expect(writes).toEqual(["stop:sub_Empty"])
    expect(await plan("sub_Empty")).toMatchObject({ cancelAtPeriodEnd: true })
  })

  test("sales can open for named people first, and closing them closes open payment pages", async () => {
    const live = { isProd: true, live: true }
    expect(salesOpen({ ...live, flag: "12, 34", userId: 34 })).toBe(true)
    expect(salesOpen({ ...live, flag: "12, 34", userId: 3 })).toBe(false)
    expect(salesOpen({ ...live, flag: "12, 34" })).toBe(false)
    expect(salesOpen({ ...live, flag: "true", userId: 3 })).toBe(true)
    for (const flag of [undefined, "", "false", "12,", "12;34", "yes"]) expect(salesOpen({ ...live, flag, userId: 12 })).toBe(false)
    expect(salesOpen({ isProd: true, live: false, flag: "12", userId: 12 })).toBe(false)
    expect(salesOpen({ isProd: false, live: true, flag: "12", userId: 12 })).toBe(false)

    const { orderId } = await createCheckout({ userId, planCode: "pro-monthly" })
    const order = await orderOf(orderId)
    const session = { id: order.checkoutSessionId!, url: null, paymentStatus: "unpaid", subscriptionId: null, paymentIntentId: null, orderId, plan: "pro-monthly" }
    const get = spyOn(checkoutService, "getSession").mockImplementation(async () => ({ ...session, status: "open" }))
    const expire = spyOn(checkoutService, "expireSession").mockImplementation(async () => ({ ...session, status: "expired" }))
    await wait(0.1)
    await recoverPendingCheckouts()
    expect(expire).not.toHaveBeenCalled()
    setBillingOpenForTests(false)
    await wait(0.1)
    await recoverPendingCheckouts()
    expect(expire).toHaveBeenCalledTimes(1)
    expect(await orderOf(orderId)).toMatchObject({ status: "expired", checkoutUrl: null })
    get.mockRestore()
    expire.mockRestore()
  })

  test("a plan paid from credit stays visible to its admins while sales are closed", async () => {
    const { id: spaceId, people } = await newSpace(1)
    await db.insert(billingWalletEntries).values({ spaceId, currency: "btc", amount: 500_000, kind: "btc_topup" })
    await db.insert(billingSubscriptions).values({
      spaceId, plan: "business", interval: "none", funding: "wallet", status: "active", seats: 2,
      paidThrough: new Date(Date.now() + 10 * DAY * 1000), chargeCurrency: "btc", chargeInterval: "month", chargeUsdCents: 6_000,
    })
    setBillingOpenForTests(false)
    setBtcUsdForTests(() => 100_000)
    const result = await getBillingHandler({}, context(userId))
    expect(result.plans).toEqual([])
    expect(result.spaces[0]).toMatchObject({
      isPro: true, billableMembers: 2, wallet: { btcSats: 500_000n }, subscription: { plan: "business", funding: "wallet", seats: 2, canManage: false },
    })
    await expect(getBillingHandler({}, context(people[0]!))).rejects.toThrow()
    await expect(createCheckout({ userId, planCode: "team-monthly", spaceId })).rejects.toThrow("billing_unavailable")
  })

  test.each([true, false])("a renewal collected while an ended plan is being cancelled is owed back (message arrives: %p)", async (arrives) => {
    const end = nowS() + DAY
    const orderId = await buy("pro-monthly", "sub_Late", end)
    await refund(orderId, "pro-monthly", "sub_Late")
    const next = invoice("in_Late2", end, end + 30 * DAY)
    spies.push(spyOn(checkoutService, "cancelSubscription").mockImplementationOnce(async () => {
      change("sub_Late", { currentPeriodEnd: next.periodEnd, latestInvoice: next })
      if (arrives) await send("invoice.paid", orderId, "pro-monthly", "sub_Late", { objectId: next.id, invoice: next, paymentIntentId: next.paymentIntentId })
      return change("sub_Late", { status: "canceled" })
    }))
    await sweep()
    if (arrives) await send("customer.subscription.deleted", orderId, "pro-monthly", "sub_Late")
    await sweep()
    await sweep()
    owed = [orderId]
    expect(await isPro()).toBe(false)
    expect(await plan("sub_Late")).toMatchObject({ status: "canceled", note: "refunded" })
  })

  test("a refunded plan that renewed and was then cancelled by hand in Stripe is owed back", async () => {
    const end = nowS() + DAY
    const orderId = await buy("pro-monthly", "sub_Hand", end)
    await refund(orderId, "pro-monthly", "sub_Hand")
    const next = { ...invoice("in_Hand2", end, end + 30 * DAY), paidAt: nowS() + 60 }
    change("sub_Hand", { status: "canceled", currentPeriodEnd: next.periodEnd, latestInvoice: next })
    await sweep()
    await sweep()
    owed = [orderId]
    expect(await isPro()).toBe(false)
  })

  test("a first payment for a subscription that is already over is owed back", async () => {
    const { orderId } = await createCheckout({ userId, planCode: "pro-monthly" })
    const end = nowS() + 30 * DAY
    const first = invoice("in_Over1", end - 30 * DAY, end, 1, "subscription_create")
    remotes.set("sub_Over", { id: "sub_Over", orderId, plan: "pro-monthly", status: "canceled", cancelAtPeriodEnd: false, currentPeriodEnd: end, quantity: 1, latestInvoice: first })
    await send("invoice.paid", orderId, "pro-monthly", "sub_Over", { objectId: first.id, invoice: first, paymentIntentId: first.paymentIntentId })
    expect(await orderOf(orderId)).toMatchObject({ status: "refund_due" })
    await sweep()
    owed = [orderId]
    expect((await createCheckout({ userId, planCode: "pro-monthly" })).url).toContain("checkout.stripe.com")
  })

  test("a deleted yearly team with an open seat review is stopped on the next sweep, and a late renewal is owed back", async () => {
    const space = await newSpace(2)
    const end = nowS() + DAY
    const orderId = await buy("team-yearly", "sub_Gone", end, space.id, 3)
    await join(space.id)
    await sweepTeamSeats()
    const review = (await getBillingHandler({}, context(userId))).spaces[0]!.seatReview!
    spies.push(spyOn(checkoutService, "seatReview").mockImplementation(async () => ({ url: "https://billing.stripe.com/seats", target: 4 })))
    await reviewTeamSeats(userId, space.id, review.reviewKey!)
    await deleteSpace({ spaceId: String(space.id) } as never, { currentUserId: userId, currentSessionId: 1 } as never)
    // Deleted an hour ago, renewed half an hour ago, stopped now.
    await db.update(spaces).set({ deleted: new Date(Date.now() - 3_600_000) }).where(eq(spaces.id, space.id))
    const next = { ...invoice("in_Gone2", end, end + 365 * DAY, 3), paidAt: nowS() - 1_800 }
    change("sub_Gone", { currentPeriodEnd: next.periodEnd, latestInvoice: next })

    await db.update(billingTeamSeats).set({ openedAt: new Date(Date.now() - 3_600_000), checkedAt: null })
    await wait()
    reads = []
    await sweepTeamSeats()
    expect(reads).toEqual([])
    await stopEndedPlans()
    expect(writes).toEqual(["cancel:sub_Gone"])
    await sweep()
    owed = [orderId]
  })

  test("ordinary endings owe nothing back", async () => {
    // Cancelled for the end of the period, and cancelled right away in the portal.
    const first = await buy("pro-monthly", "sub_Done", nowS() - 60)
    change("sub_Done", { status: "canceled" })
    await send("customer.subscription.deleted", first, "pro-monthly", "sub_Done")
    const second = await buy("pro-monthly", "sub_Now", nowS() + 20 * DAY)
    change("sub_Now", { status: "canceled" })
    await send("customer.subscription.deleted", second, "pro-monthly", "sub_Now")
    // The closing bill for seats added during the last month, paid after the end.
    const space = await newSpace(1)
    const team = await buy("team-monthly", "sub_Closing", nowS() - 60, space.id, 2)
    const closing = { ...invoice("in_Closing2", nowS() - 10 * DAY, nowS() - 60, 3, "subscription_update"), paidAt: nowS() + 60 }
    change("sub_Closing", { status: "canceled", latestInvoice: closing })
    await send("customer.subscription.deleted", team, "team-monthly", "sub_Closing")
    await db.update(spaces).set({ deleted: new Date(Date.now() - 1_000) }).where(eq(spaces.id, space.id))
    await sweep()
    expect(writes).toEqual([])
  })
})
