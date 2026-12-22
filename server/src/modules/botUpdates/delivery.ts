import { BotUpdatesModel, botWebhookWork, type WebhookDeliveryClaim } from "@in/server/db/models/botUpdates"
import { isTest } from "@in/server/env"
import { IdleBackoff } from "@in/server/utils/idleBackoff"
import { Log } from "@in/server/utils/log"
import { resolveWebhookUrl } from "./webhookSecurity"
import { AsyncResource } from "node:async_hooks"
import { request as httpsRequest, type RequestOptions } from "node:https"
import type { ClientRequest, IncomingMessage } from "node:http"
import { isIP } from "node:net"

const log = new Log("botUpdates.delivery")
const requestTimeoutMs = 10_000
const workerPollIntervalMs = 2_500
const claimBatchSize = 25
/** Room for several bots with a full batch each on slow endpoints. */
const defaultMaxInFlight = 100

export const webhookRetryDelayMs = (attempt: number): number => {
  const schedule = [10_000, 30_000, 120_000, 600_000, 1_800_000]
  const base = schedule[Math.max(0, attempt - 1)] ?? Math.min(3_600_000, 1_800_000 * 2 ** Math.min(6, attempt - 5))
  return base + Math.floor(base * Math.random() * 0.2)
}

const retryAfterMs = (status: number, header: string | string[] | undefined): number | undefined => {
  if (status !== 429 && status !== 503) return undefined
  const seconds = Number(Array.isArray(header) ? header[0] : header)
  if (!Number.isFinite(seconds) || seconds < 1) return undefined
  return Math.min(3_600_000, Math.floor(seconds * 1_000))
}

export type BotWebhookTransport = (input: {
  rawUrl: string
  body: string
  headers: Record<string, string>
  beforeConnect: () => Promise<boolean>
}) => Promise<{ status: number; retryAfter?: string | string[] } | undefined>

export function makeBotWebhookTransport(dependencies: {
  resolve?: typeof resolveWebhookUrl
  request?: (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest
  timeoutMs?: number
} = {}): BotWebhookTransport {
  return async (input) => {
    const target = await (dependencies.resolve ?? resolveWebhookUrl)(input.rawUrl)
    if (!await input.beforeConnect()) return undefined
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (outcome: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        outcome()
      }
      // Bun's Node HTTPS shim does not reliably honor a custom `lookup`, so
      // connect to the validated literal address. The original hostname stays
      // in Host and SNI/certificate verification; IP literals send no SNI.
      const request = (dependencies.request ?? httpsRequest)(target.url, {
        method: "POST",
        agent: false,
        hostname: target.address,
        family: target.family,
        servername: isIP(target.url.hostname.replace(/^\[|\]$/g, "")) ? "" : target.url.hostname,
        headers: {
          ...input.headers,
          host: target.url.host,
          "content-length": Buffer.byteLength(input.body).toString(),
        },
      }, (response) => {
        // Only the status and Retry-After carry meaning; never wait on the body.
        finish(() => resolve({ status: response.statusCode ?? 0, retryAfter: response.headers["retry-after"] }))
        response.on("error", () => {})
        response.destroy()
      })
      // One absolute deadline covers connect, TLS and response headers.
      const deadline = setTimeout(() => {
        request.destroy()
        finish(() => reject(new Error("Webhook request timed out")))
      }, dependencies.timeoutMs ?? requestTimeoutMs)
      request.on("error", (error) => finish(() => reject(error)))
      request.on("close", () => finish(() => reject(new Error("Webhook connection closed before a response"))))
      request.end(input.body)
    })
  }
}

const postPinned = makeBotWebhookTransport()

