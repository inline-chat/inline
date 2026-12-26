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
  const plans = await db.select({ sub: billingSubscriptions, spaceName: spaces.name }).from(billingSubscriptions)
    .leftJoin(spaces, eq(spaces.id, billingSubscriptions.spaceId))
    .where(and(
      isNull(billingSubscriptions.endedAt),
      eq(billingSubscriptions.funding, "wallet"),
      isNotNull(billingSubscriptions.chargeCurrency),
      isNull(spaces.deleted),
    ))
  const btcUsd = plans.some(({ sub }) => sub.chargeCurrency === "btc") ? await btcUsdSpot(now.getTime()) : null
  for (const { sub, spaceName } of plans) {
    try {
      await warn(sub, spaceName, btcUsd, now, send)
    } catch (error) {
      log.error("billing low credit warning failed", { subscription: sub.id, error })
    }
  }
}

async function warn(sub: DbBillingSubscription, spaceName: string | null, btcUsd: number | null, now: Date, send: typeof senders) {
  const subject = subjectOf(sub)
  const currency = sub.chargeCurrency!
  const runsOut = creditRunsOutAt(sub, await creditBalance(db, subject, currency), btcUsd)
  if (!runsOut || runsOut <= now) return
  const days = STAGES.find((stage) => runsOut.getTime() - now.getTime() <= stage * DAY_MS)
  if (!days) return

  const [topUp] = await db.select({ id: sql<number>`coalesce(max(${billingWalletEntries.id}), 0)::int` }).from(billingWalletEntries)
    .where(and(walletWhere(subject), eq(billingWalletEntries.currency, currency), gt(billingWalletEntries.amount, 0)))
  const key = `credit-low:${sub.id}:${topUp?.id ?? 0}`
  // A rising BTC price can move the date back out after the last warning. Don't step back to the first.
  if (days !== STAGES[0]) {
    const [later] = await db.select({ id: billingEvents.id }).from(billingEvents)
      .where(like(billingEvents.id, `${key}:${STAGES[0]}:%`)).limit(1)
    if (later) return
  }

  const people = await recipients(sub)
  let emailed = 0
  for (const person of people) {
    const id = `${key}:${days}:${person.id}`
    if (!person.email || !await claim(id)) continue
    try {
      await send.email({
        to: person.email,
        content: { template: "lowCredit", variables: { firstName: person.firstName ?? undefined, spaceName: spaceName ?? undefined, plan: planName(sub), runsOut } },
      })
      emailed += 1
    } catch (error) {
      // Give it back, so the next sweep tries this person again.
      await db.delete(billingEvents).where(eq(billingEvents.id, id))
      log.error("billing low credit email failed", { subscription: sub.id, error })
    }
  }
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
