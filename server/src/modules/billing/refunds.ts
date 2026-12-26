import { db } from "@in/server/db"
import { billingEvents, billingInvoices, billingOrders, billingSubscriptions, spaces } from "@in/server/db/schema"
import { sendInlineOnlyBotEvent } from "@in/server/modules/bot-events"
import { Log } from "@in/server/utils/log"
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm"
import { checkoutConfig } from "./checkoutClient"
import { stoppableStatuses } from "./entitlements"

const log = new Log("billing.refunds")

/**
 * Tells the team about money only a person can send back: a payment for time without a plan.
 * It reads the recorded payments, so it doesn't matter how or when Stripe's messages arrived.
 * Each payment is told once. Sentry alone would group them all into one issue.
 */
export async function reportOwedRefunds() {
  const config = checkoutConfig()
  if (!config) return
  const id = sql<string>`'refund-owed:' || coalesce(${billingInvoices.id}, ${billingOrders.id})`
  const owed = await db.select({ id, orderId: billingOrders.id, plan: billingOrders.planCode }).from(billingOrders)
    .leftJoin(billingInvoices, and(
      eq(billingInvoices.orderId, billingOrders.id), isNotNull(billingInvoices.paidAt), isNull(billingInvoices.refundedAt),
    ))
    .leftJoin(billingSubscriptions, eq(billingSubscriptions.id, billingOrders.subscriptionId))
    .leftJoin(spaces, eq(spaces.id, billingOrders.spaceId))
    .where(and(
      eq(billingOrders.livemode, config.live),
      or(
        // It never became a plan.
        eq(billingOrders.status, "refund_due"),
        // It was collected after the space was deleted, and not for time before that.
        and(gt(billingInvoices.periodEnd, spaces.deleted), gt(billingInvoices.paidAt, spaces.deleted)),
        // The same after the plan ended, or what is left over on a plan that Inline stopped.
        and(gt(billingInvoices.periodEnd, billingSubscriptions.endedAt), or(
          gt(billingInvoices.paidAt, billingSubscriptions.endedAt),
          inArray(sql`coalesce(${billingSubscriptions.note}, ${billingSubscriptions.status})`, stoppableStatuses),
        )),
      ),
      sql`not exists (select 1 from ${billingEvents} where ${billingEvents.id} = ${id})`,
    ))
  if (!owed.length) return
  const fresh = await db.insert(billingEvents).values(owed.map((payment) => ({ id: payment.id, orderId: payment.orderId, type: "refund.owed" })))
    .onConflictDoNothing().returning({ id: billingEvents.id })
  for (const payment of owed.filter((payment) => fresh.some((event) => event.id === payment.id))) {
    log.error("billing payment needs a refund", { order: payment.orderId })
    sendInlineOnlyBotEvent(`Refund needed: ${payment.plan} order ${payment.orderId} was paid for time without a plan. Find the order in Stripe and refund it.`)
  }
}
