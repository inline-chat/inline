import { db } from "@in/server/db"
import {
  billingEvents,
  billingSubscriptions,
  billingWalletEntries,
  members,
  spaces,
  users,
  type DbBillingSubscription,
} from "@in/server/db/schema"
import { sendInlineOnlyBotEvent } from "@in/server/modules/bot-events"
import { sendEmail } from "@in/server/utils/email"
import { Log } from "@in/server/utils/log"
import { and, eq, gt, inArray, isNotNull, isNull, like, sql } from "drizzle-orm"
import { btcUsdSpot } from "./btcPrice"
import { creditRunsOutAt } from "./credit"
import { creditBalance, subjectOf, walletWhere } from "./entitlements"

const log = new Log("billing.creditWarnings")

const DAY_MS = 24 * 60 * 60 * 1000
/** Days before the credit runs out, the most urgent first. */
const STAGES = [7, 30] as const

const senders = { email: sendEmail, team: sendInlineOnlyBotEvent }

/**
 * Tells the people who can act that a plan's credit is about to run out, 30 and 7 days before.
 * Each warning is recorded in `billing_events`, so it goes out once however many servers sweep,
 * and a top-up starts over. Without a BTC price the run-out date is unknown, so the next sweep tries.
 */
export async function warnLowCredit(now = new Date(), send = senders) {
  const plans = await db.select({ id: billingSubscriptions.id, currency: billingSubscriptions.chargeCurrency, spaceName: spaces.name }).from(billingSubscriptions)
    .leftJoin(spaces, eq(spaces.id, billingSubscriptions.spaceId))
    .where(and(
      isNull(billingSubscriptions.endedAt),
      eq(billingSubscriptions.funding, "wallet"),
      isNotNull(billingSubscriptions.chargeCurrency),
      isNull(spaces.deleted),
    ))
    .orderBy(billingSubscriptions.id)
  const btcUsd = plans.some((plan) => plan.currency === "btc") ? await btcUsdSpot(now.getTime()) : null
  for (const { id, spaceName } of plans) {
    try {
      await warn(id, spaceName, btcUsd, now, send)
    } catch (error) {
      log.error("billing low credit warning failed", { subscription: id, error })
    }
  }
}

/**
 * The plan, its credit and its latest top-up at one moment. Another server may renew the plan or a
 * top-up may land while earlier plans are being emailed, and mixing the two gives a wrong date.
 */
const readCredit = (id: number) => db.transaction(async (tx) => {
  const [sub] = await tx.select().from(billingSubscriptions)
    .where(and(eq(billingSubscriptions.id, id), isNull(billingSubscriptions.endedAt)))
  if (!sub?.chargeCurrency) return null
  const subject = subjectOf(sub)
  const [topUp] = await tx.select({ id: sql<number>`coalesce(max(${billingWalletEntries.id}), 0)::int` }).from(billingWalletEntries)
    .where(and(walletWhere(subject), eq(billingWalletEntries.currency, sub.chargeCurrency), gt(billingWalletEntries.amount, 0)))
  return { sub, balance: await creditBalance(tx, subject, sub.chargeCurrency), topUp: topUp?.id ?? 0 }
}, { isolationLevel: "repeatable read" })

async function warn(id: number, spaceName: string | null, btcUsd: number | null, now: Date, send: typeof senders) {
  const credit = await readCredit(id)
  if (!credit) return
  const { sub } = credit
  const runsOut = creditRunsOutAt(sub, credit.balance, btcUsd)
  if (!runsOut || runsOut <= now) return
  const days = STAGES.find((stage) => runsOut.getTime() - now.getTime() <= stage * DAY_MS)
  if (!days) return

  const key = `credit-low:${sub.id}:${credit.topUp}`
  // A rising BTC price can move the date back out after the last warning. Don't step back to the first.
  if (days !== STAGES[0]) {
    const [later] = await db.select({ id: billingEvents.id }).from(billingEvents)
      .where(like(billingEvents.id, `${key}:${STAGES[0]}:%`)).limit(1)
    if (later) return
  }

  const people = await recipients(sub)
  for (const person of people) {
    const id = `${key}:${days}:${person.id}`
    if (!person.email || !await claim(id)) continue
    try {
      await send.email({
        to: person.email,
        content: { template: "lowCredit", variables: { firstName: person.firstName ?? undefined, spaceName: spaceName ?? undefined, plan: planName(sub), runsOut } },
      })
    } catch (error) {
      // Give it back, so the next sweep tries this person again.
      await db.delete(billingEvents).where(eq(billingEvents.id, id))
      log.error("billing low credit email failed", { subscription: sub.id, error })
    }
  }
  // Counted from the record, since another server may have sent some of them.
  const emailed = await db.$count(billingEvents, inArray(billingEvents.id, people.map((person) => `${key}:${days}:${person.id}`)))
  if (await claim(`${key}:${days}:team`)) {
    const who = spaceName ? `"${spaceName}"` : `User ${sub.userId}`
    send.team(`Low credit: ${who} (${planName(sub)}) runs out around ${formatRunOut(runsOut)}. Emailed ${emailed} of ${people.length}.`)
  }
}

/** The person whose own plan it is, or the space's owners and admins. */
const recipients = async (sub: DbBillingSubscription) => {
  const person = { id: users.id, email: users.email, firstName: users.firstName }
  const active = and(sql`${users.bot} is not true`, sql`${users.deleted} is not true`, sql`${users.pendingSetup} is not true`)
  if (sub.userId !== null) return db.select(person).from(users).where(and(eq(users.id, sub.userId), active))
  return db.select(person).from(members).innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.spaceId, sub.spaceId!), inArray(members.role, ["owner", "admin"]), active))
    .orderBy(members.id)
}

const claim = async (id: string) =>
  (await db.insert(billingEvents).values({ id, type: "credit.low" }).onConflictDoNothing().returning({ id: billingEvents.id })).length > 0

const planName = (sub: DbBillingSubscription) => sub.plan.charAt(0).toUpperCase() + sub.plan.slice(1)

const formatRunOut = (date: Date) =>
  date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
