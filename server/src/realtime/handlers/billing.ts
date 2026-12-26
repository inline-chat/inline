import type { DbBillingSubscription } from "@in/server/db/schema"
import {
  availablePlans,
  BillingError,
  billingOpenFor,
  checkoutConfig,
  createCheckout,
  createPortal,
  hasLivePlan,
  hasManagedSubscription,
  manageableSpaceIds,
  reviewTeamSeats,
  spaceSeatSummary,
  subjectBilling,
  walletBalances,
  type SubjectBilling,
} from "@in/server/modules/billing/service"
import { InMemoryRateLimiter } from "@in/server/modules/oauth/rateLimiter"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import type { HandlerContext } from "@in/server/realtime/types"
import type {
  BillingAccount,
  BillingSubscription,
  CreateBillingCheckoutInput,
  CreateBillingCheckoutResult,
  CreateBillingPortalInput,
  CreateBillingPortalResult,
  GetBillingInput,
  GetBillingResult,
} from "@inline-chat/protocol/core"

const billingLimiter = new InMemoryRateLimiter({ capacity: 10_000 })

const limit = (context: HandlerContext, kind: string, max: number) => {
  const rate = billingLimiter.consume({ key: `billing-${kind}:${context.userId}`, nowMs: Date.now(), rule: { max, windowMs: 60_000 } })
  if (!rate.allowed) throw RealtimeRpcError.RateLimit()
}

const toRpcError = (error: unknown): unknown => {
  if (!(error instanceof BillingError)) return error
  switch (error.code) {
    case "not_space_admin":
      return RealtimeRpcError.SpaceAdminRequired()
    case "checkout_failed":
      return RealtimeRpcError.ServiceUnavailable(5)
    default:
      return RealtimeRpcError.BadRequestWithReason(error.code)
  }
}

const spaceIdOf = (value: bigint | undefined) => {
  if (value === undefined) return undefined
  const spaceId = Number(value)
  if (!Number.isSafeInteger(spaceId) || spaceId <= 0) throw RealtimeRpcError.SpaceIdInvalid()
  return spaceId
}

const encodeSubscription = (subscription: DbBillingSubscription, viewerUserId: number): BillingSubscription => ({
  plan: subscription.plan,
  interval: subscription.interval,
  funding: subscription.funding,
  status: subscription.status,
  seats: subscription.seats,
  paidThrough: subscription.paidThrough ? BigInt(Math.floor(subscription.paidThrough.getTime() / 1000)) : undefined,
  cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  canManage: subscription.funding === "stripe" && !!subscription.stripeSubscriptionId
    && subscription.livemode === checkoutConfig()?.live && subscription.payerUserId === viewerUserId,
})

const encodeAccount = (billing: SubjectBilling, viewerUserId: number, spaceId?: number): BillingAccount => {
  // Show credit only when some balance remains; a top-up fully spent on a plan nets to zero.
  const usd = billing.wallet.usd ? billing.wallet.usd : undefined
  const btc = billing.wallet.btc ? billing.wallet.btc : undefined
  return {
    spaceId: spaceId !== undefined ? BigInt(spaceId) : undefined,
    isPro: billing.isPro,
    subscription: billing.subscription ? encodeSubscription(billing.subscription, viewerUserId) : undefined,
    wallet: usd !== undefined || btc !== undefined
      ? {
          usdCents: usd !== undefined ? BigInt(usd) : undefined,
          btcSats: btc !== undefined ? BigInt(btc) : undefined,
        }
      : undefined,
  }
}

export async function getBillingHandler(_input: GetBillingInput, context: HandlerContext): Promise<GetBillingResult> {
  limit(context, "get", 60)
  if (context.isBot) throw RealtimeRpcError.BadRequestWithReason("billing_unavailable")
  const open = await billingOpenFor(context.userId)
  if (!open && !(await hasManagedSubscription(context.userId)) && !(await hasLivePlan(context.userId))) throw RealtimeRpcError.BadRequestWithReason("billing_unavailable")
  const spaceIds = await manageableSpaceIds(context.userId)
  return {
    me: encodeAccount(await subjectBilling({ userId: context.userId }), context.userId),
    spaces: (await Promise.all(spaceIds.map(async (spaceId): Promise<BillingAccount | null> => {
      const summary = await spaceSeatSummary(spaceId, context.userId, open)
      if (!summary) return null
      const wallet = summary.admin ? await walletBalances({ spaceId }) : {}
      return {
        ...encodeAccount({ subscription: summary.sub, isPro: summary.isPro, wallet }, context.userId, spaceId),
        billableMembers: summary.billableMembers,
        seatReview: summary.seatReview,
      }
    }))).filter((account): account is BillingAccount => account !== null),
    plans: (open ? availablePlans() : []).map((plan) => ({
      code: plan.code,
      plan: plan.plan,
      interval: plan.interval,
      forSpace: plan.subject === "space",
      usdCents: BigInt(plan.usdCents),
      perSeat: plan.perSeat,
    })),
  }
}

export async function createBillingCheckoutHandler(
  input: CreateBillingCheckoutInput,
  context: HandlerContext,
): Promise<CreateBillingCheckoutResult> {
  limit(context, "checkout", 10)
  if (context.isBot) throw RealtimeRpcError.BadRequestWithReason("billing_unavailable")
  try {
    const spaceId = spaceIdOf(input.spaceId)
    const { url } = await createCheckout({ userId: context.userId, planCode: input.plan, ...(spaceId ? { spaceId } : {}) })
    return { url }
  } catch (error) {
    throw toRpcError(error)
  }
}

export async function createBillingPortalHandler(
  input: CreateBillingPortalInput,
  context: HandlerContext,
): Promise<CreateBillingPortalResult> {
  limit(context, "portal", 10)
  if (context.isBot) throw RealtimeRpcError.BadRequestWithReason("billing_unavailable")
  try {
    const spaceId = spaceIdOf(input.spaceId)
    if (input.seatReviewKey !== undefined) {
      if (!spaceId) throw new BillingError("seat_review_changed")
      return await reviewTeamSeats(context.userId, spaceId, input.seatReviewKey)
    }
    return await createPortal({ userId: context.userId, ...(spaceId ? { spaceId } : {}) })
  } catch (error) {
    throw toRpcError(error)
  }
}