async function deliver(claim: Awaited<ReturnType<typeof BotUpdatesModel.claimWebhookDeliveries>>[number], transport: BotWebhookTransport) {
  const url = claim.stream.webhookUrl
  if (!url) return
  try {
    if (!(await BotUpdatesModel.canBotAccessUpdate(claim.stream.botUserId, claim.update))) {
      await BotUpdatesModel.discardWebhookDelivery(claim)
      log.warn("Discarded Bot webhook update after access loss", {
        botUserId: claim.stream.botUserId,
        updateId: claim.update.update_id,
      })
      return
    }
    const body = JSON.stringify(claim.update)
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "InlineBotWebhook/1.0",
      "x-inline-update-id": String(claim.update.update_id),
      "x-inline-attempt": String(claim.attemptCount + 1),
    }
    const secret = BotUpdatesModel.decryptWebhookSecret(claim.stream)
    if (secret) headers["x-inline-bot-api-secret-token"] = secret
    const response = await transport({ rawUrl: url, body, headers, beforeConnect: async () => {
      if (!await BotUpdatesModel.isCurrentWebhookClaim(claim)) return false
      if (!await BotUpdatesModel.canBotAccessUpdate(claim.stream.botUserId, claim.update)) {
        await BotUpdatesModel.discardWebhookDelivery(claim)
        return false
      }
      // Access reads can cross replacement or lease expiry. Fence once more
      // after those reads, immediately before opening the external connection.
      return BotUpdatesModel.isCurrentWebhookClaim(claim)
    } })
    if (!response) return
    if (response.status >= 200 && response.status < 300) {
      await BotUpdatesModel.markWebhookDelivered(claim)
      return
    }
    const delay = retryAfterMs(response.status, response.retryAfter) ?? webhookRetryDelayMs(claim.attemptCount + 1)
    await BotUpdatesModel.markWebhookFailed({
      claim,
      error: `HTTP ${response.status}`,
      retryAt: new Date(Date.now() + delay),
    })
  } catch (error) {
    await BotUpdatesModel.markWebhookFailed({
      claim,
      error: error instanceof Error ? error.message : String(error),
      retryAt: new Date(Date.now() + webhookRetryDelayMs(claim.attemptCount + 1)),
    })
  }
}

const cleanupBotUpdates = async (): Promise<void> => {
  await Promise.all([
    BotUpdatesModel.cleanupBotUpdateRows(),
    BotUpdatesModel.cleanupBotMessageRoutes(),
  ])
}

/** One claimed batch, awaited to the end. The worker below does not wait for its deliveries. */
export async function runBotWebhookDeliveryOnce(
  limit = claimBatchSize,
  transport: BotWebhookTransport = postPinned,
): Promise<number> {
  await cleanupBotUpdates()
  const claims = await BotUpdatesModel.claimWebhookDeliveries(limit)
  await Promise.all(claims.map((claim) => deliver(claim, transport)))
  return claims.length
}

export type BotWebhookDeliveryWorkerOptions = {
  readonly claim?:
    | ((limit: number, busyBotUserIds: number[]) => Promise<WebhookDeliveryClaim[]>)
    | undefined
  readonly cleanup?:
    | (() => Promise<void>)
    | undefined
  readonly clearIntervalFn?:
    | typeof clearInterval
    | undefined
  readonly deliver?:
    | ((claim: WebhookDeliveryClaim) => Promise<void>)
    | undefined
  readonly maximumIdleIntervalMs?: number | undefined
  readonly maxInFlight?: number | undefined
  /** Subscribes to in-process "a webhook bot has an update" wakes; returns the unsubscribe. */
  readonly onWork?:
    | ((listener: () => void) => () => void)
    | undefined
  readonly pollIntervalMs?: number | undefined
  readonly setIntervalFn?:
    | typeof setInterval
    | undefined
}

export class BotWebhookDeliveryWorker {
  private readonly clearIntervalFn:
    typeof clearInterval
  private readonly pollIntervalMs: number
  private readonly backoff: IdleBackoff
  private readonly onWork:
    (listener: () => void) => () => void
  private readonly claim:
    (limit: number, busyBotUserIds: number[]) => Promise<WebhookDeliveryClaim[]>
  private readonly cleanup:
    () => Promise<void>
  private readonly deliver:
    (claim: WebhookDeliveryClaim) => Promise<void>
  private readonly maxInFlight: number
  private readonly setIntervalFn:
    typeof setInterval
  private inFlight:
    | Promise<void>
    | undefined
  private interval:
    | ReturnType<typeof setInterval>
    | undefined
  private unsubscribeWork:
    | (() => void)
    | undefined
  /** Running deliveries and the bot each belongs to. */
  private readonly deliveries = new Map<Promise<void>, number>()
  private lastCleanupAt: number | undefined
  private pollAgain = false
  private stopping = false

  constructor(
    options:
      BotWebhookDeliveryWorkerOptions = {},
  ) {
    this.clearIntervalFn =
      options.clearIntervalFn ??
      clearInterval
    this.pollIntervalMs = Math.max(
      100,
      options.pollIntervalMs ??
        workerPollIntervalMs,
    )
    this.backoff = IdleBackoff.forInterval(
      this.pollIntervalMs,
      options.maximumIdleIntervalMs,
    )
    this.onWork =
      options.onWork ??
      botWebhookWork.onWake
    this.claim =
      options.claim ??
      BotUpdatesModel.claimWebhookDeliveries
    this.cleanup =
      options.cleanup ??
      cleanupBotUpdates
    this.deliver =
      options.deliver ??
      ((claim) => deliver(claim, postPinned))
    this.maxInFlight =
      options.maxInFlight ??
      defaultMaxInFlight
    this.setIntervalFn =
      options.setIntervalFn ??
      setInterval
  }

