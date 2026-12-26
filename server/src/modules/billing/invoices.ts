import { billingInvoices, type DbBillingOrder, type DbBillingSubscription } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import type { CheckoutInvoice, CheckoutSubscriptionInfo } from "./checkoutClient"

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0
export const baseReasons = new Set(["subscription_create", "subscription_cycle", "subscription"])

export function isCheckoutInvoice(value: unknown): value is CheckoutInvoice {
  if (typeof value !== "object" || !value) return false
  const i = value as Record<string, unknown>
  return typeof i["id"] === "string" && /^in_[a-zA-Z0-9]+$/.test(i["id"])
    && typeof i["reason"] === "string" && typeof i["status"] === "string"
    && positive(i["periodEnd"]) && positive(i["periodStart"]) && i["periodEnd"] > i["periodStart"]
    && positive(i["quantity"]) && (i["previousQuantity"] === null || positive(i["previousQuantity"]))
    && (i["paidAt"] === null || positive(i["paidAt"]))
    && (i["paymentIntentId"] === null || (typeof i["paymentIntentId"] === "string" && /^pi_[a-zA-Z0-9]+$/.test(i["paymentIntentId"])))
}

/** Evidence is immutable once paid. A late invoice.paid must never erase an earlier refund. */
export async function recordInvoice(tx: Transaction, orderId: string, invoice: CheckoutInvoice, refundAt?: Date) {
  if (!isCheckoutInvoice(invoice)) throw new Error("Invalid invoice evidence")
  if (invoice.status !== "paid" || !invoice.paidAt) return
  const [recorded] = await tx.insert(billingInvoices).values({
    id: invoice.id, orderId, reason: invoice.reason, quantity: invoice.quantity,
    previousQuantity: invoice.previousQuantity, paymentIntentId: invoice.paymentIntentId,
    periodStart: new Date(invoice.periodStart * 1000), periodEnd: new Date(invoice.periodEnd * 1000),
    paidAt: new Date(invoice.paidAt * 1000), refundedAt: refundAt,
  }).onConflictDoUpdate({
    target: billingInvoices.id,
    set: {
      paymentIntentId: sql`coalesce(${billingInvoices.paymentIntentId}, ${invoice.paymentIntentId})`,
      ...(refundAt ? { refundedAt: refundAt } : {}),
    },
    where: and(eq(billingInvoices.orderId, orderId), eq(billingInvoices.reason, invoice.reason),
      eq(billingInvoices.quantity, invoice.quantity), eq(billingInvoices.periodEnd, new Date(invoice.periodEnd * 1000)),
      sql`(${billingInvoices.paymentIntentId} is null or ${invoice.paymentIntentId}::text is null or ${billingInvoices.paymentIntentId} = ${invoice.paymentIntentId})`),
  }).returning({ id: billingInvoices.id })
  if (!recorded) throw new Error("Mismatched invoice evidence")
}

export async function refundPayment(tx: Transaction, orderId: string, intent: string, now: Date) {
  const [invoice] = await tx.update(billingInvoices).set({ refundedAt: now })
    .where(and(eq(billingInvoices.orderId, orderId), eq(billingInvoices.paymentIntentId, intent))).returning()
  return invoice
}

/** Whether any payment on this order has not been sent back. */
export async function hasUnrefundedPayment(tx: Transaction, orderId: string) {
  const [row] = await tx.select({ id: billingInvoices.id }).from(billingInvoices)
    .where(and(eq(billingInvoices.orderId, orderId), isNull(billingInvoices.refundedAt))).limit(1)
  return !!row
}

/** The paid term comes from an initial or renewal invoice. A subscription update is never a renewal.
 * Paid adjustments can land before Stripe applies the quantity, and can be refunded in any order. */
export async function paidCapacity(tx: Transaction, order: DbBillingOrder, existing: DbBillingSubscription | undefined,
  remote: CheckoutSubscriptionInfo, initialOrLegacyPayment: boolean) {
  const end = remote.currentPeriodEnd ? new Date(remote.currentPeriodEnd * 1000) : null
  const prior = existing?.paidThrough ?? null
  const annual = order.planCode === "team-yearly"
  if (!end || (prior && prior > end)) return { paidThrough: prior, seats: existing?.seats ?? order.quantity, refunded: false }
  const invoices = await tx.select().from(billingInvoices)
    .where(and(eq(billingInvoices.orderId, order.id), eq(billingInvoices.periodEnd, end)))
  const base = invoices.find((invoice) => baseReasons.has(invoice.reason) && invoice.paidAt)
  const paidThrough = base || initialOrLegacyPayment ? end : prior
  if (!paidThrough || paidThrough < end) {
    // The renewal isn't paid, so the last paid term still decides: refunding that one ends the plan.
    const refunded = prior ? await tx.select({ id: billingInvoices.id }).from(billingInvoices).where(and(
      eq(billingInvoices.orderId, order.id), eq(billingInvoices.periodEnd, prior),
      inArray(billingInvoices.reason, [...baseReasons]), isNotNull(billingInvoices.refundedAt),
    )).limit(1) : []
    return { paidThrough: prior, seats: existing?.seats ?? order.quantity, refunded: refunded.length > 0 }
  }
  if (!annual) return { paidThrough, seats: remote.quantity ?? existing?.seats ?? order.quantity, refunded: !!base?.refundedAt }

  const adjustments = invoices.filter((invoice) => invoice.reason === "subscription_update" && invoice.paidAt)
    .sort((a, b) => a.periodStart.getTime() - b.periodStart.getTime() || a.quantity - b.quantity)
  const sameTerm = prior?.getTime() === end.getTime()
  // Orders predating invoice capture still have their original paid capacity.
  let seats = base?.quantity ?? (sameTerm ? adjustments[0]?.previousQuantity ?? existing!.seats : order.quantity)
  let providerSeats = seats
  const applied = Math.max(remote.quantity ?? 0, sameTerm ? existing!.seats : 0)
  for (const invoice of adjustments) {
    // A refund may have reset Stripe's quantity. A later purchase may cover exactly
    // the same seats. Count that payment once, without reviving the earlier refund.
    if (invoice.quantity > applied) continue
    const from = invoice.previousQuantity ?? providerSeats
    if (from !== providerSeats && from !== seats) continue
    if (!invoice.refundedAt && invoice.quantity > from) seats += invoice.quantity - from
    providerSeats = invoice.quantity
  }
  const awaitingQuantity = adjustments.find((invoice) => !invoice.refundedAt && invoice.quantity > applied
    && invoice.previousQuantity === seats)?.quantity
  return { paidThrough, seats, refunded: !!base?.refundedAt, awaitingQuantity,
    refundedIncrease: adjustments.some((invoice) => invoice.refundedAt !== null) }
}
