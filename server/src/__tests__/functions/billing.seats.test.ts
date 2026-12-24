import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "../../db"
import { billingInvoices, billingOrders, billingSubscriptions, billingTeamSeats, members, spaces, users } from "../../db/schema"
import type { CheckoutConfig, CheckoutInvoice, CheckoutSubscriptionInfo } from "../../modules/billing/checkoutClient"
import {
  applyNotification, countSeats, createCheckout, createPortal, reviewTeamSeats, setBillingOpenForTests,
  setCheckoutConfigForTests, sweepTeamSeats, syncSeats, type CheckoutNotification,
} from "../../modules/billing/service"
import { adminEndPlan, adminSetPlan } from "../../modules/billing/admin"
import { syncTeamBadges } from "../../modules/billing/entitlements"
import { canUseTeamSeat } from "../../modules/billing/teamSeats"
import { createBillingPortalHandler, getBillingHandler } from "../../realtime/handlers/billing"
import { addSpaceMember } from "../../functions/space.addMember.shared"
import { joinPublicSpace } from "../../functions/space.joinPublicSpace"
import { updateMemberAccess } from "../../functions/space.updateMemberAccess"
import { handler as updateProfile } from "../../methods/updateProfile"
import { deleteMemberHandler } from "../../realtime/handlers/space.deleteMember"
import { setupTestLifecycle, testUtils } from "../setup"

const viewer = (userId: number) => ({
  userId, sessionId: 1, connectionId: "seat-billing", sendRaw: () => {}, sendRpcReply: () => {},
})
const now = () => Math.floor(Date.now() / 1000)
const end = now() + 180 * 86400
const base: CheckoutInvoice = {
  id: "in_Base", reason: "subscription_create", quantity: 5, previousQuantity: null,
  status: "paid", paidAt: now() - 185 * 86400, periodStart: end - 365 * 86400, periodEnd: end,
  paymentIntentId: "pi_Base",
}
const increase: CheckoutInvoice = {
  ...base, id: "in_Adjust", reason: "subscription_update", quantity: 7, previousQuantity: 5,
  periodStart: now() - 15, paidAt: now(), paymentIntentId: "pi_Adjust",
}

