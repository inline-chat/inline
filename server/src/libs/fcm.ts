import { createSign } from "node:crypto"
import { FCM_SERVICE_ACCOUNT, isTest } from "@in/server/env"
import { Log } from "@in/server/utils/log"

/**
 * Firebase Cloud Messaging, HTTP v1: a signed request for an access token that is good for an hour,
 * then one request per push. https://firebase.google.com/docs/cloud-messaging/send/v1-api
 */
export type FcmMessage = {
  /** Firebase installation ID: one install of the app on one phone. */
  fid: string
  /** Every value must be a string. Keys and values together may take 4,096 bytes. */
  data: Record<string, string>
  android: {
    /** `HIGH` wakes a sleeping phone, and only for something the person gets to see. */
    priority: "HIGH" | "NORMAL"
    /** Seconds, as in "86400s". */
    ttl: string
  }
}

export type FcmResult =
  | { status: "sent" }
  /** The app is gone from the phone. It won't work again. */
  | { status: "gone"; reason: string }
  | { status: "failed"; reason: string; httpStatus?: number }

type ServiceAccount = { projectId: string; clientEmail: string; privateKey: string; tokenUri: string }

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
const REQUEST_TIMEOUT_MS = 10_000
/** Google asks to wait at least this long after an overload that names no time, and a minute after too many requests. */
const DEFAULT_RETRY_MS = 10_000
const DEFAULT_QUOTA_RETRY_MS = 60_000
/** For all attempts together. A push that is later than this is better missed: a restarting server waits for these. */
const LONGEST_MS = 20_000
const ATTEMPTS = 3

