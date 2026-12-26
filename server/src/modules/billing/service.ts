import { randomBytes } from "node:crypto"
import { db } from "@in/server/db"
import {
  billingEvents,
  billingTeamSeats,
  billingOrders,
  billingSubscriptions,
  billingWalletEntries,
  members,
  spaces,
  users,
  type DbBillingOrder,
  type DbBillingSubscription,
} from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { isProd } from "@in/server/env"
import { Log } from "@in/server/utils/log"
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm"
import { findPlan, prepaidEnd, type CatalogPlan } from "./catalog"
import {
  checkoutService,
  CheckoutServiceError,
  checkoutConfig,
  type CheckoutConfig,
  type CheckoutSubscriptionInfo,
  type CheckoutInvoice,
} from "./checkoutClient"
import {
  billedByStripe,
  CREDIT_RENEWAL_GRACE_MS,
  creditBalance,
  endedStripeStatuses,
  expireLapsedSubscriptions,
  grantsAccess,
  liveGrantsAccess,
  liveSubscription,
  privateBillingSpace,
  refreshProFlag,
  stoppableStatuses,
  subjectKey,
  subjectOf,
  type Subject,
} from "./entitlements"
import { dueCreditPlanIds, prefetchRates, renewCreditPlan } from "./credit"
import { runProPushes, type ProPush } from "./notify"
import { countSeats, hasSpaceAuthority, isAnnualTeam, refreshTeamSeats, RENEWAL_SEATS_MS, reviewsEnabled, seatReviewFor, unusedPortalLifetime } from "./teamSeats"
import { baseReasons, hasUnrefundedPayment, isCheckoutInvoice, paidCapacity, recordInvoice, refundPayment } from "./invoices"

export { countSeats } from "./teamSeats"

const log = new Log("billing")

export { checkoutConfig, setCheckoutConfigForTests } from "./checkoutClient"

/** `INLINE_BILLING_OPEN` as a list of user IDs ("12,34"): only those people can buy. Null for any other value. */
export const salesBuyers = (flag: string | undefined): ReadonlySet<number> | null =>
  flag && /^\s*\d+\s*(,\s*\d+\s*)*$/.test(flag) ? new Set(flag.split(",").map(Number)) : null

/**
 * One switch, `INLINE_BILLING_OPEN`: "true" sells to everyone, a list of user IDs sells to those
 * people, anything else is closed. Production also needs a live seller. Outside production, live
 * plans never sell and test plans sell unless the switch is "false" or a list.
 * A pause leaves existing payers' portal, signed webhooks, credit plans, the sweeper,
 * seat sync and admin running, and closes payment pages that are still open.
 */
export const salesOpen = (input: { isProd: boolean; flag: string | undefined; live: boolean; userId?: number }) => {
  if (input.isProd !== input.live) return false
  const buyers = salesBuyers(input.flag)
  if (buyers) return input.userId !== undefined && buyers.has(input.userId)
  return input.isProd ? input.flag === "true" : input.flag !== "false"
}

let billingOpenOverride: boolean | undefined
export const billingOpen = (userId?: number) => billingOpenOverride
  ?? salesOpen({ isProd, flag: process.env["INLINE_BILLING_OPEN"], live: checkoutConfig()?.live === true, ...(userId !== undefined ? { userId } : {}) })
/** Tests only. Closed sandbox billing still allows staff previews. */
export const setBillingOpenForTests = (open: boolean | undefined) => {
  billingOpenOverride = open
}

export const isStaffEmail = (email: string | null | undefined) => !!email && email.toLowerCase().endsWith("@inline.chat")

export const billingOpenFor = async (userId: number) => {
  if (billingOpen(userId)) return true
  if (isProd || checkoutConfig()?.live) return false
  const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1)
  return isStaffEmail(user?.email)
}

export class BillingError extends Error {
  constructor(readonly code:
    | "billing_unavailable"
    | "unknown_plan"
    | "not_space_admin"
    | "already_subscribed"
    | "no_subscription"
    | "not_payer"
    | "no_billable_members"
    | "seat_review_changed"
    | "checkout_in_progress"
    | "checkout_failed") {
    super(code)
  }
}

// MARK: - Notifications from the checkout service

/** The JSON body the checkout service signs and forwards for each Stripe event. */
export interface CheckoutNotification {
  readonly id: string
  readonly type: string
  readonly created: number
  readonly livemode: boolean
  readonly appId: string
  readonly orderId: string
  readonly plan: string
  readonly objectId: string
  readonly checkoutSessionId?: string | null
  readonly subscriptionId?: string | null
  readonly paymentIntentId?: string | null
  readonly status?: string | null
  readonly paymentStatus?: string | null
  readonly amountRefunded?: number | null
  readonly invoice?: CheckoutInvoice
  /** False for a partial refund. Absent from older service builds, treated as full. */
  readonly fullyRefunded?: boolean | null
}

export const parseNotification = (body: string): CheckoutNotification | null => {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const event = value as Record<string, unknown>
  const isString = (key: string) => typeof event[key] === "string" && (event[key] as string).length > 0
  if (!isString("id") || !isString("type") || !isString("appId") || !isString("orderId") || !isString("plan")) return null
  if (typeof event["livemode"] !== "boolean") return null
  if (event["invoice"] !== undefined && !isCheckoutInvoice(event["invoice"])) return null
  if (event["fullyRefunded"] != null && typeof event["fullyRefunded"] !== "boolean") return null
  return event as unknown as CheckoutNotification
}

export type NotificationOutcome = "applied" | "duplicate" | "ignored"

/** A checkout that needs no payment (a full discount, or a trial) is as settled as a paid one. */
export const paidStatuses = new Set(["paid", "no_payment_required"])

/** Our own request to re-read Stripe, not a Stripe event. It leaves no receipt. */
const RECONCILE = "subscription.reconcile"

/**
 * A payment that never became a plan: its space could not take it, or it was already refunded.
 * `reconcile`: Stripe may still renew it. `refund_due`: Stripe stopped it, and a person still has
 * to send the money back.
 */
const heldOrder = (status: string) => status === "reconcile" || status === "refund_due"

/**
 * Applies one checkout notification exactly once. Subscription events reconcile against
 * the service's current subscription state, so order of arrival doesn't matter.
 */
export const applyNotification = async (config: CheckoutConfig, event: CheckoutNotification): Promise<NotificationOutcome> => {
  if (event.appId !== config.appId || event.livemode !== config.live) return "ignored"

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await applyCurrentNotification(config, event)
    } catch (error) {
      if (!(error instanceof StaleSubscriptionRead)) throw error
    }
  }
  // Ask the sender to retry instead of acknowledging a stale state.
  throw new StaleSubscriptionRead()
}

