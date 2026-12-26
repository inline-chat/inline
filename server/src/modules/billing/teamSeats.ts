import { randomUUID } from "node:crypto"
import { db } from "@in/server/db"
import { billingSubscriptions, billingTeamSeats, members, users, type DbBillingSubscription, type DbBillingTeamSeats } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { and, asc, eq, isNull, sql } from "drizzle-orm"
import { checkoutConfig, type CheckoutConfig, type CheckoutSubscriptionInfo } from "./checkoutClient"
import { findPlan } from "./catalog"

type Executor = Transaction | typeof db
const reviewWindow = 7 * 86_400_000
const provisionalLimit = 5
/** How long before an annual renewal the seat count it renews at follows the members. */
export const RENEWAL_SEATS_MS = 7 * 86_400_000
export const unusedPortalLifetime = 5 * 60_000
// Stripe expires an unused link after five minutes, but an opened page can remain
// active for an hour after the last interaction. There is no session-status API.
const hostedReviewWindow = unusedPortalLifetime + 60 * 60_000

// Membership is unique per (space, user). Null permissions predate guest access.
// A phone-only account counts. Only the exact staff domain is exempt.
const eligible = (spaceId: number) => and(
  eq(members.spaceId, spaceId),
  sql`${members.canAccessPublicChats} is not false`,
  sql`${users.bot} is not true`,
  sql`${users.deleted} is not true`,
  sql`${users.pendingSetup} is not true`,
  sql`coalesce(lower(${users.email}), '') not like '%@inline.chat'`,
)

export const countSeats = async (spaceId: number, tx: Executor = db) => {
  const [row] = await tx.select({ count: sql<number>`count(*)::int` }).from(members)
    .innerJoin(users, eq(users.id, members.userId)).where(eligible(spaceId))
  return row?.count ?? 0
}

export const hasSpaceAuthority = async (tx: Executor, userId: number, spaceId: number) => {
  const [member] = await tx.select({ role: members.role }).from(members)
    .where(and(eq(members.userId, userId), eq(members.spaceId, spaceId))).limit(1)
  return member?.role === "owner" || member?.role === "admin"
}

export const isAnnualTeam = (sub: DbBillingSubscription) =>
  sub.funding === "stripe" && sub.plan === "team" && sub.interval === "year"
  && sub.spaceId != null && sub.stripeSubscriptionId != null && sub.paidThrough != null && !sub.endedAt

export const reviewsEnabled = (config: CheckoutConfig | null) => !!config && (config.annualSeatReviews ?? !config.live)

async function roster(tx: Executor, spaceId: number) {
  return tx.select({
    userId: members.userId,
    // Public joins have no inviter. They cannot consume free overage on their own.
    approved: sql<boolean>`coalesce(${members.role} in ('admin','owner'), false) or exists (
      select 1 from members inviter where inviter.space_id = ${members.spaceId}
        and inviter.user_id = ${members.invitedBy} and inviter.role in ('admin','owner')
    )`,
  }).from(members).innerJoin(users, eq(users.id, members.userId))
    .where(eligible(spaceId)).orderBy(asc(members.id))
}

const allocate = (people: Awaited<ReturnType<typeof roster>>, capacity: number, previous: number[]) => {
  const present = new Set(people.map((person) => person.userId))
  const paid = new Set(previous.filter((id) => present.has(id)).slice(0, capacity))
  for (const { userId } of people) {
    if (paid.size >= capacity) break
    paid.add(userId)
  }
  const provisional = people.filter((p) => p.approved && !paid.has(p.userId)).slice(0, provisionalLimit)
  return { paidUserIds: [...paid], provisionalUserIds: provisional.map((p) => p.userId) }
}

export const canExpand = (sub: DbBillingSubscription, now: Date) => isAnnualTeam(sub)
  && sub.status === "active" && !sub.cancelAtPeriodEnd && sub.paidThrough! > now

