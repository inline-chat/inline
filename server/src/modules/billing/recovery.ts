import { db } from "@in/server/db"
import { billingOrders, type DbBillingOrder } from "@in/server/db/schema"
import { Log } from "@in/server/utils/log"
import { and, asc, eq, inArray, isNotNull, lt } from "drizzle-orm"
import { findPlan } from "./catalog"
import { checkoutService, CheckoutServiceError, type CheckoutConfig } from "./checkoutClient"
import { applyNotification, checkoutConfig } from "./service"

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
    if (session.status === "expired") {
      await db.update(billingOrders).set({ status: "expired", updatedAt: new Date() })
        .where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, "pending")))
      return
    }
    if (session.status !== "complete" || session.paymentStatus !== "paid") return
    if (findPlan(order.planCode)?.mode === "subscription" && !session.subscriptionId) return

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

export async function recoverReturnedCheckout(id: string | null) {
  if (!id || id.length > 255 || !/^cs_(live|test)_[A-Za-z0-9_]+$/.test(id)) return
  const config = checkoutConfig()
  if (!config) return
  const [order] = await db.select().from(billingOrders).where(and(
    eq(billingOrders.checkoutSessionId, id), eq(billingOrders.status, "pending"), eq(billingOrders.livemode, config.live),
  )).limit(1)
  if (order) await recover(config, order)
}

/** A buyer can close the browser before the redirect. Rotate through older attempts in bounded batches. */
export async function recoverPendingCheckouts() {
  const config = checkoutConfig()
  if (!config) return
  const orders = await db.transaction(async (tx) => {
    const rows = await tx.select().from(billingOrders).where(and(
      eq(billingOrders.status, "pending"), eq(billingOrders.livemode, config.live),
      isNotNull(billingOrders.checkoutSessionId), lt(billingOrders.updatedAt, new Date(Date.now() - 5 * 60_000)),
    )).orderBy(asc(billingOrders.updatedAt)).limit(12).for("update", { skipLocked: true })
    if (rows.length) {
      await tx.update(billingOrders).set({ updatedAt: new Date() }).where(inArray(billingOrders.id, rows.map((row) => row.id)))
    }
    return rows
  })
  for (let offset = 0; offset < orders.length; offset += 3) {
    await Promise.all(orders.slice(offset, offset + 3).map((order) => recover(config, order)))
  }
}