class StaleSubscriptionRead extends Error {}

async function applyCurrentNotification(config: CheckoutConfig, event: CheckoutNotification): Promise<NotificationOutcome> {
  const [before] = await db.select({
    revision: billingOrders.revision, stripeId: billingOrders.stripeSubscriptionId, receipt: billingEvents.id,
  }).from(billingOrders).leftJoin(billingEvents, eq(billingEvents.id, event.id))
    .where(eq(billingOrders.id, event.orderId))
  if (!before) return "ignored"
  // Fast path for retries after a callback timeout. The transactional insert still handles races.
  if (before.receipt) return "duplicate"
  const subscriptionId = event.subscriptionId ?? (event.type === "charge.refunded" && (event.invoice || event.paymentIntentId) ? before.stripeId : null)
  // Never hold database locks while reading the provider. A changed revision rolls back
  // the event receipt and retries the entire read, including across different API workers.
  const remote = subscriptionId ? await checkoutService.getSubscription(config, subscriptionId) : null
  const pushes: ProPush[] = []
  const outcome = await db.transaction(async (tx) => {
    if (event.type !== RECONCILE) {
      const inserted = await tx.insert(billingEvents)
        .values({ id: event.id, orderId: event.orderId, type: event.type })
        .onConflictDoNothing()
        .returning({ id: billingEvents.id })
      if (inserted.length === 0) return "duplicate" as const
    }

    const [order] = await tx.select().from(billingOrders).where(eq(billingOrders.id, event.orderId)).for("update")
    if (order && order.revision !== before.revision) throw new StaleSubscriptionRead()
    const plan = findPlan(event.plan)
    if (!order || !plan || order.planCode !== event.plan || order.livemode !== config.live
      || (event.checkoutSessionId && order.checkoutSessionId && event.checkoutSessionId !== order.checkoutSessionId)
      || (remote && (plan.mode !== "subscription" || remote.id !== subscriptionId
        || remote.orderId !== order.id || remote.plan !== order.planCode
        || (order.stripeSubscriptionId && remote.id !== order.stripeSubscriptionId)))) {
      log.warn("billing notification does not match order", { event: event.id, type: event.type })
      return "ignored" as const
    }
    await tx.update(billingOrders).set({ revision: order.revision + 1 }).where(eq(billingOrders.id, order.id))
    const subject = subjectOf(order)
    const now = new Date()
    const isFullRefund = event.type === "charge.refunded" && event.fullyRefunded !== false
    if (event.invoice) {
      if (!remote || (event.type.startsWith("invoice.") && event.objectId !== event.invoice.id)
        || (isFullRefund && (!event.paymentIntentId || event.paymentIntentId !== event.invoice.paymentIntentId))) {
        throw new Error("Unmatched invoice notification")
      }
      await recordInvoice(tx, order.id, event.invoice, isFullRefund ? now : undefined)
    }
    if (remote?.latestInvoice?.status === "paid") await recordInvoice(tx, order.id, remote.latestInvoice)

    // Stripe can mark a subscription active while the first payment is processing.
    // Keep the order pending until either the session or its first invoice confirms payment.
    const paid = (event.type === "invoice.paid" && !!remote && (!event.invoice
      ? plan.code !== "team-yearly" || !reviewsEnabled(config) || (!remote.latestInvoice && order.status === "pending")
      : event.invoice.status === "paid" && !!event.invoice.paidAt
        && baseReasons.has(event.invoice.reason)))
      || (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)
        && paidStatuses.has(event.paymentStatus ?? "") && (plan.mode === "payment" || !!remote))
      // Every payment message was lost, but Stripe's own invoice shows the money arrived.
      || (event.type === RECONCILE && remote?.latestInvoice?.status === "paid" && !!remote.latestInvoice.paidAt
        && baseReasons.has(remote.latestInvoice.reason))
    if (order.status === "refunded" && (plan.mode === "payment" || order.subscriptionId === null)) {
      if (!paid || !await hasUnrefundedPayment(tx, order.id)) return "ignored" as const
      // Collected just before the stop. There is no plan, so a person sends this one back too.
      await tx.update(billingOrders).set({ status: "refund_due", updatedAt: now }).where(eq(billingOrders.id, order.id))
      log.error("billing payment arrived for a stopped plan and needs a refund", { order: order.id })
      return "applied" as const
    }
    // A previously issued Checkout URL can settle after a visibility change or a
    // negotiated plan grant. Preserve the payment for manual review, never grant
    // or overwrite a plan, even if a later webhook arrives after the space reopens.
    if (heldOrder(order.status)) {
      if (!isFullRefund) return "ignored" as const
      // `reconcile` stays until the sweep has also stopped it at Stripe.
      if (!event.invoice && event.paymentIntentId) await refundPayment(tx, order.id, event.paymentIntentId, now)
      if (order.status === "refund_due" && !await hasUnrefundedPayment(tx, order.id)) {
        await tx.update(billingOrders).set({ status: "refunded", updatedAt: now }).where(eq(billingOrders.id, order.id))
      }
      return "applied" as const
    }
    if (paid && order.spaceId !== null && order.subscriptionId === null && order.status !== "paid") {
      const current = await liveSubscription(tx, subject, true)
      if (protectedSpacePlan(current) || !await privateBillingSpace(tx, order.spaceId)) {
        await tx.update(billingOrders).set({
          status: "reconcile", checkoutUrl: null, updatedAt: now,
          checkoutSessionId: event.checkoutSessionId ?? order.checkoutSessionId,
          stripeSubscriptionId: subscriptionId ?? order.stripeSubscriptionId,
          paymentIntentId: order.paymentIntentId ?? event.paymentIntentId,
        }).where(eq(billingOrders.id, order.id))
        log.error("billing payment held: its space could not take the plan", { order: order.id })
        return "applied" as const
      }
    }
    switch (event.type) {
      case RECONCILE:
      case "invoice.paid":
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (!paid) {
          // A completed checkout whose payment is still processing can't be reopened, so it's no
          // longer offered again; an open one (an abandoned 3-D Secure step) still is.
          if (event.type === "checkout.session.completed" && order.status === "pending" && order.checkoutUrl) {
            await tx.update(billingOrders).set({ checkoutUrl: null, updatedAt: now }).where(eq(billingOrders.id, order.id))
          }
          break
        }
        await tx.update(billingOrders).set({
          status: "paid", checkoutUrl: null,
          checkoutSessionId: event.checkoutSessionId ?? order.checkoutSessionId,
          stripeSubscriptionId: subscriptionId ?? order.stripeSubscriptionId,
          paymentIntentId: order.paymentIntentId ?? event.paymentIntentId,
          updatedAt: now,
        }).where(eq(billingOrders.id, order.id))
        if (plan.mode === "payment" && order.status !== "paid") await grantPrepaid(tx, order, plan, now)
        break
      }
      case "checkout.session.async_payment_failed":
      case "checkout.session.expired":
        await tx.update(billingOrders).set({
          status: event.type === "checkout.session.expired" ? "expired" : "failed", checkoutUrl: null, updatedAt: now,
        }).where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, "pending")))
        break
      case "charge.refunded":
        // A partial refund (a prorated credit, a goodwill amount) keeps the plan.
        if (event.fullyRefunded === false) break
        if (plan.mode === "subscription") {
          // Rich notifications are applied from the paid invoice ledger below. Never
          // revoke the base plan from an ambiguous annual adjustment or older period.
          if (event.invoice) break
          const payment = event.paymentIntentId ? await refundPayment(tx, order.id, event.paymentIntentId, now) : null
          if (payment?.reason === "subscription_update" || (plan.code === "team-yearly" && !payment)) break
          if (payment) {
            const [sub] = await tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.id, order.subscriptionId ?? -1))
            if (sub?.paidThrough?.getTime() !== payment.periodEnd.getTime()) break
          }
          await revokeStripeSubscription(tx, order, subscriptionId, now)
          break
        }
        await tx.update(billingOrders).set({ status: "refunded", checkoutUrl: null, updatedAt: now }).where(eq(billingOrders.id, order.id))
        await revokePrepaid(tx, order, now)
        break
    }

    if (remote) {
      if (paid || order.status === "paid") {
        const initialOrLegacyPayment = paid && ((!event.invoice && event.type === "invoice.paid")
          || (event.type.startsWith("checkout.") && order.status !== "paid"))
        await reconcileStripeSubscription(tx, order, plan, remote, now, initialOrLegacyPayment, reviewsEnabled(config))
      } else if (order.status === "pending") {
        // A submitted checkout can settle after the browser closes or the session URL expires.
        await tx.update(billingOrders).set({
          stripeSubscriptionId: remote.id,
          ...(endedStripeStatuses.has(remote.status) ? { status: "failed", checkoutUrl: null } : {}),
          updatedAt: now,
        }).where(eq(billingOrders.id, order.id))
      }
    }
    const push = await refreshProFlag(tx, subject)
    if (push) pushes.push(push)
    return "applied" as const
  })

  await runProPushes(pushes)
  return outcome
}