describe("annual Team seats", () => {
  setupTestLifecycle()
  let payer: number, spaceId: number, orderId: string
  let config: CheckoutConfig
  let remote: CheckoutSubscriptionInfo
  let serial = 0
  let reads = 0
  let writes = 0
  let mismatch = false
  let reviews: { reviewKey: string; target: number; invoiceId?: string }[]
  let suspend: (() => Promise<void>) | undefined
  let close: () => void

  beforeEach(async () => {
    reads = 0
    writes = 0
    mismatch = false
    reviews = []
    suspend = undefined
    spaceId = (await testUtils.createSpace())!.id
    payer = (await testUtils.createUser("owner@customer.example")).id
    await db.insert(members).values({ spaceId, userId: payer, role: "owner" })
    const checkout = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path.endsWith("/sessions")) {
          const input = await request.json() as { orderId: string; plan: string; quantity: number }
          orderId = input.orderId
          remote = {
            id: "sub_Team", plan: input.plan, orderId, status: "active", quantity: input.quantity,
            cancelAtPeriodEnd: false, currentPeriodEnd: end, pendingUpdate: null, latestInvoice: base,
          }
          return Response.json({ ...input, id: "cs_test_Team", url: "https://checkout.stripe.com/test", status: "open" })
        }
        if (path.endsWith("/seat-review")) {
          const input = await request.json() as (typeof reviews)[number]
          reviews.push(input)
          const block = suspend
          suspend = undefined
          if (block) await block()
          if (mismatch) return Response.json({ error: "seat_quote_mismatch" }, { status: 422 })
          return Response.json({ ...input, url: input.invoiceId ? "https://invoice.stripe.com/retry" : "https://billing.stripe.com/pay" })
        }
        if (path.endsWith("/empty-team")) {
          const input = await request.json() as { orderId: string; paid: number; periodEnd: number }
          if (input.paid !== 5 || input.orderId !== orderId || input.periodEnd !== end) return new Response(null, { status: 409 })
          writes++
          remote = { ...remote, cancelAtPeriodEnd: true }
          return Response.json(remote)
        }
        if (path.endsWith("/portal")) return Response.json({ url: "https://billing.stripe.com/manage" })
        if (request.method === "GET") {
          reads++
          const snapshot = structuredClone(remote)
          const block = suspend
          suspend = undefined
          if (block) await block()
          return Response.json(snapshot)
        }
        writes++
        if (remote.plan === "team-monthly" && path.endsWith("/subscriptions/sub_Team")) {
          const input = await request.json() as { quantity: number }
          remote = { ...remote, quantity: input.quantity }
          return Response.json(remote)
        }
        return Response.json({ error: "unexpected_mutation" }, { status: 400 })
      },
    })
    close = () => { void checkout.stop(true) }
    config = {
      baseUrl: checkout.url.origin, appId: "inline", live: false, apiToken: "a".repeat(40),
      webhookSecret: "b".repeat(40), plans: ["team-yearly", "team-monthly"],
    }
    setCheckoutConfigForTests(config)
    setBillingOpenForTests(true)
  })
  afterEach(() => {
    close()
    setCheckoutConfigForTests(undefined)
    setBillingOpenForTests(undefined)
  })

  const add = async (options: { email?: string; invited?: boolean; guest?: boolean; admin?: boolean } = {}) => {
    const user = await testUtils.createUser(options.email ?? `member${++serial}@customer.example`)
    await db.insert(members).values({
      spaceId, userId: user.id, invitedBy: options.invited === false ? null : payer,
      role: options.admin ? "admin" : "member", canAccessPublicChats: !options.guest,
    })
    return user.id
  }
  const receive = (type: string, invoice?: CheckoutInvoice, other: Partial<CheckoutNotification> = {}) =>
    applyNotification(config, {
      type, id: `evt_${++serial}`, orderId, plan: "team-yearly", appId: "inline", created: now(), livemode: false,
      subscriptionId: remote.id, objectId: invoice?.id ?? remote.id, invoice, paymentIntentId: invoice?.paymentIntentId, ...other,
    })
  const subscribe = async () => {
    for (let i = 0; i < 4; i++) await add()
    await createCheckout({ userId: payer, spaceId, planCode: "team-yearly" })
    await receive("invoice.paid", base)
  }
  const account = async (id = payer) => (await getBillingHandler({}, viewer(id))).spaces[0]!
  const hasSeat = (id: number) => db.transaction((tx) => canUseTeamSeat(tx, spaceId, id))
  const subscription = async () => (await db.select().from(billingSubscriptions))[0]!
  const refuse = () => {
    remote = { ...remote, latestInvoice: { ...increase, attempted: true, status: "open", paidAt: null },
      pendingUpdate: { expiresAt: now() + 3600, quantity: 7 } }
  }
  const settle = async () => {
    remote = { ...remote, pendingUpdate: null, latestInvoice: increase, quantity: 7 }
    await receive("invoice.paid", increase)
  }

  test("public spaces cannot buy or be granted a plan even when public joining is off", async () => {
    await db.update(spaces).set({ isPublic: true }).where(eq(spaces.id, spaceId))
    expect((await getBillingHandler({}, viewer(payer))).spaces).toHaveLength(0)
    for (const planCode of config.plans) {
      await expect(createCheckout({ userId: payer, spaceId, planCode })).rejects.toThrow("billing_unavailable")
    }
    await expect(adminSetPlan({ spaceId }, { plan: "business", funding: "comp", paidThrough: null }, null))
      .rejects.toThrow("invalid_input")
    expect(await db.select().from(billingOrders)).toHaveLength(0)
    expect(await db.select().from(billingSubscriptions)).toHaveLength(0)
  })

  test("a previously issued payment cannot turn a public space Pro, even on a later replay", async () => {
    for (let i = 0; i < 4; i++) await add()
    const input = { userId: payer, spaceId, planCode: "team-yearly" }
    await createCheckout(input)
    await db.update(spaces).set({ isPublic: true }).where(eq(spaces.id, spaceId))
    await expect(createCheckout(input)).rejects.toThrow("billing_unavailable")
    await receive("invoice.paid", base)
    expect((await db.select().from(billingOrders))[0]).toMatchObject({ status: "reconcile", checkoutUrl: null })
    await db.update(spaces).set({ isPublic: false }).where(eq(spaces.id, spaceId))
    await receive("invoice.paid", base)
    await expect(createCheckout(input)).rejects.toThrow("checkout_in_progress")
    expect(await db.select().from(billingSubscriptions)).toHaveLength(0)
    expect((await account()).isPro).toBe(false)
  })

  test("a paid team seat supplies the Pro badge only, without overriding personal plans or granting it to guests", async () => {
    await subscribe()
    const guest = await add({ guest: true })
    const extra = await add()
    await account()
    const profile = async (id: number) => (await db.select({ badge: users.badge, personal: users.isPro })
      .from(users).where(eq(users.id, id)))[0]!
    await syncTeamBadges()
    expect(await profile(payer)).toEqual({ badge: "pro", personal: false })
    expect(await profile(guest)).toEqual({ badge: null, personal: false })
    expect(await profile(extra)).toEqual({ badge: null, personal: false })
    expect(await syncTeamBadges()).toBe(0)
    await adminSetPlan({ userId: payer }, { plan: "believer", funding: "comp", paidThrough: null }, null)
    await syncTeamBadges()
    expect(await profile(payer)).toEqual({ badge: "believer", personal: true })
    await adminEndPlan({ userId: payer })
    expect(await profile(payer)).toEqual({ badge: "pro", personal: false })
    await db.delete(members).where(eq(members.userId, payer))
    await syncTeamBadges()
    expect(await profile(payer)).toEqual({ badge: null, personal: false })
  })

  test("a negotiated Business subscription cannot be replaced by Team checkout", async () => {
    await adminSetPlan({ spaceId }, { plan: "business", funding: "comp", paidThrough: null }, null)
    await expect(createCheckout({ userId: payer, spaceId, planCode: "team-monthly" })).rejects.toThrow("already_subscribed")
    expect((await subscription()).plan).toBe("business")
    expect(await db.select().from(billingOrders)).toHaveLength(0)
  })

  test("automatic monthly sync cannot bill for new members in a public space", async () => {
    for (let i = 0; i < 4; i++) await add()
    await createCheckout({ userId: payer, spaceId, planCode: "team-monthly" })
    await receive("invoice.paid", base, { plan: "team-monthly" })
    await db.update(spaces).set({ isPublic: true }).where(eq(spaces.id, spaceId))
    await add()
    expect(await syncSeats()).toBe(0)
    expect((await subscription()).seats).toBe(5)
  })

  test("one count for a quote and checkout, including a phone-only user and excluding staff and guests", async () => {
    await add({ email: "worker@INLINE.Chat", admin: true })
    await add({ guest: true })
    await add({ email: "customer@inline.chat.example" })
    await add({ email: "customer@sub.inline.chat" })
    const phone = await add()
    await db.update(users).set({ email: null, phoneNumber: "+12025550144" }).where(eq(users.id, phone))
    await db.update(members).set({ canAccessPublicChats: null }).where(eq(members.userId, phone))
    for (const flags of [{ pendingSetup: true }, { bot: true }, { deleted: true }]) {
      await db.update(users).set(flags).where(eq(users.id, await add()))
    }
    expect(await countSeats(spaceId)).toBe(4)
    expect((await account()).billableMembers).toBe(4)
    await createCheckout({ userId: payer, spaceId, planCode: "team-yearly" })
    expect(remote.quantity).toBe(4)
  })

  test("zero eligible members cannot buy a phantom seat", async () => {
    await db.update(users).set({ email: "owner@INLINE.chat" }).where(eq(users.id, payer))
    expect(await countSeats(spaceId)).toBe(0)
    await expect(createCheckout({ userId: payer, spaceId, planCode: "team-yearly" })).rejects.toThrow("no_billable_members")
    expect(await db.select().from(billingOrders)).toHaveLength(0)
  })

  test("an empty paid team keeps the term and stops renewal, replacements cannot restart it silently", async () => {
    await subscribe()
    await db.update(users).set({ pendingSetup: true })
    await sweepTeamSeats()
    await sweepTeamSeats()
    expect(writes).toBe(1)
    expect(await subscription()).toMatchObject({ seats: 5, paidThrough: new Date(end * 1000), cancelAtPeriodEnd: true })
    await add()
    await sweepTeamSeats()
    expect(writes).toBe(1)
    expect((await subscription()).cancelAtPeriodEnd).toBe(true)
  })

  test("invitations, setup completion, promotions and departures reuse capacity before billing", async () => {
    await subscribe()
    const pending = await add()
    await db.update(users).set({ pendingSetup: true }).where(eq(users.id, pending))
    const guest = await add({ guest: true })
    expect((await account()).seatReview).toBeUndefined()
    await db.update(users).set({ pendingSetup: false }).where(eq(users.id, pending))
    const first = (await account()).seatReview!
    expect(first.targetSeats).toBe(6)
    expect(Number(first.reviewBy)).toBeGreaterThan(now() + 6 * 86400)
    await db.update(members).set({ canAccessPublicChats: true }).where(eq(members.userId, guest))
    const second = (await account()).seatReview!
    expect(second.targetSeats).toBe(7)
    expect(second.reviewBy).toBe(first.reviewBy)
    await expect(reviewTeamSeats(payer, spaceId, first.reviewKey!)).rejects.toThrow("seat_review_changed")
    await db.delete(members).where(eq(members.userId, guest))
    await db.delete(members).where(eq(members.userId, pending))
    expect((await account()).seatReview).toBeUndefined()
    await add()
    expect((await account()).seatReview!.reviewBy).toBe(first.reviewBy)
    expect(reviews).toHaveLength(0)
    expect(writes).toBe(0)
  })

  test("canonical invite, guest promotion, signup, public join and removal only change the pending batch", async () => {
    await subscribe()
    const invitee = await testUtils.createUser("invited@customer.example")
    await db.update(users).set({ pendingSetup: true }).where(eq(users.id, invitee.id))
    await addSpaceMember({ actorUserId: payer, spaceId, admission: "manageMembers",
      target: { kind: "userId", userId: invitee.id } })
    const guest = await testUtils.createUser("guest@customer.example")
    await addSpaceMember({ actorUserId: payer, spaceId, admission: "manageMembers",
      target: { kind: "userId", userId: guest.id }, canAccessPublicChats: false })
    expect((await account()).billableMembers).toBe(5)
    await updateProfile({ firstName: "Tester" }, { currentUserId: invitee.id, currentSessionId: 1, ip: undefined })
    expect((await account()).billableMembers).toBe(6)
    await updateMemberAccess({
      spaceId: BigInt(spaceId), userId: BigInt(guest.id),
      role: { role: { oneofKind: "member", member: { canAccessPublicChats: true } } },
    }, testUtils.functionContext({ userId: payer, sessionId: 1 }))
    expect((await account()).seatReview).toMatchObject({ targetSeats: 7, provisionalSeats: 2 })
    await db.update(spaces).set({ handle: "AnnualStudio", isPublic: true, canPublicJoin: true }).where(eq(spaces.id, spaceId))
    const publicUser = await testUtils.createUser("public@customer.example")
    await joinPublicSpace({ handle: "AnnualStudio" }, { currentUserId: publicUser.id, currentSessionId: 1 })
    expect((await account()).seatReview).toBeUndefined()
    expect((await account()).billableMembers).toBeUndefined()
    await expect(reviewTeamSeats(payer, spaceId, "stale")).rejects.toThrow("billing_unavailable")
    expect((await createPortal({ userId: payer, spaceId })).url).toEndWith("/manage")
    await db.update(spaces).set({ isPublic: false, canPublicJoin: false }).where(eq(spaces.id, spaceId))
    expect((await account()).seatReview).toMatchObject({ targetSeats: 8, provisionalSeats: 2 })
    await deleteMemberHandler({ spaceId: BigInt(spaceId), userId: BigInt(guest.id), blockJoin: false }, viewer(payer))
    expect((await account()).seatReview).toMatchObject({ targetSeats: 7, provisionalSeats: 1 })
    expect(writes).toBe(0)
    expect(reviews).toHaveLength(0)
  })

  test("other admins see the count only, departure preserves payer management without exposing a roster", async () => {
    await subscribe()
    const admin = await add({ admin: true })
    const member = await add()
    const key = (await account()).seatReview!.reviewKey!
    expect((await account(admin)).seatReview?.reviewKey).toBeUndefined()
    expect((await getBillingHandler({}, viewer(member))).spaces).toHaveLength(0)
    await expect(reviewTeamSeats(admin, spaceId, key)).rejects.toThrow("not_payer")
    await db.delete(members).where(eq(members.userId, payer))
    expect((await account()).billableMembers).toBeUndefined()
    expect((await account()).seatReview).toBeUndefined()
    expect((await account(admin)).seatReview?.status).toBe("blocked")
    await expect(reviewTeamSeats(payer, spaceId, key)).rejects.toThrow("not_space_admin")
    expect((await createPortal({ userId: payer, spaceId })).url).toEndWith("/manage")
  })

  test("a payer who loses admin access during the provider call never receives a review URL", async () => {
    await subscribe()
    const other = await add({ admin: true })
    const key = (await account()).seatReview!.reviewKey!
    suspend = async () => {
      await db.update(members).set({ role: "member" }).where(eq(members.userId, payer))
    }
    await expect(reviewTeamSeats(payer, spaceId, key)).rejects.toThrow("seat_review_changed")
    expect((await account(other)).seatReview?.status).toBe("blocked")
    expect((await account()).seatReview).toBeUndefined()
    expect(reviews).toHaveLength(1)
    expect(writes).toBe(0)
  })

  test("a departure during the provider call blocks the larger quote and preserves the paid seats", async () => {
    await subscribe()
    await add()
    const leaving = await add()
    const key = (await account()).seatReview!.reviewKey!
    suspend = async () => {
      await db.delete(members).where(eq(members.userId, leaving))
    }
    await expect(reviewTeamSeats(payer, spaceId, key)).rejects.toThrow("seat_review_changed")
    const updated = await account()
    expect(updated.billableMembers).toBe(6)
    expect(updated.subscription?.seats).toBe(5)
    expect(updated.seatReview?.reviewKey).toBeUndefined()
    expect(reviews).toHaveLength(1)
    expect(writes).toBe(0)
  })

  test("five provisional seats, no public overage, and no loss of existing paid access after seven days", async () => {
    await subscribe()
    const linked = await add({ invited: false })
    const extras = []
    for (let i = 0; i < 6; i++) extras.push(await add())
    await sweepTeamSeats()
    expect((await account()).seatReview?.provisionalSeats).toBe(5)
    expect(await hasSeat(linked)).toBe(false)
    expect(await hasSeat(extras[0]!)).toBe(true)
    expect(await hasSeat(extras[5]!)).toBe(false)
    await db.update(billingTeamSeats).set({ reviewBy: new Date(Date.now() - 1000) })
    expect((await account()).seatReview?.status).toBe("overdue")
    expect(await hasSeat(payer)).toBe(true)
    expect(await hasSeat(extras[0]!)).toBe(false)
    expect((await account()).isPro).toBe(true)
    expect((await db.select().from(members))).toHaveLength(12)
    expect(await syncSeats()).toBe(0)
    expect(writes).toBe(0)
  })

  test("seat access respects rollout, the checkout environment and a missing first sweep", async () => {
    await subscribe()
    await db.delete(billingTeamSeats)
    const linked = await add({ invited: false })
    const approved = await add()
    expect(await hasSeat(payer)).toBe(true)
    expect(await hasSeat(linked)).toBe(false)
    expect(await hasSeat(approved)).toBe(true)
    await sweepTeamSeats()
    expect(await hasSeat(linked)).toBe(false)
    setCheckoutConfigForTests({ ...config, annualSeatReviews: false })
    expect(await hasSeat(linked)).toBe(true)
    setCheckoutConfigForTests({ ...config, live: true, annualSeatReviews: true })
    expect(await hasSeat(linked)).toBe(true)
    setCheckoutConfigForTests(config)
    expect(await hasSeat(linked)).toBe(false)
  })

  test("an unapproved increase never rolls into the next annual invoice", async () => {
    await subscribe()
    await add()
    await add()
    const old = (await account()).seatReview!
    await reviewTeamSeats(payer, spaceId, old.reviewKey!)
    const renewal = { ...base, id: "in_Renewal", reason: "subscription_cycle", paymentIntentId: "pi_Renewal",
      periodStart: end, periodEnd: end + 365 * 86400, paidAt: end }
    remote = { ...remote, latestInvoice: renewal, currentPeriodEnd: renewal.periodEnd }
    await receive("invoice.paid", renewal)
    const renewed = await account()
    expect(renewed.subscription?.seats).toBe(5)
    expect(renewed.subscription?.paidThrough).toBe(BigInt(renewal.periodEnd))
    expect(renewed.seatReview?.status).toBe("pending")
    expect(renewed.seatReview?.reviewKey).not.toBe(old.reviewKey)
    await expect(reviewTeamSeats(payer, spaceId, old.reviewKey!)).rejects.toThrow("seat_review_changed")
    await receive("invoice.paid", increase)
    expect((await subscription()).seats).toBe(5)
    expect(writes).toBe(0)
    expect(reviews).toHaveLength(1)
  })

  test("one frozen target across workers, failure, retry, and two later roster changes", async () => {
    await subscribe()
    await add()
    await add()
    const review = (await account()).seatReview!
    expect(review.targetSeats).toBe(7)
    expect(review.renewalUsdCents).toBe(140000n)
    expect(Number(review.estimateUsdCents)).toBeCloseTo(19726, -1)
    const open = () => createBillingPortalHandler({ spaceId: BigInt(spaceId), seatReviewKey: review.reviewKey }, viewer(payer))
    await Promise.all([open(), open()])
    expect(new Set(reviews.map((r) => r.reviewKey)).size).toBe(1)
    await add()
    await add()
    expect((await account()).seatReview?.targetSeats).toBe(7)
    refuse()
    await receive("invoice.payment_failed", remote.latestInvoice!)
    await receive("invoice.payment_action_required", remote.latestInvoice!)
    expect(await syncSeats()).toBe(0)
    expect(writes).toBe(0)
    expect((await account()).seatReview?.status).toBe("payment_needed")
    expect((await subscription()).seats).toBe(5)
    expect((await open()).url).toEndWith("/retry")
    expect(reviews.at(-1)).toMatchObject({ invoiceId: increase.id, target: 7 })
    await settle()
    expect((await subscription()).seats).toBe(7)
    expect((await subscription()).paidThrough?.getTime()).toBe(end * 1000)
    expect((await account()).seatReview?.targetSeats).toBe(9)
    await expect(reviewTeamSeats(payer, spaceId, review.reviewKey!)).rejects.toThrow("seat_review_changed")
  })

  test("only the monthly subscription syncs prorated quantities using the same exclusions", async () => {
    for (let i = 0; i < 4; i++) await add()
    await createCheckout({ userId: payer, spaceId, planCode: "team-monthly" })
    await receive("invoice.paid", base, { plan: "team-monthly" })
    await add({ guest: true })
    await add({ email: "Staff@INLINE.chat" })
    expect(await syncSeats()).toBe(0)
    expect(writes).toBe(0)
    await add()
    expect(await syncSeats()).toBe(1)
    expect(remote.quantity).toBe(6)
    expect((await subscription()).seats).toBe(6)
    expect((await account()).seatReview).toBeUndefined()
    expect(await syncSeats()).toBe(0)
    expect(writes).toBe(1)
  })

  test("an unsafe proration preview stops a second attempt without revoking paid access", async () => {
    await subscribe()
    await add()
    await add()
    const { reviewKey } = (await account()).seatReview!
    mismatch = true
    await expect(reviewTeamSeats(payer, spaceId, reviewKey!)).rejects.toThrow("seat_review_changed")
    await sweepTeamSeats()
    await receive("customer.subscription.updated")
    const updated = await account()
    expect(updated.isPro).toBe(true)
    expect(updated.subscription!.seats).toBe(5)
    expect(updated.seatReview?.status).toBe("reconcile")
    expect(updated.seatReview?.reviewKey).toBeUndefined()
    await expect(reviewTeamSeats(payer, spaceId, reviewKey!)).rejects.toThrow("seat_review_changed")
    expect(reviews).toHaveLength(1)
  })

  test("a pending review cannot outlive the paid term or be approved while canceling or past due", async () => {
    await subscribe()
    await add()
    const soon = now() + 120
    await db.update(billingSubscriptions).set({ paidThrough: new Date(soon * 1000) })
    const review = (await account()).seatReview!
    expect(review.reviewBy).toBe(BigInt(soon))
    await db.update(billingSubscriptions).set({ cancelAtPeriodEnd: true })
    expect((await account()).seatReview?.status).toBe("blocked")
    await expect(reviewTeamSeats(payer, spaceId, review.reviewKey!)).rejects.toThrow("seat_review_changed")
    await db.update(billingSubscriptions).set({ cancelAtPeriodEnd: false, status: "past_due" })
    expect((await account()).seatReview?.reviewKey).toBeUndefined()
    await db.update(billingSubscriptions).set({ status: "active", paidThrough: new Date(Date.now() - 1000) })
    expect((await account()).seatReview?.reviewKey).toBeUndefined()
    expect((await account()).isPro).toBe(true)
    expect(reviews).toHaveLength(0)
  })

  test("a subscription quantity without the adjustment payment cannot grant seats", async () => {
    await subscribe()
    await add()
    await add()
    remote = { ...remote, quantity: 7 }
    await receive("customer.subscription.updated")
    expect((await subscription()).seats).toBe(5)
    expect((await account()).seatReview).toMatchObject({ status: "processing", targetSeats: 7 })
    expect((await account()).seatReview?.reviewKey).toBeUndefined()
    await settle()
    expect((await subscription()).seats).toBe(7)
    expect((await account()).seatReview).toBeUndefined()
  })

  test("a lost payment webhook is recovered by the sweep without a second approval or renewal", async () => {
    await subscribe()
    await add()
    await add()
    const key = (await account()).seatReview!.reviewKey!
    await reviewTeamSeats(payer, spaceId, key)
    await db.update(billingTeamSeats).set({ openedAt: new Date(Date.now() - 360_000) })
    remote = { ...remote, quantity: 7, latestInvoice: increase }
    await Promise.all([sweepTeamSeats(), sweepTeamSeats()])
    expect(reviews).toHaveLength(1)
    expect(await subscription()).toMatchObject({ seats: 7, paidThrough: new Date(end * 1000) })
    expect((await account()).seatReview).toBeUndefined()
    expect(await db.select().from(billingInvoices)).toHaveLength(2)
  })

  test("a timed-out callback can replay its receipt without another provider read", async () => {
    await subscribe()
    const event = { id: "evt_AfterTimeout" }
    expect(await receive("customer.subscription.updated", undefined, event)).toBe("applied")
    const before = reads
    expect(await receive("customer.subscription.updated", undefined, event)).toBe("duplicate")
    expect(reads).toBe(before)
    expect((await subscription()).seats).toBe(5)
  })

  test("the previous relay can still renew an annual plan before seat reviews are enabled", async () => {
    config = { ...config, annualSeatReviews: false }
    setCheckoutConfigForTests(config)
    await subscribe()
    await add()
    const nextEnd = end + 365 * 86400
    remote = { ...remote, currentPeriodEnd: nextEnd, latestInvoice: undefined }
    await receive("invoice.paid")
    expect((await subscription()).paidThrough?.getTime()).toBe(nextEnd * 1000)
    expect((await subscription()).seats).toBe(5)
    expect((await account()).seatReview).toBeUndefined()
    expect(await syncSeats()).toBe(0)
    expect(writes).toBe(0)
  })

  test("a stale failed-payment read cannot overwrite an accepted adjustment", async () => {
    await subscribe()
    await add()
    await add()
    refuse()
    const lookup = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    suspend = async () => { lookup.resolve(); await release.promise }
    const before = reads
    const late = receive("invoice.payment_failed", remote.latestInvoice!)
    await lookup.promise
    try { await settle() } finally { release.resolve() }
    await late
    expect(reads - before).toBe(3)
    expect((await subscription()).seats).toBe(7)
    expect((await account()).seatReview).toBeUndefined()
  })

  test("payment and provider quantity must both land, and renewal failure cannot advance paid time", async () => {
    await subscribe()
    await add()
    await add()
    await receive("invoice.paid", increase)
    expect((await subscription()).seats).toBe(5)
    expect((await account()).seatReview?.status).toBe("processing")
    expect((await account()).seatReview?.reviewKey).toBeUndefined()
    remote = { ...remote, latestInvoice: increase }
    await receive("customer.subscription.updated")
    expect((await account()).seatReview?.status).toBe("processing")
    remote = { ...remote, quantity: 7 }
    await receive("customer.subscription.pending_update_applied")
    expect((await subscription()).seats).toBe(7)
    remote = { ...remote, currentPeriodEnd: end + 365 * 86400, latestInvoice: null, status: "past_due" }
    await receive("invoice.payment_failed")
    expect((await subscription()).paidThrough?.getTime()).toBe(end * 1000)
    expect((await subscription()).seats).toBe(7)
  })

  test("a replacement portal link cannot change an active quote or reopen after the roster shrinks", async () => {
    await subscribe()
    await add()
    const first = (await account()).seatReview!
    await reviewTeamSeats(payer, spaceId, first.reviewKey!)
    const added = await add()
    const addedAgain = await add()
    await db.update(billingTeamSeats).set({ openedAt: new Date(Date.now() - 6 * 60_000) })
    await sweepTeamSeats()
    const replacement = (await account()).seatReview!
    expect(replacement.targetSeats).toBe(6)
    expect(replacement.reviewKey).not.toBe(first.reviewKey)
    await reviewTeamSeats(payer, spaceId, replacement.reviewKey!)
    expect(reviews.map((r) => r.target)).toEqual([6, 6])
    await db.update(billingTeamSeats).set({ openedAt: new Date(Date.now() - 66 * 60_000), checkedAt: null })
    await sweepTeamSeats()
    const current = (await account()).seatReview!
    expect(current.targetSeats).toBe(8)
    await reviewTeamSeats(payer, spaceId, current.reviewKey!)
    await db.delete(members).where(eq(members.userId, added))
    expect((await account()).seatReview?.reviewKey).toBeUndefined()
    await expect(reviewTeamSeats(payer, spaceId, current.reviewKey!)).rejects.toThrow("seat_review_changed")
    await db.delete(members).where(eq(members.userId, addedAgain))
    await db.update(billingTeamSeats).set({ openedAt: new Date(Date.now() - 66 * 60_000), checkedAt: null })
    await sweepTeamSeats()
    expect((await account()).seatReview?.targetSeats).toBe(6)
    expect((await account()).seatReview?.reviewKey).toBeDefined()
  })

  test("voiding or abandoning an adjustment releases the stale quote only after a provider refresh", async () => {
    await subscribe()
    await add()
    await add()
    const first = (await account()).seatReview!
    await reviewTeamSeats(payer, spaceId, first.reviewKey!)
    await db.update(billingTeamSeats).set({ openedAt: new Date(Date.now() - 360_000) })
    await sweepTeamSeats()
    const next = (await account()).seatReview!
    expect(next.reviewKey).not.toBe(first.reviewKey)
    refuse()
    await receive("invoice.payment_failed", remote.latestInvoice!)
    remote = { ...remote, latestInvoice: { ...increase, status: "void", paidAt: null }, pendingUpdate: null }
    await receive("customer.subscription.pending_update_expired")
    expect((await account()).seatReview?.status).toBe("pending")
    expect((await account()).seatReview?.reviewKey).not.toBe(next.reviewKey)
    expect((await subscription()).seats).toBe(5)
  })

  test("partial, full and repeated adjustment refunds preserve the paid base and renewal date", async () => {
    await subscribe()
    await add()
    await add()
    await settle()
    await receive("charge.refunded", increase, { fullyRefunded: false })
    expect((await subscription()).seats).toBe(7)
    await receive("charge.refunded", increase, { fullyRefunded: true })
    await receive("invoice.paid", increase)
    await receive("charge.refunded", increase, { fullyRefunded: true })
    expect((await subscription()).seats).toBe(5)
    expect((await subscription()).paidThrough?.getTime()).toBe(end * 1000)
    expect((await db.select().from(spaces))[0]?.isPro).toBe(true)
    expect(await db.select().from(billingInvoices)).toHaveLength(2)
    expect((await account()).seatReview?.reviewKey).toBeUndefined()
    await receive("charge.refunded", undefined, { fullyRefunded: true })
    expect((await account()).isPro).toBe(true)
  })

  test("a refunded batch can be purchased again after Stripe restores the base quantity", async () => {
    await subscribe()
    await add()
    await add()
    await settle()
    remote = { ...remote, quantity: 5 }
    await receive("charge.refunded", increase, { fullyRefunded: true })
    expect((await subscription()).seats).toBe(5)
    expect((await account()).seatReview?.status).toBe("overdue")
    const repeat = { ...increase, id: "in_Repeat", paymentIntentId: "pi_Repeat", periodStart: now() }
    remote = { ...remote, quantity: 7, latestInvoice: repeat }
    await receive("invoice.paid", repeat)
    expect((await subscription()).seats).toBe(7)
    expect((await account()).seatReview).toBeUndefined()
    await receive("charge.refunded", increase, { fullyRefunded: true })
    expect((await subscription()).seats).toBe(7)
  })

  test("a decline without a supported retry URL cannot open a competing confirmation", async () => {
    await subscribe()
    await add()
    await add()
    refuse()
    remote = { ...remote, latestInvoice: { ...remote.latestInvoice!, retryAvailable: false } }
    await receive("invoice.payment_failed", remote.latestInvoice!)
    const review = (await account()).seatReview!
    expect(review.status).toBe("payment_window")
    expect(review.reviewKey).toBeUndefined()
    expect((await subscription()).seats).toBe(5)
  })

  test("a full refund arriving before the paid adjustment never grants its extra seats", async () => {
    await subscribe()
    await add()
    await add()
    remote = { ...remote, quantity: 7, latestInvoice: increase }
    await receive("charge.refunded", increase, { fullyRefunded: true })
    await receive("invoice.paid", increase)
    expect((await subscription()).seats).toBe(5)
    expect((await account()).seatReview?.status).toBe("reconcile")
    expect((await account()).isPro).toBe(true)
  })

  test("a refund of an earlier increase never erases later paid seats", async () => {
    await subscribe()
    await add()
    await add()
    await settle()
    const extra = { ...increase, id: "in_More", paymentIntentId: "pi_More", quantity: 9, previousQuantity: 7, periodStart: now() }
    remote = { ...remote, quantity: 9, latestInvoice: extra }
    await receive("invoice.paid", extra)
    expect((await subscription()).seats).toBe(9)
    await receive("charge.refunded", increase, { fullyRefunded: true })
    expect((await subscription()).seats).toBe(7)
    expect((await account()).isPro).toBe(true)
    expect((await account()).seatReview?.status).toBe("reconcile")
    expect((await account()).seatReview?.targetSeats).toBe(9)
    const before = reads
    await sweepTeamSeats(new Date(Date.now() + 600_000))
    expect(reads).toBe(before)
  })

  test("a refund with only the recorded PaymentIntent rolls back the adjustment", async () => {
    await subscribe()
    await add()
    await add()
    await settle()
    remote = { ...remote, quantity: 5 }
    await receive("charge.refunded", undefined, {
      fullyRefunded: true, paymentIntentId: increase.paymentIntentId, subscriptionId: null,
    })
    expect((await subscription()).seats).toBe(5)
    expect((await account()).isPro).toBe(true)
  })

  test("a refunded payment stays refunded on a replay, only a newer paid term revives it", async () => {
    await subscribe()
    await receive("charge.refunded", base, { fullyRefunded: true })
    await receive("invoice.paid", base)
    expect((await subscription()).status).toBe("refunded")
    const renewal = { ...base, id: "in_Renewal", reason: "subscription_cycle", paymentIntentId: "pi_Renewal",
      periodStart: end, periodEnd: end + 365 * 86400 }
    remote = { ...remote, currentPeriodEnd: renewal.periodEnd, latestInvoice: renewal }
    await receive("invoice.paid", renewal)
    await receive("charge.refunded", base, { fullyRefunded: true })
    expect((await subscription()).endedAt).toBeNull()
    expect((await account()).isPro).toBe(true)
  })
})