/** Caller holds the subscription row lock. No network I/O in this transaction. */
export async function refreshTeamSeats(tx: Transaction, sub: DbBillingSubscription, now: Date,
  remote?: CheckoutSubscriptionInfo, settled = false, reversed = false, awaitingQuantity?: number) {
  const [old] = await tx.select().from(billingTeamSeats).where(eq(billingTeamSeats.subscriptionId, sub.id))
  const people = await roster(tx, sub.spaceId!)
  const count = people.length
  const allocation = allocate(people, sub.seats, old?.paidUserIds ?? [])
  const payerAdmin = !!sub.payerUserId && await hasSpaceAuthority(tx, sub.payerUserId, sub.spaceId!)
  const expandable = canExpand(sub, now) && payerAdmin
  const prior = old?.periodEnd.getTime() === sub.paidThrough!.getTime() && !settled ? old : undefined
  let openedAt = prior?.openedAt ?? null
  let status = prior?.status ?? "pending"
  let invoiceId = prior?.invoiceId ?? null
  let target = openedAt && prior ? prior.target : count
  let reviewKey = prior?.target === target ? prior.reviewKey : randomUUID()
  const latest = remote?.latestInvoice
  const pending = remote?.pendingUpdate
  if (remote && !settled && remote.currentPeriodEnd === sub.paidThrough!.getTime() / 1000) {
    if (awaitingQuantity) {
      // A paid adjustment may arrive before the item update, even before latest_invoice changes.
      openedAt ??= now
      target = awaitingQuantity
      status = "processing"
    } else if (pending && latest?.reason === "subscription_update" && latest.periodEnd === remote.currentPeriodEnd
      && latest.quantity > sub.seats && pending.quantity === latest.quantity) {
      openedAt ??= now
      invoiceId = latest.id
      target = latest.quantity
      if (latest.status === "open" && latest.attempted) {
        status = latest.retryAvailable === false ? "payment_window" : "payment_needed"
      } else {
        status = "processing"
      }
    } else if (pending || remote.quantity === null || remote.quantity > sub.seats) {
      // Fewer seats at Stripe than paid for is only what the plan renews at (see `matchRenewalSeats`).
      // The provider is ahead of local payment evidence, or a refund needs provider reconciliation.
      openedAt ??= now
      target = Math.max(target, remote.quantity ?? 0)
      status = reversed && !pending ? "reconcile" : "processing"
    } else if (openedAt && latest && (latest.status === "paid" || latest.status === "void")) {
      const elapsed = now.getTime() - openedAt.getTime()
      if (invoiceId !== null || status === "processing" || status === "reconcile" || elapsed >= hostedReviewWindow) {
        // The invoice is resolved, or an abandoned review was checked against Stripe.
        openedAt = null
        target = count
        reviewKey = randomUUID()
        invoiceId = null
        status = "pending"
      } else if (status === "review" && elapsed >= unusedPortalLifetime) {
        // A replacement session may only repeat this target. Don't extend the
        // reservation until the payer actually requests the replacement.
        reviewKey = randomUUID()
        status = "pending"
      }
    }
  }
  const reviewBy = reversed && count > sub.seats ? new Date(Math.min(now.getTime(), prior?.reviewBy?.getTime() ?? Infinity))
    : prior?.reviewBy ?? (target > sub.seats || count > sub.seats
      ? new Date(Math.min(now.getTime() + reviewWindow, sub.paidThrough!.getTime())) : null)
  if (!expandable || !reviewBy || reviewBy <= now) allocation.provisionalUserIds = []
  const state: DbBillingTeamSeats = {
    subscriptionId: sub.id, periodEnd: sub.paidThrough!, ...allocation, reviewBy, target, status,
    reviewKey, openedAt, invoiceId, checkedAt: remote ? now : prior?.checkedAt ?? null,
  }
  const equalIds = (left: number[], right: number[]) =>
    left.length === right.length && left.every((value, index) => value === right[index])
  if (!old || old.periodEnd.getTime() !== state.periodEnd.getTime() || old.reviewKey !== reviewKey
    || old.target !== target || old.status !== status || old.invoiceId !== invoiceId
    || old.reviewBy?.getTime() !== reviewBy?.getTime() || old.openedAt?.getTime() !== openedAt?.getTime()
    || old.checkedAt?.getTime() !== state.checkedAt?.getTime() || !equalIds(old.paidUserIds, state.paidUserIds)
    || !equalIds(old.provisionalUserIds, state.provisionalUserIds)) {
    await tx.insert(billingTeamSeats).values(state).onConflictDoUpdate({ target: billingTeamSeats.subscriptionId, set: state })
  }
  return { state, count, expandable }
}