const grantPrepaid = async (tx: Transaction, order: DbBillingOrder, plan: CatalogPlan, now: Date) => {
  const subject = subjectOf(order)
  const live = await liveSubscription(tx, subject, true)
  if (live) {
    // Extends whatever is live from its current end; an open-ended comp stays open-ended.
    if (live.paidThrough) {
      const from = new Date(Math.max(live.paidThrough.getTime(), now.getTime()))
      await tx.update(billingSubscriptions)
        .set({ paidThrough: prepaidEnd(plan, from), ...(live.funding === "prepaid" ? { plan: plan.plan } : {}), updatedAt: now })
        .where(eq(billingSubscriptions.id, live.id))
    }
    await tx.update(billingOrders).set({ subscriptionId: live.id }).where(eq(billingOrders.id, order.id))
    return
  }
  const [created] = await tx.insert(billingSubscriptions).values({
    userId: order.userId,
    spaceId: order.spaceId,
    plan: plan.plan,
    interval: plan.interval,
    funding: "prepaid",
    status: "active",
    seats: order.quantity,
    paidThrough: prepaidEnd(plan, now),
    payerUserId: order.buyerUserId,
    livemode: order.livemode,
    note: `order ${order.id}`,
  }).returning({ id: billingSubscriptions.id })
  await tx.update(billingOrders).set({ subscriptionId: created!.id }).where(eq(billingOrders.id, order.id))
}

const revokePrepaid = async (tx: Transaction, order: DbBillingOrder, now: Date) => {
  if (!order.subscriptionId) return
  await tx.update(billingSubscriptions).set({ endedAt: now, status: "refunded", updatedAt: now })
    .where(and(
      eq(billingSubscriptions.id, order.subscriptionId),
      eq(billingSubscriptions.funding, "prepaid"),
      isNull(billingSubscriptions.endedAt),
    ))
}

const revokeStripeSubscription = async (tx: Transaction, order: DbBillingOrder, subscriptionId: string | null, now: Date) => {
  const stripeId = subscriptionId ?? order.stripeSubscriptionId
  const match = order.subscriptionId
    ? eq(billingSubscriptions.id, order.subscriptionId)
    : stripeId ? eq(billingSubscriptions.stripeSubscriptionId, stripeId) : null
  if (!match) return
  await tx.update(billingSubscriptions).set({ endedAt: now, status: "refunded", updatedAt: now })
    .where(and(match, eq(billingSubscriptions.funding, "stripe")))
}