  start(): boolean {
    if (this.interval !== undefined) {
      return false
    }

    this.stopping = false
    // Updates from other processes and due retries have no wake, so the timer
    // keeps polling; idle backoff only skips ticks before the next due poll.
    this.interval = this.setIntervalFn(
      () => {
        if (
          this.inFlight === undefined &&
          this.backoff.due()
        ) {
          void this.pollOnce()
        }
      },
      this.pollIntervalMs,
    )
    // A wake runs inside the request that queued the update; bound, the polls it
    // starts do not carry that request's query tags.
    this.unsubscribeWork ??=
      this.onWork(AsyncResource.bind(() => this.wake()))
    void this.pollOnce()
    return true
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.interval !== undefined) {
      this.clearIntervalFn(this.interval)
      this.interval = undefined
    }
    this.unsubscribeWork?.()
    this.unsubscribeWork = undefined
    await this.inFlight
    await Promise.all(this.deliveries.keys())
  }

  /** A webhook update was appended in this process, or a bot can take its next batch: poll now. */
  wake(): void {
    this.backoff.reset()
    // A poll that is already running may have read the queue before this update was in it.
    if (this.inFlight !== undefined) {
      this.pollAgain = true
      return
    }
    void this.pollOnce()
  }

  /** Base intervals between polls; exposed for diagnostics and tests. */
  get idleMultiplier(): number {
    return this.backoff.multiplier
  }

  pollOnce(): Promise<void> {
    if (this.stopping) {
      return Promise.resolve()
    }
    if (this.inFlight !== undefined) {
      return this.inFlight
    }

    let work: Promise<void>
    work = this.drainOnce().finally(() => {
      if (this.inFlight === work) {
        this.inFlight = undefined
      }
      if (this.pollAgain) {
        this.pollAgain = false
        void this.pollOnce()
      }
    })
    this.inFlight = work
    return work
  }

  private async drainOnce(): Promise<void> {
    try {
      const limit = Math.min(claimBatchSize, this.maxInFlight - this.deliveries.size)
      // At the limit, the next bot to finish wakes the worker.
      if (limit > 0) {
        const claims = await this.claim(limit, [...new Set(this.deliveries.values())])
        for (const claim of claims) this.startDelivery(claim)
        this.backoff.observe(claims.length > 0)
        // A full batch can be one busy bot's; others may still be waiting behind it.
        if (claims.length === limit) this.pollAgain = true
      }
      await this.cleanupIfDue()
    } catch (error) {
      this.backoff.observe(false)
      log.error(
        "Bot webhook delivery tick failed",
        { error },
      )
    }
  }

  /** Not awaited by the poll, so a slow endpoint delays only its own bot. */
  private startDelivery(claim: WebhookDeliveryClaim): void {
    const botUserId = claim.stream.botUserId
    const delivery: Promise<void> = this.deliver(claim)
      .catch((error) => {
        log.error("Bot webhook delivery failed", { error, botUserId })
      })
      .finally(() => {
        this.deliveries.delete(delivery)
        if (![...this.deliveries.values()].includes(botUserId)) this.wake()
      })
    this.deliveries.set(delivery, botUserId)
  }

  /** Wakes can poll many times a second; cleanup keeps the timer's pace. */
  private async cleanupIfDue(): Promise<void> {
    const now = Date.now()
    if (this.lastCleanupAt !== undefined && now - this.lastCleanupAt < this.pollIntervalMs) return
    this.lastCleanupAt = now
    await this.cleanup()
  }
}

let worker:
  | BotWebhookDeliveryWorker
  | undefined

export function startBotWebhookDeliveryWorker():
  | BotWebhookDeliveryWorker
  | null {
  if (isTest) {
    return null
  }
  worker ??=
    new BotWebhookDeliveryWorker()
  worker.start()
  return worker
}

export async function stopBotWebhookDeliveryWorker(
  ownedWorker:
    | BotWebhookDeliveryWorker
    | null = worker ?? null,
): Promise<void> {
  if (ownedWorker === null) {
    return
  }
  await ownedWorker.stop()
  if (worker === ownedWorker) {
    worker = undefined
  }
}
