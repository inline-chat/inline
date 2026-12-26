/** Thin client for the shared checkout service (see the checkout repo README). */

export interface CheckoutConfig {
  readonly baseUrl: string
  readonly appId: string
  readonly live: boolean
  readonly apiToken: string
  readonly webhookSecret: string
  /** Plan codes the service has configured for Inline; clients only see these. */
  readonly plans: readonly string[]
  /** Only opt a live seller in after its relay and portal are ready. */
  readonly annualSeatReviews?: boolean
}

export const loadCheckoutConfig = (env: Record<string, string | undefined> = process.env): CheckoutConfig | null => {
  const {
    INLINE_CHECKOUT_BASE_URL: baseUrl,
    INLINE_CHECKOUT_APP_ID: appId,
    INLINE_CHECKOUT_MODE: mode,
    INLINE_CHECKOUT_API_TOKEN: apiToken,
    INLINE_CHECKOUT_WEBHOOK_SECRET: webhookSecret,
    INLINE_CHECKOUT_PLANS: plans,
  } = env
  if (!baseUrl || !appId || !apiToken || !webhookSecret) return null
  if (mode !== "test" && mode !== "live") throw new Error("INLINE_CHECKOUT_MODE must be test or live")
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    appId,
    live: mode === "live",
    annualSeatReviews: mode === "test" || env["INLINE_CHECKOUT_ANNUAL_SEATS"] === "true",
    apiToken,
    webhookSecret,
    plans: (plans ?? env["INLINE_CHECKOUT_PLAN"] ?? "").split(",").map((code) => code.trim()).filter(Boolean),
  }
}

let cachedConfig: CheckoutConfig | null | undefined
export const checkoutConfig = (): CheckoutConfig | null => {
  if (cachedConfig === undefined) cachedConfig = loadCheckoutConfig()
  return cachedConfig
}
/** Tests only. */
export const setCheckoutConfigForTests = (config: CheckoutConfig | null | undefined) => {
  cachedConfig = config
}

export interface CheckoutSessionInfo {
  readonly id: string
  readonly url: string | null
  readonly status: string | null
  readonly paymentStatus: string | null
  readonly subscriptionId: string | null
  readonly paymentIntentId: string | null
  readonly orderId?: string
  readonly plan?: string
}

export interface CheckoutInvoice {
  readonly id: string
  readonly reason: string
  readonly status: string
  readonly periodStart: number
  readonly periodEnd: number
  readonly quantity: number
  readonly previousQuantity: number | null
  readonly paidAt: number | null
  readonly paymentIntentId: string | null
  readonly attempted?: boolean
  readonly retryAvailable?: boolean
}

export interface CheckoutSubscriptionInfo {
  readonly currentPeriodStart?: number | null
  readonly pendingUpdate?: { expiresAt: number; quantity: number | null } | null
  readonly latestInvoice?: CheckoutInvoice | null
  readonly id: string
  readonly status: string
  readonly cancelAtPeriodEnd: boolean
  readonly currentPeriodEnd: number | null
  readonly quantity: number | null
  readonly orderId?: string
  readonly plan?: string
}

export class CheckoutServiceError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`checkout service ${status} ${code}`)
  }
}

const request = async <T>(config: CheckoutConfig, method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
  const response = await fetch(`${config.baseUrl}/v1/apps/${config.appId}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.apiToken}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(path.endsWith("/seat-review") ? 20_000 : 10_000),
  })
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null
  if (!response.ok || !payload) throw new CheckoutServiceError(response.status, payload?.error ?? "invalid_response")
  return payload
}

export const checkoutService = {
  createSession: (config: CheckoutConfig, input: { orderId: string; plan: string; quantity: number; customerEmail?: string }) =>
    request<CheckoutSessionInfo>(config, "POST", "/sessions", input),
  expireSession: (config: CheckoutConfig, id: string) =>
    request<CheckoutSessionInfo>(config, "POST", `/sessions/${encodeURIComponent(id)}/expire`),
  getSession: (config: CheckoutConfig, id: string) =>
    request<CheckoutSessionInfo>(config, "GET", `/sessions/${encodeURIComponent(id)}`),
  getSubscription: (config: CheckoutConfig, id: string) =>
    request<CheckoutSubscriptionInfo>(config, "GET", `/subscriptions/${encodeURIComponent(id)}`),
  setSubscriptionQuantity: (config: CheckoutConfig, id: string, quantity: number) =>
    request<CheckoutSubscriptionInfo>(config, "POST", `/subscriptions/${encodeURIComponent(id)}`, { quantity }),
  stopEmptyRenewal: (config: CheckoutConfig, id: string, input: {
    orderId: string; plan: string; periodEnd: number; paid: number
  }) => request<CheckoutSubscriptionInfo>(config, "POST", `/subscriptions/${encodeURIComponent(id)}/empty-team`, input),
  /** Sets what an annual plan renews at. Never bills now, and never more than the seats already paid for. */
  setRenewalSeats: (config: CheckoutConfig, id: string, input: {
    orderId: string; plan: string; periodEnd: number; paid: number; target: number
  }) => request<CheckoutSubscriptionInfo>(config, "POST", `/subscriptions/${encodeURIComponent(id)}/renewal-seats`, input),
  /** Ends the subscription at Stripe now, with no refund or final bill. Safe to repeat. */
  cancelSubscription: (config: CheckoutConfig, id: string, input: { orderId: string; plan: string }) =>
    request<CheckoutSubscriptionInfo>(config, "POST", `/subscriptions/${encodeURIComponent(id)}/cancel`, input),
  seatReview: (config: CheckoutConfig, id: string, input: {
    orderId: string; plan: string; reviewKey: string; paid: number; target: number; periodEnd: number; invoiceId?: string
  }) => request<{ url: string; target: number; invoiceId?: string }>(
    config, "POST", `/subscriptions/${encodeURIComponent(id)}/seat-review`, input,
  ),
  createPortal: (config: CheckoutConfig, id: string) =>
    request<{ url: string }>(config, "POST", `/subscriptions/${encodeURIComponent(id)}/portal`),
}
