import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createHmac } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { UserBadge_Kind } from "@inline-chat/protocol/core"
import { HttpRouter } from "effect/unstable/http"
import { BillingRoutesLive } from "../../core/http/billing.effect"
import { db } from "../../db"
import { UpdatesModel } from "../../db/models/updates"
import { billingOrders, billingSubscriptions, updates, UpdateBucket, users } from "../../db/schema"
import { checkoutService, type CheckoutConfig } from "../../modules/billing/checkoutClient"
import { handleBillingWebhook } from "../../modules/billing/http"
import { recoverPendingCheckouts, resetReturnChecks } from "../../modules/billing/recovery"
import { applyNotification, createCheckout, salesOpen, setBillingOpenForTests, setCheckoutConfigForTests } from "../../modules/billing/service"
import { encodeUser } from "../../realtime/encoders/encodeUser"
import { createBillingCheckoutHandler, createBillingPortalHandler, getBillingHandler } from "../../realtime/handlers/billing"
import { setupTestLifecycle, testUtils } from "../setup"

const config: CheckoutConfig = {
  baseUrl: "https://checkout.example", appId: "inline", live: true,
  apiToken: "t".repeat(40), webhookSecret: "s".repeat(40), plans: ["pro-monthly", "pro-yearly", "believer", "business-monthly", "team-yearly"],
}
const context = (userId: number) => ({
  userId, sessionId: 1, connectionId: "personal-billing", sendRaw: () => {}, sendRpcReply: () => {},
})
const session = (orderId: string, plan: string) => ({
  id: `cs_${orderId}`, url: `https://checkout.stripe.com/${orderId}`, status: "open", paymentStatus: "unpaid",
  subscriptionId: null, paymentIntentId: null, orderId, plan,
})

describe("sales gate", () => {
  test("live sales require explicit production opt-in and sandbox stays isolated", () => {
    expect(salesOpen({ isProd: true, flag: undefined, live: true })).toBe(false)
    expect(salesOpen({ isProd: true, flag: "typo", live: true })).toBe(false)
    expect(salesOpen({ isProd: false, flag: "true", live: true })).toBe(false)
    expect(salesOpen({ isProd: true, flag: "true", live: true })).toBe(true)
    expect(salesOpen({ isProd: true, flag: "false", live: true })).toBe(false)
    expect(salesOpen({ isProd: true, flag: undefined, live: false })).toBe(false)
    expect(salesOpen({ isProd: true, flag: "true", live: false })).toBe(false)
    expect(salesOpen({ isProd: false, flag: "false", live: false })).toBe(false)
  })
})

