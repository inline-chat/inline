import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "../../db"
import { billingEvents, billingOrders, billingSubscriptions, billingTeamSeats, billingWalletEntries, members, spaces, users } from "../../db/schema"
import { adminEndPlan, adminSetPlan } from "../../modules/billing/admin"
import { checkoutService, CheckoutServiceError, type CheckoutConfig, type CheckoutSubscriptionInfo } from "../../modules/billing/checkoutClient"
import { recoverPendingCheckouts } from "../../modules/billing/recovery"
import {
  applyNotification, createCheckout, createPortal, salesOpen, setBillingOpenForTests, setCheckoutConfigForTests, reviewTeamSeats, sweepBilling, syncSeats,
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
    setCheckoutConfigForTests(config)
    setBillingOpenForTests(true)
    userId = (await testUtils.createUser(`buyer${++serial}@customer.example`)).id
    spies.push(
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
    for (const spy of spies.splice(0)) spy.mockRestore()
    setCheckoutConfigForTests(undefined)
    setBillingOpenForTests(undefined)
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

  test("a subscription Stripe has never heard of keeps its paid time, then stops blocking a purchase", async () => {
    await buy("pro-monthly", "sub_Missing", nowS() + DAY)
    remotes.clear()
    await sweep()
    expect(await plan("sub_Missing")).toMatchObject({ endedAt: null })
    expect(await isPro()).toBe(true)
    await db.update(billingSubscriptions).set({ paidThrough: new Date(Date.now() - 4 * DAY * 1000) })
    await sweep()
    expect(await plan("sub_Missing")).toMatchObject({ status: "expired" })
    expect(await isPro()).toBe(false)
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
    await buy("pro-monthly", "sub_Old", nowS() + 20 * DAY)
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
    const result = await getBillingHandler({}, context(userId))
    expect(result.plans).toEqual([])
    expect(result.spaces[0]).toMatchObject({
      isPro: true, billableMembers: 2, wallet: { btcSats: 500_000n }, subscription: { plan: "business", funding: "wallet", seats: 2, canManage: false },
    })
    await expect(getBillingHandler({}, context(people[0]!))).rejects.toThrow()
    await expect(createCheckout({ userId, planCode: "team-monthly", spaceId })).rejects.toThrow("billing_unavailable")
  })
})
