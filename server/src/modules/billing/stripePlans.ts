import { db } from "@in/server/db"
import {
  billingInvoices, billingOrders, billingSubscriptions, billingTeamSeats, spaces,
  type DbBillingOrder, type DbBillingSubscription,
} from "@in/server/db/schema"
import { Log } from "@in/server/utils/log"
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm"
import { checkoutConfig, checkoutService, CheckoutServiceError, type CheckoutConfig } from "./checkoutClient"
import { stoppableStatuses, STRIPE_RENEWAL_GRACE_MS } from "./entitlements"
import { hasUnrefundedPayment } from "./invoices"
import { rereadSubscription, stopEmptyRenewal } from "./service"
import { countSeats, RENEWAL_SEATS_MS } from "./teamSeats"

// Stripe owns these plans. The sweep keeps Inline and Stripe agreeing when a message was lost:
// it re-reads every plan, and it stops at Stripe the ones that have already ended here.
const log = new Log("billing.stripe")

const minute = 60_000
const day = 24 * 60 * minute
/** Every plan is compared with Stripe once a day; one past its paid date, every hour. */
const RECHECK_MS = day
const LAPSED_RECHECK_MS = 60 * minute
const STOP_RETRY_MS = 20 * minute
/** A payment that never became a plan is worth re-reading this long. */
const UNLINKED_MS = 7 * day
/** After this, `recoverPendingCheckouts` no longer settles an order from its payment page. */
const PENDING_MS = 2 * day
const BATCH = 30

const errorCode = (error: unknown) => error instanceof CheckoutServiceError ? error.code : "unknown"

type Claimed = { readonly order: DbBillingOrder; readonly sub: DbBillingSubscription | null }

/** Takes the orders not visited lately, oldest first. `updated_at` is the cursor, so servers share the work. */
const claim = (config: CheckoutConfig, due: SQL | undefined, now: Date, limit = BATCH): Promise<Claimed[]> => db.transaction(async (tx) => {
  const rows = await tx.select({ order: billingOrders, sub: billingSubscriptions }).from(billingOrders)
    .leftJoin(billingSubscriptions, and(
      eq(billingSubscriptions.id, billingOrders.subscriptionId),
      eq(billingSubscriptions.stripeSubscriptionId, billingOrders.stripeSubscriptionId),
    ))
    .where(and(eq(billingOrders.livemode, config.live), due))
    .orderBy(asc(billingOrders.updatedAt)).limit(limit).for("update", { of: billingOrders, skipLocked: true })
  if (rows.length) {
    await tx.update(billingOrders).set({ updatedAt: now }).where(inArray(billingOrders.id, rows.map((row) => row.order.id)))
  }
  return rows
})

const before = (now: Date, ms: number) => new Date(now.getTime() - ms)

/** Asks Stripe about each live plan, so a lost renewal, cancellation or seat change heals on its own. */
export async function recheckStripePlans(now = new Date()) {
  const config = checkoutConfig()
  if (!config) return
  const claimed = await claim(config, and(
    isNotNull(billingOrders.stripeSubscriptionId),
    or(
      // A first payment whose messages were all lost. Left pending, it would block every new purchase.
      and(eq(billingOrders.status, "pending"), lt(billingOrders.createdAt, before(now, PENDING_MS))),
      and(eq(billingOrders.status, "paid"), or(
        and(isNull(billingOrders.subscriptionId), gt(billingOrders.createdAt, before(now, UNLINKED_MS))),
        and(isNotNull(billingSubscriptions.id), isNull(billingSubscriptions.endedAt)),
      )),
    ),
    or(
      lt(billingOrders.updatedAt, before(now, RECHECK_MS)),
      and(
        lt(billingOrders.updatedAt, before(now, LAPSED_RECHECK_MS)),
        // Past its paid date, about to renew yearly seats, or never linked to a plan.
        or(isNull(billingSubscriptions.id), lt(billingSubscriptions.paidThrough, now), and(
          eq(billingSubscriptions.interval, "year"), lt(billingSubscriptions.paidThrough, new Date(now.getTime() + RENEWAL_SEATS_MS)),
        )),
      ),
    ),
  ), now)
  for (const { order } of claimed) {
    try {
      await rereadSubscription(config, { id: order.id, plan: order.planCode }, order.stripeSubscriptionId!)
      const sub = await planOf(order)
      if (!sub) {
        if (await orderStatus(order) === "paid") log.error("billing payment has no plan", { order: order.id })
      } else if (!sub.endedAt) {
        if (sub.status === "active" && sub.paidThrough && sub.paidThrough < before(now, STRIPE_RENEWAL_GRACE_MS)) {
          log.error("billing plan is active at stripe without a paid invoice", { order: order.id })
        }
        await matchRenewalSeats(config, sub, order, now)
      }
    } catch (error) {
      // Even "not found" changes nothing here. Stripe never deletes a live subscription, so that answer
      // means a wrong key or a broken route, and ending the plan would allow a second purchase beside it.
      if (error instanceof CheckoutServiceError && error.status === 404) log.error("billing plan not found at stripe", { order: order.id, code: error.code })
      else log.warn("billing plan recheck failed", { order: order.id, code: errorCode(error) })
    }
  }
}

const planOf = async (order: DbBillingOrder) => {
  const [sub] = await db.select().from(billingSubscriptions)
    .where(eq(billingSubscriptions.stripeSubscriptionId, order.stripeSubscriptionId!)).limit(1)
  return sub ?? null
}