describe("personal checkout", () => {
  setupTestLifecycle()
  let userId: number

  beforeEach(async () => {
    setCheckoutConfigForTests(config)
    setBillingOpenForTests(true)
    userId = (await testUtils.createUser("subscriber@example.com")).id
  })

  afterEach(() => {
    setCheckoutConfigForTests(undefined)
    setBillingOpenForTests(undefined)
  })

  test("a second device cannot open a different plan while the first session is being created", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const create = spyOn(checkoutService, "createSession").mockImplementation(async (_, input) => {
      if (input.plan === "pro-yearly") {
        started.resolve()
        await release.promise
      }
      return session(input.orderId, input.plan)
    })
    const first = createCheckout({ userId, planCode: "pro-yearly" })
    try {
      await Promise.race([started.promise, first])
      await expect(createCheckout({ userId, planCode: "pro-monthly" })).rejects.toThrow("checkout_in_progress")
      expect(create).toHaveBeenCalledTimes(1)
      expect(await db.select().from(billingOrders)).toHaveLength(1)
    } finally {
      release.resolve()
      await first
      create.mockRestore()
    }
  })

  for (const path of ["return", "sweep"] as const) {
    test(`a lost webhook recovers through the ${path} only with a verified paid session`, async () => {
      const orderId = "ord_recover"
      const plan = "believer"
      const id = "cs_live_recover"
      const subscriptionId = "sub_recover"
      const old = new Date(Date.now() - 600_000)
      await db.insert(billingOrders).values({
        id: orderId, buyerUserId: userId, userId, planCode: plan, checkoutSessionId: id,
        status: "pending", livemode: true, updatedAt: old, checkoutUrl: "https://checkout.example/recover",
      })
      const info = { ...session(orderId, plan), id, subscriptionId, status: "complete" }
      const get = spyOn(checkoutService, "getSession").mockImplementation(async () => ({ ...info }))
      const sub = spyOn(checkoutService, "getSubscription").mockResolvedValue({
        id: subscriptionId, orderId, plan, status: "active", cancelAtPeriodEnd: false,
        currentPeriodEnd: Math.floor(Date.now() / 1000) + 86400, quantity: 1,
      })
      const web = HttpRouter.toWebHandler(BillingRoutesLive, { disableLogger: true })
      const visit = async (value: string) => {
        // Each visit here stands for a later return; the per-session throttle has its own test.
        resetReturnChecks()
        const response = await web.handler(new Request(`https://api.example/billing/return?session_id=${value}`))
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        const html = await response.text()
        expect(html).toContain("inline://billing")
        expect(html).not.toContain("Payment received")
        expect(html).not.toContain(orderId)
        expect(html).not.toContain(id)
      }
      try {
        await visit("cs_live_unknown")
        expect(get).not.toHaveBeenCalled()
        await visit(id)
        expect((await db.select().from(billingOrders))[0]).toMatchObject({ status: "pending", checkoutUrl: null, updatedAt: old })
        info.paymentStatus = "paid"
        info.orderId = "ord_another"
        await visit(id)
        expect(sub).not.toHaveBeenCalled()
        expect(await db.select().from(billingSubscriptions)).toHaveLength(0)
        info.orderId = orderId
        if (path === "return") await visit(id)
        else await recoverPendingCheckouts()
        expect(sub).toHaveBeenCalledTimes(1)
        expect((await getBillingHandler({}, context(userId))).me?.isPro).toBe(true)
        expect((await db.select().from(billingOrders))[0]).toMatchObject({ checkoutUrl: null, checkoutSessionId: id })
        // Retrying the redirect is cheap. A late real webhook cannot grant twice.
        await visit(id)
        expect(sub).toHaveBeenCalledTimes(1)
        await applyNotification(config, {
          id: "evt_late", type: "checkout.session.completed", livemode: true, appId: config.appId,
          orderId, plan, checkoutSessionId: id, subscriptionId, paymentStatus: "paid", objectId: id, created: 1,
        })
        expect(await db.select().from(billingSubscriptions)).toHaveLength(1)
        expect(await db.select().from(updates).where(eq(updates.entityId, userId))).toHaveLength(1)
      } finally {
        await web.dispose()
        sub.mockRestore()
        get.mockRestore()
      }
    })
  }

  for (const [state, expected] of [["expired", "expired"], ["complete", "pending"]] as const) {
    test(`recovery removes the URL when the session is ${state} without granting an unpaid order`, async () => {
      const orderId = "ord_closed"
      const plan = "pro-monthly"
      const id = "cs_live_closed"
      await db.insert(billingOrders).values({
        id: orderId, buyerUserId: userId, userId, planCode: plan, checkoutSessionId: id,
        checkoutUrl: "https://checkout.example/closed", status: "pending", livemode: true,
        updatedAt: new Date(Date.now() - 600_000),
      })
      const get = spyOn(checkoutService, "getSession").mockResolvedValue({
        ...session(orderId, plan), id, status: state, paymentStatus: "unpaid",
      })
      try {
        await recoverPendingCheckouts()
        expect(get).toHaveBeenCalledTimes(1)
        expect((await db.select().from(billingOrders))[0]).toMatchObject({
          checkoutSessionId: id, checkoutUrl: null, status: expected,
        })
        expect(await db.select().from(billingSubscriptions)).toHaveLength(0)
      } finally {
        get.mockRestore()
      }
    })
  }

  test("the return page checks one session at most once per throttle window", async () => {
    const orderId = "ord_throttle"
    const id = "cs_live_throttle"
    await db.insert(billingOrders).values({
      id: orderId, buyerUserId: userId, userId, planCode: "pro-yearly", checkoutSessionId: id,
      status: "pending", livemode: true,
    })
    const get = spyOn(checkoutService, "getSession").mockImplementation(async () => ({ ...session(orderId, "pro-yearly"), id }))
    const web = HttpRouter.toWebHandler(BillingRoutesLive, { disableLogger: true })
    try {
      resetReturnChecks()
      for (let i = 0; i < 5; i++) {
        const response = await web.handler(new Request(`https://api.example/billing/return?session_id=${id}`))
        expect(response.status).toBe(200)
      }
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      resetReturnChecks()
      await web.dispose()
      get.mockRestore()
    }
  })

  test("an abandoned 3-D Secure step reopens the same checkout instead of locking the buyer out", async () => {
    const create = spyOn(checkoutService, "createSession").mockImplementation(async (_, input) => session(input.orderId, input.plan))
    const first = await createCheckout({ userId, planCode: "pro-yearly" })
    const remote = {
      id: "sub_3ds_personal", orderId: first.orderId, plan: "pro-yearly", status: "incomplete", cancelAtPeriodEnd: false,
      currentPeriodEnd: Math.floor(Date.now() / 1000) + 365 * 86400, quantity: 1,
    }
    const sub = spyOn(checkoutService, "getSubscription").mockImplementation(async () => ({ ...remote }))
    try {
      // Stripe creates the subscription before the card's 3-D Secure step, which the buyer then abandons.
      await applyNotification(config, {
        id: "evt_3ds_created", type: "customer.subscription.created", livemode: true, appId: config.appId,
        orderId: first.orderId, plan: "pro-yearly", subscriptionId: remote.id, objectId: remote.id, created: 1,
      })
      const [order] = await db.select().from(billingOrders).where(eq(billingOrders.id, first.orderId))
      expect(order?.stripeSubscriptionId).toBe(remote.id)
      const again = await createCheckout({ userId, planCode: "pro-yearly" })
      expect(again).toMatchObject({ orderId: first.orderId, url: first.url })
      expect(create).toHaveBeenCalledTimes(1)
      // Another plan still waits, so a second subscription can't start beside one that may be paid.
      await expect(createCheckout({ userId, planCode: "pro-monthly" })).rejects.toThrow("checkout_in_progress")
    } finally {
      sub.mockRestore()
      create.mockRestore()
    }
  })

  test("a checkout that needs no payment settles like a paid one", async () => {
    const create = spyOn(checkoutService, "createSession").mockImplementation(async (_, input) => session(input.orderId, input.plan))
    const { orderId } = await createCheckout({ userId, planCode: "pro-monthly" })
    const remote = {
      id: "sub_free", orderId, plan: "pro-monthly", status: "active", cancelAtPeriodEnd: false,
      currentPeriodEnd: Math.floor(Date.now() / 1000) + 365 * 86400, quantity: 1,
    }
    const sub = spyOn(checkoutService, "getSubscription").mockImplementation(async () => ({ ...remote }))
    try {
      await applyNotification(config, {
        id: "evt_free", type: "checkout.session.completed", livemode: true, appId: config.appId,
        orderId, plan: "pro-monthly", checkoutSessionId: `cs_${orderId}`, subscriptionId: remote.id,
        paymentStatus: "no_payment_required", objectId: `cs_${orderId}`, created: 1,
      })
      expect((await getBillingHandler({}, context(userId))).me?.isPro).toBe(true)
    } finally {
      sub.mockRestore()
      create.mockRestore()
    }
  })

  test("a failed provider request releases its reservation for a retry", async () => {
    const create = spyOn(checkoutService, "createSession").mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (_, input) => session(input.orderId, input.plan))
    try {
      await expect(createCheckout({ userId, planCode: "pro-yearly" })).rejects.toThrow("checkout_failed")
      const next = await createCheckout({ userId, planCode: "pro-yearly" })
      expect(next.url).toContain(next.orderId)
      const rows = await db.select().from(billingOrders)
      expect(rows.map((row) => row.status).sort()).toEqual(["failed", "pending"])
    } finally {
      create.mockRestore()
    }
  })

  for (const [plan, badge, kind] of [
    ["pro-yearly", "pro", UserBadge_Kind.PRO],
    ["believer", "believer", UserBadge_Kind.BELIEVER],
  ] as const) {
    test(`${plan} requires payment, publishes the right badge once, stays manageable and ends on cancellation`, async () => {
      const viewer = context(userId)
      const create = spyOn(checkoutService, "createSession").mockImplementation(async (_, input) => session(input.orderId, input.plan))
      const portal = spyOn(checkoutService, "createPortal").mockResolvedValue({ url: "https://billing.stripe.com/portal" })
      const remote = {
        id: "sub_personal", plan, orderId: "", status: "active", cancelAtPeriodEnd: false,
        currentPeriodEnd: Math.floor(Date.now() / 1000) + 365 * 86400, quantity: 1,
      }
      const get = spyOn(checkoutService, "getSubscription").mockImplementation(async () => ({ ...remote }))
      const receive = async (type: string, id: string, paymentStatus?: string) => {
        const body = JSON.stringify({
          id, type, paymentStatus, appId: "inline", livemode: true, orderId: remote.orderId,
          plan, subscriptionId: remote.id, objectId: remote.id, created: 1,
        })
        const t = Math.floor(Date.now() / 1000)
        const hash = createHmac("sha256", config.webhookSecret).update(`${t}.${body}`).digest("hex")
        const response = await handleBillingWebhook(new Request("https://api.example/billing/checkout/events", {
          method: "POST", body, headers: { "noor-checkout-signature": `t=${t},v1=${hash}` },
        }))
        expect(response.status).toBe(200)
        return response.json()
      }
      const profile = async () => (await db.select().from(users).where(eq(users.id, userId)))[0]!
      const badges = async () => (await db.select().from(updates).where(and(
        eq(updates.bucket, UpdateBucket.User), eq(updates.entityId, userId),
      )).orderBy(updates.seq)).map((row) => {
        const update = UpdatesModel.decrypt(row).payload.update
        if (update.oneofKind !== "updatedUser") throw new Error("expected user update")
        return update.updatedUser.user?.badge?.kind
      })
      try {
        expect((await getBillingHandler({}, viewer)).plans.map((offer) => offer.code)).toEqual(["pro-monthly", "pro-yearly"])
        if (plan === "believer") {
          await expect(createCheckout({ userId, planCode: plan })).rejects.toThrow("unknown_plan")
          remote.orderId = "ord_legacy"
          await db.insert(billingOrders).values({
            id: remote.orderId, buyerUserId: userId, userId, planCode: plan, status: "pending", livemode: true,
            checkoutSessionId: "cs_live_legacy",
          })
        } else {
          const { url } = await createBillingCheckoutHandler({ plan }, viewer)
          remote.orderId = create.mock.calls[0]![1].orderId
          expect(url).toBe(session(remote.orderId, plan).url)
        }
        await receive("customer.subscription.created", "evt_active")
        await receive("checkout.session.completed", "evt_processing", "unpaid")
        expect(await profile()).toMatchObject({ isPro: false, badge: null })
        expect(await badges()).toEqual([])
        await expect(createCheckout({ userId, planCode: "pro-yearly" })).rejects.toThrow("checkout_in_progress")
        const paid = plan === "believer" ? "invoice.paid" : "checkout.session.async_payment_succeeded"
        await receive(paid, "evt_paid", "paid")
        expect(await receive(paid, "evt_paid", "paid")).toMatchObject({ outcome: "duplicate" })
        await receive("checkout.session.completed", "evt_again", "paid")
        expect(await profile()).toMatchObject({ isPro: true, badge })
        expect(await badges()).toEqual([kind])
        const other = encodeUser({ user: await profile(), min: true })
        expect(other.badge?.kind).toBe(kind)
        expect(other.isPro).toBeUndefined()
        expect(other.email).toBeUndefined()
        expect(await db.select().from(billingSubscriptions)).toHaveLength(1)
        await expect(createCheckout({ userId, planCode: "pro-yearly" })).rejects.toThrow("already_subscribed")
        remote.status = "past_due"
        await receive("invoice.payment_failed", "evt_retry")
        expect((await getBillingHandler({}, viewer)).me).toMatchObject({
          isPro: true, subscription: { status: "past_due", canManage: true },
        })
        remote.status = "active"
        remote.currentPeriodEnd += 365 * 86400
        await receive("invoice.paid", "evt_renewal")
        expect((await getBillingHandler({}, viewer)).me?.subscription?.paidThrough).toBe(BigInt(remote.currentPeriodEnd))
        expect(await badges()).toEqual([kind])
        remote.cancelAtPeriodEnd = true
        await receive("customer.subscription.updated", "evt_ending")
        setBillingOpenForTests(false)
        const account = await getBillingHandler({}, viewer)
        expect(account.me).toMatchObject({ isPro: true, subscription: { plan: badge, canManage: true, cancelAtPeriodEnd: true } })
        expect(account.plans).toEqual([])
        expect((await createBillingPortalHandler({}, viewer)).url).toBe("https://billing.stripe.com/portal")
        await expect(createCheckout({ userId, planCode: plan })).rejects.toThrow("billing_unavailable")
        remote.status = "canceled"
        await receive("customer.subscription.deleted", "evt_canceled")
        remote.status = "active"
        await receive("customer.subscription.updated", "evt_stale_snapshot")
        expect(await profile()).toMatchObject({ isPro: false, badge: null })
        expect(await badges()).toEqual([kind, undefined])
      } finally {
        get.mockRestore()
        portal.mockRestore()
        create.mockRestore()
      }
    })
  }
})