export const seatReviewFor = (sub: DbBillingSubscription, data: Awaited<ReturnType<typeof refreshTeamSeats>>,
  userId: number, now: Date) => {
  const { state, expandable } = data
  if (!state.reviewBy || state.target <= sub.seats) return undefined
  const price = findPlan("team-yearly")!.usdCents
  const start = new Date(state.periodEnd)
  start.setUTCFullYear(start.getUTCFullYear() - 1)
  const fraction = Math.max(0, Math.min(1, (state.periodEnd.getTime() - now.getTime()) /
    (state.periodEnd.getTime() - start.getTime())))
  const status = !expandable ? "blocked" : state.status !== "pending" ? state.status
    : state.openedAt ? "review" : state.reviewBy <= now ? "overdue" : "pending"
  const overquoted = status === "review" && state.target > data.count
  return {
    targetSeats: state.target, status, reviewBy: BigInt(Math.floor(state.reviewBy.getTime() / 1000)),
    reviewKey: expandable && !overquoted && userId === sub.payerUserId && ["pending", "review", "payment_needed", "overdue"].includes(status)
      ? state.reviewKey : undefined,
    estimateUsdCents: state.invoiceId || overquoted || !expandable || status === "processing" || status === "reconcile" ? undefined
      : BigInt(Math.round((state.target - sub.seats) * price * fraction)),
    renewalUsdCents: BigInt(state.target * price),
    provisionalSeats: state.provisionalUserIds.length,
    payerUserId: sub.payerUserId ? BigInt(sub.payerUserId) : undefined,
  }
}

/** Check the requester only when starting a paid feature. Everyone retains ordinary chat and history. */
export async function canUseTeamSeat(tx: Transaction, spaceId: number, userId: number, now = new Date()) {
  const config = checkoutConfig()
  if (!config || !reviewsEnabled(config)) return true
  const [sub] = await tx.select().from(billingSubscriptions).where(and(eq(billingSubscriptions.spaceId, spaceId),
    eq(billingSubscriptions.livemode, config.live), isNull(billingSubscriptions.endedAt))).limit(1)
  if (!sub || !isAnnualTeam(sub)) return true
  const [state] = await tx.select().from(billingTeamSeats).where(eq(billingTeamSeats.subscriptionId, sub.id))
  // Most grid snapshots are for existing paid members. Avoid rereading the whole
  // roster on that hot path. The grid already checked current membership.
  if (state?.paidUserIds.includes(userId)) return true
  const people = await roster(tx, spaceId)
  if (!people.some((person) => person.userId === userId)) return true
  // A pre-existing subscription may not have had its first sweep after rollout.
  // Apply the same cap and inviter rule even before that first snapshot.
  const allocation = allocate(people, sub.seats, state?.paidUserIds ?? [])
  if (allocation.paidUserIds.includes(userId)) return true
  return canExpand(sub, now) && (!state?.reviewBy || state.reviewBy > now)
    && allocation.provisionalUserIds.includes(userId) && !!sub.payerUserId
    && await hasSpaceAuthority(tx, sub.payerUserId, spaceId)
}