const reconcileStripeSubscription = async (
  tx: Transaction,
  order: DbBillingOrder,
  plan: CatalogPlan,
  remote: CheckoutSubscriptionInfo,
  now: Date,
  initialOrLegacyPayment: boolean,
  allowReviews: boolean,
) => {
  const subject = subjectOf(order)
  const [existing] = await tx.select().from(billingSubscriptions)
    .where(eq(billingSubscriptions.stripeSubscriptionId, remote.id)).for("update")
  const capacity = await paidCapacity(tx, order, existing, remote, initialOrLegacyPayment)
  if (!capacity.paidThrough) return
  const ended = endedStripeStatuses.has(remote.status) || capacity.refunded
  const values = {
    status: capacity.refunded ? "refunded" : remote.status,
    seats: capacity.seats,
    paidThrough: capacity.paidThrough,
    cancelAtPeriodEnd: remote.cancelAtPeriodEnd,
    updatedAt: now,
  }

  if (existing) {
    // A slow earlier fetch must never revive a canceled or replaced subscription.
    if (existing.status === "replaced" || existing.status === "canceled" || existing.status === "incomplete_expired") {
      if (existing.paidThrough && capacity.paidThrough > existing.paidThrough && !capacity.refunded) {
        log.error("billing payment arrived for a stopped plan and needs a refund", { order: order.id })
      }
      return
    }
    // A refunded period stays refunded; only a newly paid period past it restores the plan.
    if (existing.status === "refunded"
      && (!values.paidThrough || !existing.paidThrough || values.paidThrough <= existing.paidThrough)) {
      await linkOrder(tx, order, existing.id, remote.id)
      return
    }
    const revive = !ended && existing.endedAt !== null
      && grantsAccess({ ...existing, ...values, endedAt: null })
    if (revive) {
      const other = await liveSubscription(tx, subject, true)
      if (other && other.id !== existing.id
        && (protectedSpacePlan(other) || (other.funding === "stripe" && other.status !== "incomplete"))) {
        // The newer plan stays, bought or paid from credit. The sweep stops this one at Stripe, and its payment is refunded by a person.
        await tx.update(billingSubscriptions).set({ status: "replaced", updatedAt: now }).where(eq(billingSubscriptions.id, existing.id))
        await linkOrder(tx, order, existing.id, remote.id)
        log.error("billing payment arrived for an ended plan beside a newer one and needs a refund", { order: order.id })
        return
      }
      await endOtherLive(tx, subject, existing.id, now)
    }
    const [updated] = await tx.update(billingSubscriptions).set({
      ...values,
      // Still ended here, so the sweep must keep finding it until Stripe has ended it too.
      ...(existing.endedAt && !revive && !ended && stoppableStatuses.includes(existing.status) ? { status: existing.status } : {}),
      endedAt: ended ? (existing.endedAt ?? now) : revive ? null : existing.endedAt,
    }).where(eq(billingSubscriptions.id, existing.id)).returning()
    if (allowReviews && updated && isAnnualTeam(updated)) {
      await refreshTeamSeats(tx, updated, now, remote, updated.seats > existing.seats,
        capacity.refundedIncrease === true && (updated.seats < existing.seats || remote.quantity !== updated.seats),
        capacity.awaitingQuantity)
    }
    await linkOrder(tx, order, existing.id, remote.id)
    return
  }

  if (ended) {
    // Refunded before it ever became a plan. Unless Stripe has ended it too, it would renew next
    // month, so it waits like a held payment until the sweep has stopped it.
    if (capacity.refunded) {
      await tx.update(billingOrders).set({
        status: endedStripeStatuses.has(remote.status) ? "refunded" : "reconcile", stripeSubscriptionId: remote.id, checkoutUrl: null, updatedAt: now,
      }).where(eq(billingOrders.id, order.id))
    }
    return
  }
  // Until Stripe reports a paid subscription (for example still incomplete during 3D Secure),
  // keep any live comp or prepaid plan and park this row as ended; it revives once paid.
  const access = grantsAccess({ funding: "stripe", ...values, endedAt: null })
  const otherLive = await liveSubscription(tx, subject, true)
  if (access) await endOtherLive(tx, subject, null, now)
  const [created] = await tx.insert(billingSubscriptions).values({
    userId: order.userId,
    spaceId: order.spaceId,
    plan: plan.plan,
    interval: plan.interval,
    funding: "stripe",
    payerUserId: order.buyerUserId,
    stripeSubscriptionId: remote.id,
    livemode: order.livemode,
    ...values,
    endedAt: !access && otherLive ? now : null,
  }).returning()
  await linkOrder(tx, order, created!.id, remote.id)
  if (allowReviews && created && isAnnualTeam(created)) {
    await refreshTeamSeats(tx, created, now, remote, false, false, capacity.awaitingQuantity)
  }
}

/** A paid Stripe plan replaces a comp or prepaid period. A replaced Stripe plan is cancelled by the sweep and logged for a refund. */
const endOtherLive = async (tx: Transaction, subject: Subject, keepId: number | null, now: Date) => {
  const live = await liveSubscription(tx, subject, true)
  if (!live || live.id === keepId) return
  if (live.funding === "stripe") log.error("billing duplicate stripe subscription", { subject: subjectKey(subject), kept: keepId, replaced: live.id })
  await tx.update(billingSubscriptions).set({ endedAt: now, status: "replaced", updatedAt: now })
    .where(eq(billingSubscriptions.id, live.id))
}

const linkOrder = (tx: Transaction, order: DbBillingOrder, subscriptionId: number, stripeSubscriptionId: string) =>
  tx.update(billingOrders).set({ subscriptionId, stripeSubscriptionId })
    .where(eq(billingOrders.id, order.id))

// MARK: - Checkout

export const isSpaceAdmin = (userId: number, spaceId: number) => hasSpaceAuthority(db, userId, spaceId)

const liveOffers = new Set(["pro-monthly", "pro-yearly", "team-monthly", "team-yearly"])

export const availablePlans = (config: CheckoutConfig | null = checkoutConfig()) =>
  config ? config.plans.map(findPlan).filter((plan): plan is CatalogPlan =>
    !!plan && (!config.live || (liveOffers.has(plan.code) && (plan.code !== "team-yearly" || reviewsEnabled(config))))) : []

const protectedSpacePlan = (live: DbBillingSubscription | null) =>
  !!live && (live.plan === "business" || live.plan === "enterprise" || live.funding === "wallet")

const newOrderId = () => `ord_${randomBytes(12).toString("base64url")}`
const reusableOrderMs = 20 * 60 * 60 * 1000
/** Stripe Checkout sessions stay open for 24 hours. */
const openSessionMs = 24 * 60 * 60 * 1000