const orderStatus = async (order: DbBillingOrder) =>
  (await db.select({ status: billingOrders.status }).from(billingOrders).where(eq(billingOrders.id, order.id)))[0]?.status

/**
 * An annual plan renews at whatever quantity Stripe holds. In its last week, set that to the current
 * members, never above the seats already paid for: more seats still need the payer's approval.
 */
async function matchRenewalSeats(config: CheckoutConfig, sub: DbBillingSubscription, order: DbBillingOrder, now: Date) {
  if (!sub.spaceId || !sub.stripeSubscriptionId || !sub.paidThrough || sub.plan !== "team" || sub.interval !== "year"
    || sub.status !== "active" || sub.cancelAtPeriodEnd) return
  const left = sub.paidThrough.getTime() - now.getTime()
  if (left <= 0 || left > RENEWAL_SEATS_MS) return
  const [review] = await db.select({ openedAt: billingTeamSeats.openedAt }).from(billingTeamSeats)
    .where(eq(billingTeamSeats.subscriptionId, sub.id))
  if (review?.openedAt) return
  const members = await countSeats(sub.spaceId)
  if (!members) return stopEmptyRenewal(config, sub)
  await checkoutService.setRenewalSeats(config, sub.stripeSubscriptionId, {
    orderId: order.id, plan: order.planCode, periodEnd: Math.floor(sub.paidThrough.getTime() / 1000),
    paid: sub.seats, target: Math.min(members, sub.seats),
  })
}

/**
 * Cancels at Stripe what has already ended here, so nobody is charged again: a refunded plan, the
 * older of two plans, a plan Stripe gave up collecting, a deleted space's plan, and a payment held
 * because its space couldn't take the plan. Money already taken is refunded by a person.
 */
export async function stopEndedPlans(now = new Date()) {
  const config = checkoutConfig()
  if (!config) return
  const due = and(
    lt(billingOrders.updatedAt, before(now, STOP_RETRY_MS)),
    or(
      eq(billingOrders.status, "reconcile"),
      and(
        isNotNull(billingOrders.stripeSubscriptionId),
        eq(billingSubscriptions.funding, "stripe"),
        or(
          and(isNotNull(billingSubscriptions.endedAt), inArray(billingSubscriptions.status, stoppableStatuses)),
          and(isNull(billingSubscriptions.endedAt), sql`exists (select 1 from ${spaces}
            where ${spaces.id} = ${billingSubscriptions.spaceId} and ${spaces.deleted} is not null)`),
        ),
      ),
    ),
  )
  for (let i = 0; i < BATCH; i++) {
    // One at a time: a plan paid again while others are being stopped must not be cancelled.
    const [next] = await claim(config, due, now, 1)
    if (!next) return
    const { order } = next
    let { sub } = next
    try {
      if (sub?.endedAt) {
        // Stripe may have collected a renewal whose message hasn't arrived. That payment revives the plan.
        await rereadSubscription(config, { id: order.id, plan: order.planCode }, order.stripeSubscriptionId!)
        sub = await planOf(order)
        if (!sub?.endedAt || !stoppableStatuses.includes(sub.status)) continue
      }
      if (order.stripeSubscriptionId) {
        const remote = await checkoutService.cancelSubscription(config, order.stripeSubscriptionId, { orderId: order.id, plan: order.planCode })
        if (remote.id !== order.stripeSubscriptionId || !["canceled", "incomplete_expired"].includes(remote.status)) {
          throw new CheckoutServiceError(502, "not_canceled")
        }
      }
      if (order.status === "reconcile") await closeHeldOrder(order, now)
      else if (sub?.endedAt) await closeEndedPlan(order, sub, now)
      else await rereadSubscription(config, { id: order.id, plan: order.planCode }, order.stripeSubscriptionId!)
      log.info("billing plan stopped at stripe", { order: order.id, reason: sub?.endedAt ? sub.status : order.status === "reconcile" ? "held" : "space_deleted" })
    } catch (error) {
      log.error("billing plan still running at stripe", { order: order.id, code: errorCode(error) })
    }
  }
}

/** Stripe's final state replaces ours; the note keeps why it ended. */
async function closeEndedPlan(order: DbBillingOrder, sub: DbBillingSubscription, now: Date) {
  const closed = await db.transaction(async (tx) => {
    // A Stripe read that started before the cancel must not be applied after it.
    await tx.update(billingOrders).set({ revision: sql`${billingOrders.revision} + 1` }).where(eq(billingOrders.id, order.id))
    return tx.update(billingSubscriptions).set({ status: "canceled", note: sub.status, updatedAt: now }).where(and(
      eq(billingSubscriptions.id, sub.id), eq(billingSubscriptions.status, sub.status), isNotNull(billingSubscriptions.endedAt),
    )).returning({ id: billingSubscriptions.id })
  })
  if (!closed.length) log.error("billing plan changed while it was being stopped", { order: order.id })
}

/** Stopped, so the space can buy again. The payment itself stays on the list until it is refunded. */
async function closeHeldOrder(order: DbBillingOrder, now: Date) {
  await db.transaction(async (tx) => {
    const [refund] = await hasUnrefundedPayment(tx, order.id) ? [] : await tx.select({ id: billingInvoices.id }).from(billingInvoices)
      .where(eq(billingInvoices.orderId, order.id)).limit(1)
    await tx.update(billingOrders).set({ status: refund ? "refunded" : "refund_due", revision: sql`${billingOrders.revision} + 1`, updatedAt: now })
      .where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, "reconcile")))
    if (!refund) log.error("billing payment needs a refund", { order: order.id })
  })
}