/** The key file as Google gives it, as JSON or as base64 of that. */
export const parseServiceAccount = (raw: string | undefined): ServiceAccount | undefined => {
  const text = raw?.trim()
  if (!text) return undefined
  const json: unknown = JSON.parse(text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8"))
  if (typeof json !== "object" || json === null) return undefined
  const { project_id, client_email, private_key, token_uri } = json as Record<string, unknown>
  if (typeof project_id !== "string" || typeof client_email !== "string" || typeof private_key !== "string") return undefined
  return {
    projectId: project_id,
    clientEmail: client_email,
    privateKey: private_key.replace(/\\n/g, "\n"),
    tokenUri: typeof token_uri === "string" ? token_uri : "https://oauth2.googleapis.com/token",
  }
}

type FcmErrorBody = {
  error?: {
    status?: string
    details?: { "@type"?: string; errorCode?: string; fieldViolations?: { field?: string }[] }[]
  }
}

/**
 * What the answer says about the phone. Anything about our key, our project or Google's load is never the phone's fault:
 * SENDER_ID_MISMATCH means that we send with the key of another project than the app was built for.
 */
export const classifyFcmFailure = (httpStatus: number, body: FcmErrorBody | undefined): FcmResult => {
  const details = body?.error?.details ?? []
  const reason = details.find((detail) => detail.errorCode)?.errorCode ?? body?.error?.status ?? `HTTP_${httpStatus}`
  if (reason === "UNREGISTERED") return { status: "gone", reason }
  // The same code stands for any wrong field. Only a wrong ID says so by its name.
  const wrong = details.flatMap((detail) => detail.fieldViolations ?? []).map((violation) => violation.field)
  if (reason === "INVALID_ARGUMENT" && wrong.length > 0 && wrong.every((field) => field === "message.fid" || field === "message.token")) {
    return { status: "gone", reason }
  }
  return { status: "failed", reason, httpStatus }
}

const encodePart = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")

export class FcmClient {
  private access: { token: string; until: number } | undefined
  private asking: Promise<string> | undefined

  constructor(
    private readonly account: ServiceAccount,
    private readonly options: {
      origin?: string
      now?: () => number
      sleep?: (ms: number) => Promise<void>
    } = {},
  ) {}

  /** Never throws: a push that can't be sent is an answer like any other. */
  async send(message: FcmMessage): Promise<FcmResult> {
    let last: FcmResult = { status: "failed", reason: "NOT_TRIED" }
    const until = this.now() + LONGEST_MS
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let retryAfterMs: number | undefined
      try {
        const token = await this.accessToken()
        const response = await fetch(
          `${this.options.origin ?? "https://fcm.googleapis.com"}/v1/projects/${this.account.projectId}/messages:send`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ message }),
            signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, until - this.now()))),
          },
        )
        if (response.ok) {
          await response.body?.cancel()
          return { status: "sent" }
        }
        last = classifyFcmFailure(response.status, (await response.json().catch(() => undefined)) as FcmErrorBody | undefined)
        if (last.status === "gone") return last
        if (response.status === 401) {
          // The key was changed, or our clock is off. A new access token shows which.
          if (this.access?.token === token) this.access = undefined
          retryAfterMs = 0
        } else if (response.status === 429 || response.status >= 500) {
          retryAfterMs = retryDelay(response.headers.get("retry-after"), this.now()) ??
            (response.status === 429 ? DEFAULT_QUOTA_RETRY_MS : DEFAULT_RETRY_MS * attempt)
        } else {
          return last
        }
      } catch (error) {
        last = { status: "failed", reason: error instanceof FcmAccessError ? error.message : "NETWORK" }
        if (error instanceof FcmAccessError && !error.passing) return last
        retryAfterMs = 1_000 * attempt
      }
      // Spread out, so that what failed together isn't tried again together.
      const wait = retryAfterMs * (1 + Math.random() * 0.2)
      if (attempt === ATTEMPTS || this.now() + wait >= until) return last
      if (wait > 0) await this.sleep(wait)
    }
    return last
  }

  /** One request for all pushes that need it at the same moment. */
  private accessToken(): Promise<string> {
    if (this.access && this.now() < this.access.until) return Promise.resolve(this.access.token)
    this.asking ??= this.requestAccessToken().finally(() => {
      this.asking = undefined
    })
    return this.asking
  }

  private async requestAccessToken(): Promise<string> {
    const issued = Math.floor(this.now() / 1_000)
    const unsigned = `${encodePart({ alg: "RS256", typ: "JWT" })}.${encodePart({
      iss: this.account.clientEmail,
      scope: SCOPE,
      aud: this.account.tokenUri,
      iat: issued,
      exp: issued + 3_600,
    })}`
    const signature = createSign("RSA-SHA256").update(unsigned).sign(this.account.privateKey, "base64url")
    const response = await fetch(this.account.tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${signature}`,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const body = (await response.json().catch(() => undefined)) as
      | { access_token?: string; expires_in?: number; error?: string }
      | undefined
    if (!response.ok || !body?.access_token) {
      throw new FcmAccessError(`ACCESS_${body?.error ?? response.status}`, response.status === 429 || response.status >= 500)
    }
    this.access = { token: body.access_token, until: this.now() + ((body.expires_in ?? 3_600) - 300) * 1_000 }
    return body.access_token
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private sleep(ms: number): Promise<void> {
    return this.options.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms))
  }
}

class FcmAccessError extends Error {
  constructor(
    message: string,
    readonly passing: boolean,
  ) {
    super(message)
  }
}

/** Seconds, or a date. */
const retryDelay = (header: string | null, now: number): number | undefined => {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000)
  const date = Date.parse(header)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

let client: FcmClient | null | undefined

/** Undefined when this server has no key for Google's push service. */
export const getFcmClient = (): FcmClient | undefined => {
  if (isTest) return undefined
  if (client === undefined) {
    client = null
    try {
      const account = parseServiceAccount(FCM_SERVICE_ACCOUNT)
      if (account) client = new FcmClient(account)
      else if (FCM_SERVICE_ACCOUNT) Log.shared.error("FCM_SERVICE_ACCOUNT isn't a service account key")
    } catch {
      // The reason could quote the key.
      Log.shared.error("FCM_SERVICE_ACCOUNT can't be read")
    }
  }
  return client ?? undefined
}