export const createCheckout = async (input: { userId: number; planCode: string; spaceId?: number }) => {
  const config = checkoutConfig()
  if (!config || !(await billingOpenFor(input.userId))) throw new BillingError("billing_unavailable")
  const plan = availablePlans(config).find((candidate) => candidate.code === input.planCode)
  if (!plan) throw new BillingError("unknown_plan")
  if ((plan.subject === "space") !== (input.spaceId !== undefined)) throw new BillingError("unknown_plan")
  if (input.spaceId !== undefined && !(await isSpaceAdmin(input.userId, input.spaceId))) throw new BillingError("not_space_admin")

  const subject: Subject = input.spaceId !== undefined ? { spaceId: input.spaceId } : { userId: input.userId }
  // A paused plan blocks a new purchase, so ask Stripe whether it is really still there.
  const paused = await liveSubscription(db, subject)
  if (paused && billedByStripe(paused, config.live) && !grantsAccess(paused)) {
    await reconcileWithStripe(config, paused).catch(() => {})
  }
  const [buyer] = await db.select({ email: users.email }).from(users).where(eq(users.id, input.userId)).limit(1)

  // Serialize the decision across API processes, including when no order exists yet.
  // Close a previous session outside the lock, then recheck payment and ownership.
  const reserve = () => db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('billing_orders'), hashtext(${subjectKey(subject)}))`)
    if (input.spaceId !== undefined && !await hasSpaceAuthority(tx, input.userId, input.spaceId)) throw new BillingError("not_space_admin")
    if (input.spaceId !== undefined && !await privateBillingSpace(tx, input.spaceId)) throw new BillingError("billing_unavailable")
    const quantity = plan.perSeat && input.spaceId !== undefined ? await countSeats(input.spaceId, tx) : 1
    if (!quantity) throw new BillingError("no_billable_members")
    const pending = await tx.select().from(billingOrders).where(and(
      or(eq(billingOrders.status, "pending"), eq(billingOrders.status, "reconcile")),
      eq(billingOrders.livemode, config.live),
      input.spaceId !== undefined ? eq(billingOrders.spaceId, input.spaceId) : eq(billingOrders.userId, input.userId),
      or(eq(billingOrders.status, "reconcile"), gt(billingOrders.createdAt, new Date(Date.now() - openSessionMs)), isNotNull(billingOrders.stripeSubscriptionId)),
    )).orderBy(desc(billingOrders.createdAt)).for("update")
    const live = await liveSubscription(tx, subject)
    // Until the sweep stops the held payment's subscription, a new one could renew beside it.
    if (pending.some((order) => order.status === "reconcile")) throw new BillingError("checkout_in_progress")
    if (subject.spaceId !== undefined && protectedSpacePlan(live)) throw new BillingError("already_subscribed")
    const firstPaymentUnderway = live?.funding === "stripe" && live.status === "incomplete"
    if (live?.funding === "stripe" && !firstPaymentUnderway && (grantsAccess(live) || billedByStripe(live, config.live))) {
      throw new BillingError("already_subscribed")
    }

    let reusable: DbBillingOrder | undefined
    for (const order of pending) {
      const identical = order.planCode === plan.code && order.quantity === quantity
      if (order.stripeSubscriptionId) {
        // The first payment is underway: an abandoned 3-D Secure step or a declined card. The same
        // buyer finishes it in the same checkout, which stays open; anything else waits for it to end
        // so a second subscription can't start beside one that may still be paid.
        if (!reusable && identical && order.buyerUserId === input.userId && order.checkoutUrl
          && order.createdAt.getTime() > Date.now() - reusableOrderMs) {
          reusable = order
          continue
        }
        throw new BillingError("checkout_in_progress")
      }
      if (!order.checkoutSessionId) {
        // A worker may have died between reservation and getting a URL. A new attempt
        // can take over after the provider timeout; the stale worker cannot return a URL.
        if (order.updatedAt.getTime() > Date.now() - 30_000) throw new BillingError("checkout_in_progress")
        await tx.update(billingOrders).set({ status: "failed", updatedAt: new Date() }).where(eq(billingOrders.id, order.id))
      } else if (order.buyerUserId !== input.userId) {
        throw new BillingError("checkout_in_progress")
      } else if (identical && !reusable && order.checkoutUrl && order.createdAt.getTime() > Date.now() - reusableOrderMs) {
        reusable = order
      } else {
        return { kind: "close", id: order.id, sessionId: order.checkoutSessionId } as const
      }
    }
    if (reusable?.checkoutUrl) return { kind: "reuse", id: reusable.id, url: reusable.checkoutUrl } as const
    if (firstPaymentUnderway) throw new BillingError("checkout_in_progress")

    const id = newOrderId()
    await tx.insert(billingOrders).values({
      id, buyerUserId: input.userId, userId: subject.userId, spaceId: subject.spaceId,
      planCode: plan.code, quantity, status: "pending", livemode: config.live,
    })
    return { kind: "create", id, quantity } as const
  })

  let attempt = await reserve()
  if (attempt.kind === "close") {
    const closed = await checkoutService.expireSession(config, attempt.sessionId).catch(() => null)
    if (closed?.status !== "expired" || closed.id !== attempt.sessionId) throw new BillingError("checkout_in_progress")
    await db.update(billingOrders).set({ status: "expired", checkoutUrl: null, updatedAt: new Date() })
      .where(and(eq(billingOrders.id, attempt.id), eq(billingOrders.status, "pending")))
    attempt = await reserve()
    if (attempt.kind === "close") throw new BillingError("checkout_in_progress")
  }
  const orderId = attempt.id
  if (attempt.kind === "reuse") return { url: attempt.url, orderId }

  try {
    const session = await checkoutService.createSession(config, {
      orderId,
      plan: plan.code,
      quantity: attempt.quantity,
      ...(buyer?.email ? { customerEmail: buyer.email } : {}),
    })
    if (!session.url || session.status !== "open" || session.orderId !== orderId || session.plan !== plan.code) {
      throw new CheckoutServiceError(502, "invalid_session")
    }
    const [saved] = await db.update(billingOrders).set({ checkoutSessionId: session.id, checkoutUrl: session.url, updatedAt: new Date() })
      .where(and(eq(billingOrders.id, orderId), eq(billingOrders.status, "pending")))
      .returning({ id: billingOrders.id })
    if (!saved) throw new BillingError("checkout_in_progress")
    if (input.spaceId !== undefined) {
      const [space] = await db.select({ isPublic: spaces.isPublic }).from(spaces)
        .where(and(eq(spaces.id, input.spaceId), isNull(spaces.deleted)))
      if (!space || space.isPublic || !await isSpaceAdmin(input.userId, input.spaceId)
        || protectedSpacePlan(await liveSubscription(db, subject))) {
        const closed = await checkoutService.expireSession(config, session.id).catch(() => null)
        await db.update(billingOrders).set({
          checkoutUrl: null, updatedAt: new Date(),
          ...(closed?.id === session.id && closed.status === "expired" ? { status: "expired" } : {}),
        }).where(and(eq(billingOrders.id, orderId), eq(billingOrders.status, "pending")))
        throw new BillingError("billing_unavailable")
      }
    }
    return { url: session.url, orderId }
  } catch (cause) {
    if (cause instanceof BillingError) throw cause
    // The buyer never received a payment URL. Don't lock them out after a failed request.
    await db.update(billingOrders).set({ status: "failed", updatedAt: new Date() }).where(and(
      eq(billingOrders.id, orderId), eq(billingOrders.status, "pending"), isNull(billingOrders.checkoutSessionId),
    ))
    log.error("billing checkout failed", { order: orderId, code: cause instanceof CheckoutServiceError ? cause.code : "unknown" })
    throw new BillingError("checkout_failed")
  }
}

/** Keep existing payers' access to invoices and cancellation if new sales are paused. */
export const hasManagedSubscription = async (userId: number) => {
  const config = checkoutConfig()
  if (!config) return false
  const [row] = await db.select({ id: billingSubscriptions.id }).from(billingSubscriptions).where(and(
    eq(billingSubscriptions.payerUserId, userId),
    eq(billingSubscriptions.funding, "stripe"),
    eq(billingSubscriptions.livemode, config.live),
    isNotNull(billingSubscriptions.stripeSubscriptionId),
    isNull(billingSubscriptions.endedAt),
  )).limit(1)
  return !!row
}

/** A plan paid from credit, prepaid or provided stays visible to the people it covers while sales are closed. */
export const hasLivePlan = async (userId: number) => {
  const administered = db.select({ id: spaces.id }).from(spaces).innerJoin(members, eq(members.spaceId, spaces.id))
    .where(and(eq(members.userId, userId), inArray(members.role, ["owner", "admin"]), eq(spaces.isPublic, false), isNull(spaces.deleted)))
  const [row] = await db.select({ id: billingSubscriptions.id }).from(billingSubscriptions).where(and(
    isNull(billingSubscriptions.endedAt),
    or(eq(billingSubscriptions.userId, userId), inArray(billingSubscriptions.spaceId, administered)),
  )).limit(1)
  return !!row
}

export const createPortal = async (input: { userId: number; spaceId?: number }) => {
  const config = checkoutConfig()
  if (!config || (!(await billingOpenFor(input.userId)) && !(await hasManagedSubscription(input.userId)))) {
    throw new BillingError("billing_unavailable")
  }
  const subject: Subject = input.spaceId !== undefined ? { spaceId: input.spaceId } : { userId: input.userId }
  const live = await liveSubscription(db, subject)
  if (!live?.stripeSubscriptionId || live.funding !== "stripe" || live.livemode !== config.live) throw new BillingError("no_subscription")
  if (live.payerUserId !== input.userId) throw new BillingError("not_payer")
  const portal = await checkoutService.createPortal(config, live.stripeSubscriptionId)
  return { url: portal.url }
}

/** Claim a single hosted confirmation. Never accept a quantity or invoice chosen by the client. */
export async function reviewTeamSeats(userId: number, spaceId: number, reviewKey: string) {
  const config = checkoutConfig()
  if (!config || !reviewsEnabled(config) || !await billingOpenFor(userId)) throw new BillingError("billing_unavailable")
  const attempt = await db.transaction(async (tx) => {
    const sub = await liveSubscription(tx, { spaceId }, true)
    if (!sub || !isAnnualTeam(sub) || sub.livemode !== config.live) throw new BillingError("no_subscription")
    if (sub.payerUserId !== userId) throw new BillingError("not_payer")
    if (!await hasSpaceAuthority(tx, userId, spaceId)) throw new BillingError("not_space_admin")
    if (!await privateBillingSpace(tx, spaceId)) throw new BillingError("billing_unavailable")
    const now = new Date()
    const seats = await refreshTeamSeats(tx, sub, now)
    const quote = seatReviewFor(sub, seats, userId, now)
    const { state } = seats
    if (!reviewKey || quote?.reviewKey !== reviewKey) throw new BillingError("seat_review_changed")
    const [order] = await tx.select({ id: billingOrders.id, plan: billingOrders.planCode }).from(billingOrders)
      .where(and(eq(billingOrders.subscriptionId, sub.id), eq(billingOrders.status, "paid"),
        eq(billingOrders.stripeSubscriptionId, sub.stripeSubscriptionId!), eq(billingOrders.livemode, config.live),
        eq(billingOrders.spaceId, spaceId), eq(billingOrders.planCode, "team-yearly"))).limit(1)
    if (!order) throw new BillingError("no_subscription")
    if (state.openedAt && state.status === "review" && now.getTime() - state.openedAt.getTime() >= unusedPortalLifetime) {
      return { kind: "expired", order, stripeId: sub.stripeSubscriptionId! } as const
    }
    if (!state.openedAt || state.status === "pending") {
      await tx.update(billingTeamSeats).set({ status: "review", openedAt: now, checkedAt: null })
        .where(eq(billingTeamSeats.subscriptionId, sub.id))
    }
    return {
      kind: "open", order, stripeId: sub.stripeSubscriptionId!, id: sub.id,
      input: {
        orderId: order.id, plan: order.plan, reviewKey, paid: sub.seats, target: quote.targetSeats,
        periodEnd: Math.floor(sub.paidThrough!.getTime() / 1000),
        ...(state.invoiceId ? { invoiceId: state.invoiceId } : {}),
      },
    } as const
  })
  if (attempt.kind === "expired") {
    await rereadSubscription(config, attempt.order, attempt.stripeId)
    throw new BillingError("seat_review_changed")
  }
  try {
    const { orderId, plan, periodEnd, paid, invoiceId } = attempt.input
    if (!invoiceId && periodEnd * 1000 - Date.now() <= RENEWAL_SEATS_MS) {
      // The renewal may already be set to fewer seats. An increase is priced from the paid ones.
      await checkoutService.setRenewalSeats(config, attempt.stripeId, { orderId, plan, periodEnd, paid, target: paid })
    }
    const result = await checkoutService.seatReview(config, attempt.stripeId, attempt.input)
    if (!result.url || result.target !== attempt.input.target || result.invoiceId !== attempt.input.invoiceId) {
      throw new BillingError("seat_review_changed")
    }
    // Authority, term or payment can change during the network request.
    return await db.transaction(async (tx) => {
      const current = await liveSubscription(tx, { spaceId }, true)
      if (!current || current.id !== attempt.id || current.payerUserId !== userId
        || !await hasSpaceAuthority(tx, userId, spaceId) || !await privateBillingSpace(tx, spaceId)) throw new BillingError("seat_review_changed")
      const now = new Date()
      const seats = await refreshTeamSeats(tx, current, now)
      if (seatReviewFor(current, seats, userId, now)?.reviewKey !== reviewKey
        || (seats.state.invoiceId ?? undefined) !== result.invoiceId) throw new BillingError("seat_review_changed")
      return { url: result.url }
    })
  } catch (error) {
    if (error instanceof BillingError) throw error
    if (error instanceof CheckoutServiceError && error.status === 422 && error.code === "seat_quote_mismatch") {
      // No portal was issued. Keep the payer out of a loop until this term is reconciled.
      await db.update(billingTeamSeats).set({ status: "reconcile", openedAt: null })
        .where(and(eq(billingTeamSeats.subscriptionId, attempt.id), eq(billingTeamSeats.reviewKey, reviewKey),
          eq(billingTeamSeats.status, "review"), isNull(billingTeamSeats.invoiceId)))
      throw new BillingError("seat_review_changed")
    }
    if (error instanceof CheckoutServiceError && error.status === 409) {
      await rereadSubscription(config, attempt.order, attempt.stripeId)
      throw new BillingError("seat_review_changed")
    }
    // A provider timeout may have created the session. Reuse its idempotency key.
    throw new BillingError("checkout_failed")
  }
}

/** The paid order behind a Stripe plan. Every call to the checkout service must name it. */
export const paidOrderFor = async (config: CheckoutConfig, sub: DbBillingSubscription) => {
  if (!sub.stripeSubscriptionId) return null
  const [order] = await db.select().from(billingOrders).where(and(eq(billingOrders.subscriptionId, sub.id),
    eq(billingOrders.stripeSubscriptionId, sub.stripeSubscriptionId), eq(billingOrders.livemode, config.live),
    eq(billingOrders.status, "paid"))).limit(1)
  return order ?? null
}

/** Re-reads this plan from Stripe and applies what it says, as a webhook would. */
export async function reconcileWithStripe(config: CheckoutConfig, sub: DbBillingSubscription) {
  const order = await paidOrderFor(config, sub)
  if (order) await rereadSubscription(config, { id: order.id, plan: order.planCode }, sub.stripeSubscriptionId!)
}

export async function rereadSubscription(config: CheckoutConfig, order: { id: string; plan: string }, stripeId: string) {
  await applyNotification(config, {
    id: `reconcile:${order.id}:${randomBytes(12).toString("hex")}`, type: RECONCILE,
    created: Math.floor(Date.now() / 1000), livemode: config.live, appId: config.appId, orderId: order.id,
    plan: order.plan, objectId: stripeId, subscriptionId: stripeId,
  })
}

/** Recount locally on the regular sweep. Poll only opened reviews whose webhook may be missing. */
export async function sweepTeamSeats(now = new Date()) {
  const config = checkoutConfig()
  if (!config || !reviewsEnabled(config)) return
  const rows = await db.select({ id: billingSubscriptions.id, spaceId: billingSubscriptions.spaceId })
    .from(billingSubscriptions).where(and(eq(billingSubscriptions.livemode, config.live),
      eq(billingSubscriptions.plan, "team"), eq(billingSubscriptions.interval, "year"),
      eq(billingSubscriptions.funding, "stripe"), isNull(billingSubscriptions.endedAt)))
  for (const row of rows) {
    if (!row.spaceId) continue
    try {
      const pending = await db.transaction(async (tx) => {
        const [sub] = await tx.select().from(billingSubscriptions)
          .where(eq(billingSubscriptions.id, row.id)).for("update", { skipLocked: true })
        if (!sub || !isAnnualTeam(sub)) return
        const { state, count } = await refreshTeamSeats(tx, sub, now)
        if (!count && !state.openedAt) return { empty: sub }
        if (!state.openedAt || state.status === "reconcile"
          || now.getTime() - (state.checkedAt ?? state.openedAt).getTime() < unusedPortalLifetime) return
        await tx.update(billingTeamSeats).set({ checkedAt: now }).where(eq(billingTeamSeats.subscriptionId, sub.id))
        const [order] = await tx.select({ id: billingOrders.id, plan: billingOrders.planCode }).from(billingOrders)
          .where(and(eq(billingOrders.subscriptionId, sub.id), eq(billingOrders.stripeSubscriptionId, sub.stripeSubscriptionId!))).limit(1)
        if (order) return { order, stripeId: sub.stripeSubscriptionId! }
      })
      if (pending?.empty) await stopEmptyRenewal(config, pending.empty)
      else if (pending) await rereadSubscription(config, pending.order, pending.stripeId)
    } catch (error) {
      log.warn("billing seat reconciliation failed", { subscription: row.id, code: error instanceof CheckoutServiceError ? error.code : "unknown" })
    }
  }
}

export async function spaceSeatSummary(spaceId: number, userId: number, open: boolean) {
  const config = checkoutConfig()
  return db.transaction(async (tx) => {
    const sub = await liveSubscription(tx, { spaceId }, true)
    const admin = await hasSpaceAuthority(tx, userId, spaceId)
    const isPro = await liveGrantsAccess(tx, { spaceId }, sub)
    if (!admin || !await privateBillingSpace(tx, spaceId)) {
      if (!sub || sub.payerUserId !== userId || !sub.stripeSubscriptionId || sub.livemode !== config?.live) return null
      return { sub, admin: false, isPro }
    }
    if (!sub || !isAnnualTeam(sub) || sub.livemode !== config?.live || !reviewsEnabled(config)) {
      return { sub, admin, isPro, billableMembers: await countSeats(spaceId, tx) }
    }
    const now = new Date()
    const seats = await refreshTeamSeats(tx, sub, now)
    const review = seatReviewFor(sub, seats, userId, now)
    return { sub, admin, isPro, billableMembers: seats.count, seatReview: open || !review ? review : { ...review, reviewKey: undefined } }
  })
}

// MARK: - Status

export interface SubjectBilling {
  readonly subscription: DbBillingSubscription | null
  readonly isPro: boolean
  /** Balances in minor units; only currencies with entries appear. */
  readonly wallet: { readonly usd?: number; readonly btc?: number }
}

export const walletBalances = async (subject: Subject) => {
  const rows = await db.select({
    currency: billingWalletEntries.currency,
    balance: sql<string>`sum(${billingWalletEntries.amount})`,
  }).from(billingWalletEntries)
    .where(subject.userId !== undefined ? eq(billingWalletEntries.userId, subject.userId) : eq(billingWalletEntries.spaceId, subject.spaceId!))
    .groupBy(billingWalletEntries.currency)
  const wallet: { usd?: number; btc?: number } = {}
  for (const row of rows) {
    if (row.currency === "usd" || row.currency === "btc") wallet[row.currency] = Number(row.balance)
  }
  return wallet
}

export const subjectBilling = async (subject: Subject): Promise<SubjectBilling> => {
  const subscription = await liveSubscription(db, subject)
  return {
    subscription,
    isPro: await liveGrantsAccess(db, subject, subscription),
    wallet: await walletBalances(subject),
  }
}

/** Spaces where the user can buy or manage a plan. */
export const manageableSpaceIds = async (userId: number) => {
  const rows = await db.select({ spaceId: members.spaceId }).from(members)
    .innerJoin(spaces, eq(spaces.id, members.spaceId))
    .where(and(eq(spaces.isPublic, false), isNull(spaces.deleted), eq(members.userId, userId), or(eq(members.role, "owner"), eq(members.role, "admin"))))
  const config = checkoutConfig()
  if (!config) return rows.map((row) => row.spaceId)
  const paid = await db.select({ spaceId: billingSubscriptions.spaceId }).from(billingSubscriptions).where(and(
    eq(billingSubscriptions.payerUserId, userId), eq(billingSubscriptions.livemode, config.live),
    eq(billingSubscriptions.funding, "stripe"), isNotNull(billingSubscriptions.stripeSubscriptionId),
    isNotNull(billingSubscriptions.spaceId), isNull(billingSubscriptions.endedAt),
  ))
  return [...new Set([...rows.map((row) => row.spaceId), ...paid.map((row) => row.spaceId!)])]
}

// MARK: - Periodic work

/** Renews credit plans, ends lapsed periods and refreshes derived flags. Safe to run on any server. */
export const sweepBilling = async (now = new Date()) => {
  const pushes: ProPush[] = []
  // Credit plans renew first, so only plans whose credit ran out lapse below. A plan that still
  // has credit but couldn't renew (no BTC rate for the period, or an error) is kept for the next
  // sweep rather than ended, for up to `CREDIT_RENEWAL_GRACE_MS` past its current paid-through
  // date, the window in which a plan with credit keeps access. A plan without credit is never held.
  const held: number[] = []
  const renewed: Subject[] = []
  const holdable = (paidThrough: Date | null) =>
    paidThrough !== null && paidThrough.getTime() + CREDIT_RENEWAL_GRACE_MS > now.getTime()
  for (const id of await dueCreditPlanIds(now)) {
    let sub: DbBillingSubscription | undefined
    try {
      ;[sub] = await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.id, id))
      if (!sub) continue
      const rateFor = await prefetchRates(sub, now)
      const renewal = await db.transaction((tx) => renewCreditPlan(tx, id, now, rateFor))
      // A late charge after a long wait may have to restore the Pro flag.
      if (renewal.charged > 0) renewed.push(subjectOf(sub))
      if (renewal.waitingForRate && holdable(renewal.paidThrough)) {
        held.push(id)
        log.warn("billing credit renewal waiting for a btc rate", { subscription: id })
      }
    } catch (error) {
      log.error("billing credit renewal failed", { subscription: id, error })
      if (sub?.chargeCurrency && holdable(sub.paidThrough)) {
        const credit = await creditBalance(db, subjectOf(sub), sub.chargeCurrency).catch(() => 0)
        if (credit > 0) held.push(id)
      }
    }
  }
  await db.transaction(async (tx) => {
    for (const subject of [...await expireLapsedSubscriptions(tx, now, held, checkoutConfig()?.live), ...renewed]) {
      const push = await refreshProFlag(tx, subject, now.getTime())
      if (push) pushes.push(push)
    }
  })
  await runProPushes(pushes)
  return pushes.length
}

/** Preserve purchased time when the last customer leaves. Never submit quantity zero or
 * turn renewal back on automatically. The provider verifies the order, term and quantity. */
export async function stopEmptyRenewal(config: CheckoutConfig, sub: DbBillingSubscription) {
  if (!sub.stripeSubscriptionId || !sub.spaceId || !sub.paidThrough
    || sub.paidThrough <= new Date() || sub.plan !== "team" || sub.status !== "active" || sub.cancelAtPeriodEnd) return
  const order = await paidOrderFor(config, sub)
  if (!order || await countSeats(sub.spaceId) !== 0) return
  const remote = await checkoutService.stopEmptyRenewal(config, sub.stripeSubscriptionId, {
    orderId: order.id, plan: order.planCode, periodEnd: Math.floor(sub.paidThrough.getTime() / 1000), paid: sub.seats,
  })
  if (!remote.cancelAtPeriodEnd || remote.id !== sub.stripeSubscriptionId || order.id !== remote.orderId) return
  await db.transaction(async (tx) => {
    await tx.update(billingOrders).set({ revision: sql`${billingOrders.revision} + 1` }).where(eq(billingOrders.id, order.id))
    await tx.update(billingSubscriptions).set({ cancelAtPeriodEnd: true, updatedAt: new Date() }).where(and(
      eq(billingSubscriptions.id, sub.id), eq(billingSubscriptions.paidThrough, sub.paidThrough!), isNull(billingSubscriptions.endedAt)))
  })
}

/** Only monthly plans use automatic next-invoice prorations. Annual changes require approval. */
export const syncSeats = async () => {
  const config = checkoutConfig()
  if (!config) return 0
  const live = await db.select().from(billingSubscriptions).where(and(
    isNull(billingSubscriptions.endedAt),
    eq(billingSubscriptions.funding, "stripe"),
    eq(billingSubscriptions.livemode, config.live),
    sql`${billingSubscriptions.spaceId} is not null`,
    eq(billingSubscriptions.interval, "month"),
    sql`exists (select 1 from ${spaces} where ${spaces.id} = ${billingSubscriptions.spaceId}
      and ${spaces.isPublic} = false and ${spaces.deleted} is null)`,
    eq(billingSubscriptions.cancelAtPeriodEnd, false),
    eq(billingSubscriptions.status, "active"),
  ))
  let updated = 0
  for (const subscription of live) {
    const seats = await countSeats(subscription.spaceId!)
    if (seats === subscription.seats || !subscription.stripeSubscriptionId) continue
    try {
      if (!seats) {
        await stopEmptyRenewal(config, subscription)
        continue
      }
      const remote = await checkoutService.setSubscriptionQuantity(config, subscription.stripeSubscriptionId, seats)
      if (remote.id !== subscription.stripeSubscriptionId || remote.pendingUpdate || remote.quantity !== seats) continue
      await db.transaction(async (tx) => {
        await tx.update(billingOrders).set({ revision: sql`${billingOrders.revision} + 1` })
          .where(eq(billingOrders.stripeSubscriptionId, remote.id))
        const changed = await tx.update(billingSubscriptions).set({ seats, updatedAt: new Date() })
          .where(and(eq(billingSubscriptions.id, subscription.id), isNull(billingSubscriptions.endedAt),
            eq(billingSubscriptions.updatedAt, subscription.updatedAt))).returning({ id: billingSubscriptions.id })
        updated += changed.length
      })
    } catch (cause) {
      log.error("billing seat sync failed", { subscription: subscription.id, code: cause instanceof CheckoutServiceError ? cause.code : "unknown" })
    }
  }
  return updated
}
