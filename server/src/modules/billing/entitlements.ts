import { db } from "@in/server/db"
import { billingSubscriptions, billingTeamSeats, billingWalletEntries, members, spaces, users, type DbBillingSubscription } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { and, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm"
import { enqueueProUpdate, runProPushes, type ProPush } from "./notify"

export type Subject = { readonly userId: number; readonly spaceId?: undefined } | { readonly spaceId: number; readonly userId?: undefined }

type Executor = Transaction | typeof db

/** Stripe statuses that keep access; past_due keeps it while Stripe retries the card. */
const accessStatuses = new Set(["active", "trialing", "past_due"])
/** Stripe can renew a little after period end; don't drop access in that gap. */
export const STRIPE_RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000
/**
 * A credit plan past its paid-through date that still has credit (its renewal is waiting on a
 * BTC rate, or failed) keeps access this long; after that the sweep ends it like any lapsed plan.
 * A plan without credit gets no grace and lapses at paid-through.
 */
export const CREDIT_RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000
/** Stripe statuses that end the plan here. `unpaid` still exists at Stripe, so the sweep also cancels it there. */
export const endedStripeStatuses = new Set(["canceled", "incomplete_expired", "unpaid"])
/** How a plan can end here while Stripe still has it. The sweep cancels these at Stripe. */
export const stoppableStatuses = ["refunded", "replaced", "unpaid"]

/**
 * Whether a subscription row grants Pro. `creditBalance` is the subject's credit in the plan's
 * charge currency; only a wallet plan with credit left gets the renewal grace.
 */
export const grantsAccess = (
  subscription: Pick<DbBillingSubscription, "endedAt" | "status" | "paidThrough" | "funding">,
  now = Date.now(),
  creditBalance = 0,
): boolean => {
  if (subscription.endedAt || !accessStatuses.has(subscription.status)) return false
  if (!subscription.paidThrough) return true
  const grace = subscription.funding === "stripe"
    ? STRIPE_RENEWAL_GRACE_MS
    : subscription.funding === "wallet" && creditBalance > 0 ? CREDIT_RENEWAL_GRACE_MS : 0
  return subscription.paidThrough.getTime() + grace > now
}

/**
 * Stripe still has this subscription and may charge for it, even while a failed card has paused
 * its access. Only Stripe ends such a plan, and nobody may buy or be given a second one beside it.
 */
export const billedByStripe = (
  subscription: Pick<DbBillingSubscription, "endedAt" | "funding" | "livemode"> | null,
  live: boolean | undefined,
): boolean => subscription?.funding === "stripe" && !subscription.endedAt && subscription.livemode === live

export const subjectWhere = (subject: Subject) =>
  subject.userId !== undefined
    ? eq(billingSubscriptions.userId, subject.userId)
    : eq(billingSubscriptions.spaceId, subject.spaceId!)

export const liveSubscription = async (tx: Executor, subject: Subject, lock = false) => {
  const query = tx.select().from(billingSubscriptions)
    .where(and(subjectWhere(subject), isNull(billingSubscriptions.endedAt)))
    .limit(1)
  const [row] = lock ? await query.for("update") : await query
  return row ?? null
}

export const walletWhere = (subject: Subject) =>
  subject.userId !== undefined ? eq(billingWalletEntries.userId, subject.userId) : eq(billingWalletEntries.spaceId, subject.spaceId!)

/** The subject's credit in one currency (sum of its wallet entries). */
export const creditBalance = async (tx: Executor, subject: Subject, currency: string): Promise<number> => {
  const [row] = await tx.select({ balance: sql<string | null>`sum(${billingWalletEntries.amount})` })
    .from(billingWalletEntries)
    .where(and(walletWhere(subject), eq(billingWalletEntries.currency, currency)))
  return Number(row?.balance ?? 0)
}

/** Credit that can extend a wallet plan's access past paid-through; 0 when no grace can apply. */
const graceCredit = async (tx: Executor, subject: Subject, live: DbBillingSubscription, now: number) =>
  live.funding === "wallet" && live.chargeCurrency && live.paidThrough && live.paidThrough.getTime() <= now
    ? creditBalance(tx, subject, live.chargeCurrency)
    : 0

/** `grantsAccess` for a subject's live row, reading its credit when the grace could apply. */
export const liveGrantsAccess = async (tx: Executor, subject: Subject, live: DbBillingSubscription | null, now = Date.now()) =>
  live ? grantsAccess(live, now, await graceCredit(tx, subject, live, now)) : false

export const subjectOf = (row: { userId: number | null; spaceId: number | null }): Subject =>
  row.userId !== null ? { userId: row.userId } : { spaceId: row.spaceId! }

export const subjectKey = (subject: Subject) =>
  subject.userId !== undefined ? `user:${subject.userId}` : `space:${subject.spaceId}`

/** Read and lock the current visibility before issuing a new paid space plan. */
export const privateBillingSpace = async (tx: Transaction, spaceId: number) => {
  const [space] = await tx.select({ isPublic: spaces.isPublic }).from(spaces)
    .where(and(eq(spaces.id, spaceId), isNull(spaces.deleted))).for("share")
  return space?.isPublic === false
}

// Both Apple clients already render the public Pro badge. Never turn team
// membership into a personal billing entitlement or expose the paying space.
const teamBadge = (tx: Transaction) => {
  const fullMembers = tx.select({ userId: members.userId }).from(members)
    .innerJoin(spaces, eq(spaces.id, members.spaceId))
    .innerJoin(billingSubscriptions, and(eq(billingSubscriptions.spaceId, spaces.id), isNull(billingSubscriptions.endedAt)))
    .leftJoin(billingTeamSeats, eq(billingTeamSeats.subscriptionId, billingSubscriptions.id))
    .where(and(
      eq(spaces.isPro, true), eq(spaces.isPublic, false), isNull(spaces.deleted),
      sql`${members.canAccessPublicChats} is not false`,
      // An invite alone isn't a paid seat. Use the existing annual allocation.
      or(isNull(billingTeamSeats.subscriptionId), sql`${members.userId} = any(${billingTeamSeats.paidUserIds})`),
    ))
  return sql<string | null>`case when ${users.bot} is not true and ${users.deleted} is not true
    and ${users.pendingSetup} is not true and ${inArray(users.id, fullMembers)} then 'pro' else null end`
}

/** Catch up membership changes on the billing sweep, without extra work on chat reads. */
export async function syncTeamBadges() {
  const pushes = await db.transaction(async (tx) => {
    const badge = teamBadge(tx)
    const candidates = await tx.select({ id: users.id }).from(users).where(and(
      eq(users.isPro, false), or(isNull(users.badge), eq(users.badge, "pro")),
      sql`${users.badge} is distinct from ${badge}`,
    )).orderBy(users.id).limit(100).for("update", { skipLocked: true })
    const pending: ProPush[] = []
    if (!candidates.length) return pending
    const changed = await tx.update(users).set({ badge })
      .where(and(inArray(users.id, candidates.map((row) => row.id)), eq(users.isPro, false),
        sql`${users.badge} is distinct from ${badge}`))
      .returning({ id: users.id })
    for (const { id } of changed) {
      const push = await enqueueProUpdate(tx, { userId: id })
      if (push) pending.push(push)
    }
    return pending
  })
  await runProPushes(pushes)
  return pushes.length
}

/** The public badge a personal plan shows. */
export const badgeForPlan = (plan: string): "pro" | "believer" => plan === "believer" ? "believer" : "pro"

/**
 * Writes the derived `is_pro` flag (and a user's public `badge`) for a subject. When it changes, records the durable
 * update in the same transaction and returns the live push to run after commit.
 */
export const refreshProFlag = async (tx: Transaction, subject: Subject, now = Date.now()): Promise<ProPush | null> => {
  const live = await liveSubscription(tx, subject)
  const isPro = await liveGrantsAccess(tx, subject, live, now)
  if (subject.userId !== undefined) {
    const badge = isPro && live ? badgeForPlan(live.plan) : teamBadge(tx)
    const changed = await tx.update(users).set({ isPro, badge })
      .where(and(
        eq(users.id, subject.userId),
        or(sql`${users.isPro} is distinct from ${isPro}`, sql`${users.badge} is distinct from ${badge}`),
      ))
      .returning({ id: users.id })
    return changed.length > 0 ? enqueueProUpdate(tx, subject) : null
  }
  const changed = await tx.update(spaces).set({ isPro })
    .where(and(eq(spaces.id, subject.spaceId!), sql`${spaces.isPro} is distinct from ${isPro}`))
    .returning({ id: spaces.id })
  return changed.length > 0 ? enqueueProUpdate(tx, subject) : null
}

/**
 * Ends live rows whose paid period is over, except `keep` (plans the sweep couldn't renew this
 * run). Stripe plans are not ended here: Stripe may still be retrying the card, and an ended row
 * would hide Manage Billing and allow a second purchase. Past the grace they only stop granting
 * Pro. The exception is a leftover test-mode row on a server that no longer talks to test Stripe
 * (`stripeLive` is not false). Returns the subjects whose Pro flag may have changed.
 */
export const expireLapsedSubscriptions = async (
  tx: Transaction, now = new Date(), keep: number[] = [], stripeLive?: boolean,
): Promise<Subject[]> => {
  const isStripe = eq(billingSubscriptions.funding, "stripe")
  const pastGrace = and(isStripe, lt(billingSubscriptions.paidThrough, new Date(now.getTime() - STRIPE_RENEWAL_GRACE_MS)))
  const subject = { userId: billingSubscriptions.userId, spaceId: billingSubscriptions.spaceId }
  const lapsed = await tx.update(billingSubscriptions)
    .set({ endedAt: now, status: "expired", updatedAt: now })
    .where(and(
      isNull(billingSubscriptions.endedAt),
      or(
        stripeLive === false ? undefined : and(pastGrace, eq(billingSubscriptions.livemode, false)),
        and(ne(billingSubscriptions.funding, "stripe"), lt(billingSubscriptions.paidThrough, now)),
      ),
      keep.length > 0 ? notInArray(billingSubscriptions.id, keep) : undefined,
    ))
    .returning(subject)
  const paused = await tx.select(subject).from(billingSubscriptions).where(and(isNull(billingSubscriptions.endedAt), pastGrace))
  return [...lapsed, ...paused].map(subjectOf)
}

