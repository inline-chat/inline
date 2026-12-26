import { db } from "@in/server/db"
import { billingOrders, type DbBillingOrder } from "@in/server/db/schema"
import { Log } from "@in/server/utils/log"
import { and, asc, eq, gt, inArray, isNotNull, lt } from "drizzle-orm"
import { findPlan } from "./catalog"
import { checkoutService, CheckoutServiceError, type CheckoutConfig } from "./checkoutClient"
import { applyNotification, billingOpenFor, checkoutConfig, paidStatuses } from "./service"

const log = new Log("billing.recovery")

/** The return URL is just a hint. Both the session and the subscription must match our own order. */
async function recover(config: CheckoutConfig, order: DbBillingOrder) {
  const id = order.checkoutSessionId
  if (!id) return
  try {
    const session = await checkoutService.getSession(config, id)
    if (session.id !== id || session.orderId !== order.id || session.plan !== order.planCode) {
      log.error("checkout recovery metadata mismatch", { order: order.id })
      return
    }
    if (session.status === "open" && !order.stripeSubscriptionId && !(await billingOpenFor(order.buyerUserId))) {
      // Sales were paused, or this buyer was taken off the list. Close the page before it is paid.
      const closed = await checkoutService.expireSession(config, id)
      if (closed.id === id && closed.status === "expired") {
        await db.update(billingOrders).set({ status: "expired", checkoutUrl: null, updatedAt: new Date() })
          .where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, "pending")))
      }
      return
    }
    if (session.status !== "expired" && session.status !== "complete") return
    if (session.status === "expired" || !paidStatuses.has(session.paymentStatus ?? "")
      || (findPlan(order.planCode)?.mode === "subscription" && !session.subscriptionId)) {
      // A completed session can still be settling. Drop its URL without moving
      // the sweep cursor, so return visits cannot delay payment recovery.
      if (session.status === "complete" && !order.checkoutUrl) return
      await db.update(billingOrders).set({
        checkoutUrl: null,
        ...(session.status === "expired" ? { status: "expired", updatedAt: new Date() } : {}),
      }).where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, "pending"), eq(billingOrders.checkoutSessionId, id)))
      return
    }

    // Share the same locked, idempotent fulfillment path with the signed webhook.
    const outcome = await applyNotification(config, {
      id: `recovery:${order.id}`, type: "checkout.session.completed", created: Math.floor(Date.now() / 1000),
      appId: config.appId, livemode: config.live, orderId: order.id, plan: order.planCode,
      objectId: id, checkoutSessionId: id, subscriptionId: session.subscriptionId,
      paymentIntentId: session.paymentIntentId, paymentStatus: session.paymentStatus,
    })
    log.info("reconciled checkout", { order: order.id, outcome })
  } catch (error) {
    log.warn("checkout recovery failed", { order: order.id, code: error instanceof CheckoutServiceError ? error.code : "unknown" })
  }
}

// The return page needs no sign-in, and each check costs a checkout service (Stripe) request that
// checkout itself shares a rate limit with. Check one session at most every 15 s per server, and
// stop checking when too many are in flight; the webhook and the sweeper still settle the order.
const RETURN_RECHECK_MS = 15_000
const MAX_TRACKED_RETURNS = 500
const lastReturnCheck = new Map<string, number>()

function returnCheckAllowed(id: string, now = Date.now()): boolean {
  const last = lastReturnCheck.get(id)
  if (last !== undefined && now - last < RETURN_RECHECK_MS) return false
  if (lastReturnCheck.size >= MAX_TRACKED_RETURNS) {
    for (const [key, at] of lastReturnCheck) if (now - at >= RETURN_RECHECK_MS) lastReturnCheck.delete(key)
    if (lastReturnCheck.size >= MAX_TRACKED_RETURNS) return false
  }
  lastReturnCheck.set(id, now)
  return true
}

/** For tests. */
export function resetReturnChecks() {
  lastReturnCheck.clear()
}

export async function recoverReturnedCheckout(id: string | null) {
  if (!id || id.length > 255 || !/^cs_(live|test)_[A-Za-z0-9_]+$/.test(id)) return
  if (!returnCheckAllowed(id)) return
  const config = checkoutConfig()
  if (!config) return
  const [order] = await db.select().from(billingOrders).where(and(
    eq(billingOrders.checkoutSessionId, id), eq(billingOrders.status, "pending"), eq(billingOrders.livemode, config.live),
  )).limit(1)
  if (order) await recover(config, order)
}

// A checkout session lives 24 hours; a payment that settled inside it is settled well within two days.
// Older pending orders are left to the webhook instead of being polled forever.
const RECOVERY_WINDOW_MS = 48 * 60 * 60 * 1000
const RECOVERY_BATCH = 30

/** A buyer can close the browser before the redirect. Rotate through recent attempts in bounded batches. */
export async function recoverPendingCheckouts() {
  const config = checkoutConfig()
  if (!config) return
  const orders = await db.transaction(async (tx) => {
    const rows = await tx.select().from(billingOrders).where(and(
      eq(billingOrders.status, "pending"), eq(billingOrders.livemode, config.live),
      isNotNull(billingOrders.checkoutSessionId), lt(billingOrders.updatedAt, new Date(Date.now() - 5 * 60_000)),
      gt(billingOrders.createdAt, new Date(Date.now() - RECOVERY_WINDOW_MS)),
    )).orderBy(asc(billingOrders.updatedAt)).limit(RECOVERY_BATCH).for("update", { skipLocked: true })
    if (rows.length) {
      await tx.update(billingOrders).set({ updatedAt: new Date() }).where(inArray(billingOrders.id, rows.map((row) => row.id)))
    }
    return rows
  })
  for (let offset = 0; offset < orders.length; offset += 3) {
    await Promise.all(orders.slice(offset, offset + 3).map((order) => recover(config, order)))
  }
}
