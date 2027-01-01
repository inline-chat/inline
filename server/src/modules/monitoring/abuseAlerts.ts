import { isIP } from "node:net"
import { isProd } from "@in/server/env"
import { sendInlineOnlyBotEvent } from "@in/server/modules/bot-events"
import { Log } from "@in/server/utils/log"
import { abuseSignalSettings, REPEAT_ALERT_AFTER, type AbuseSignal } from "./abuseAlerts.config"
import { ErrorBurstDetector } from "./errorBurstAlerts"
import { createTelegramAlertSender } from "./telegramAlerts"

/**
 * Tells the team when someone is misusing the server, at the places that otherwise refuse or
 * allow it silently. It only reports: nothing here blocks a request. What alerts, and when, is
 * in `abuseAlerts.config.ts`.
 */
const MINUTE = 60_000
const MAX_TRACKED = 2_000
const REFUSED_STATUSES = new Set([401, 403, 420, 429])

export type AbuseSource = {
  userId?: number | undefined
  ip?: string | undefined
  /** What was hit, such as a limit's name. Counted apart. Never pass a contact or a secret. */
  what?: string | undefined
  /** A fingerprint; the same one counts once per window. */
  distinct?: string | undefined
  /** How much this adds. One, unless the alert counts dollars. */
  amount?: number | undefined
}

type AbuseAlert = { signal: AbuseSignal; userId: number | undefined; text: string; summary: string }

/** One home or server usually owns a whole IPv6 /64, so counting single addresses would miss it. */
export const ipNetwork = (ip: string): string => {
  const address = ip.toLowerCase().split("%", 1)[0]!.replace(/^::ffff:(?=\d+\.)/, "")
  if (isIP(address) !== 6) return address
  const [head = "", tail] = address.split("::")
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const zeros = tail === undefined ? [] : Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0")
  return `${[...left, ...zeros, ...right].slice(0, 4).map((part) => part.replace(/^0+(?=.)/, "")).join(":")}::/64`
}

export const makeAbuseMonitor = (options: { alert: (alert: AbuseAlert) => void; now?: () => number }) => {
  const now = options.now ?? Date.now
  const detectors = new Map<AbuseSignal, ErrorBurstDetector>()
  const seen = new Map<string, number>()

  const isRepeat = (key: string, windowMs: number, nowMs: number): boolean => {
    const at = seen.get(key)
    if (at !== undefined && nowMs - at < windowMs) return true
    seen.delete(key)
    if (seen.size >= MAX_TRACKED) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.set(key, nowMs)
    return false
  }

  return (signal: AbuseSignal, source: AbuseSource = {}): void => {
    const settings = abuseSignalSettings(signal)
    if (settings.off) return
    const nowMs = now()
    const everyone = settings.per === "everyone"
    const who = source.userId ? `user ${source.userId}` : source.ip ? ipNetwork(source.ip) : undefined
    const key = everyone ? "everyone" : `${who ?? "unknown"}|${source.what ?? ""}`
    if (source.distinct && isRepeat(`${signal}|${key}|${source.distinct}`, settings.within, nowMs)) return

    let detector = detectors.get(signal)
    if (!detector) {
      detector = new ErrorBurstDetector({
        windowMs: settings.within, threshold: settings.alertAt, cooldownMs: REPEAT_ALERT_AFTER, maxKeys: MAX_TRACKED,
      })
      detectors.set(signal, detector)
    }
    const burst = detector.record(key, nowMs, source.amount)
    if (!burst) return

    const amount = (value: number) => settings.unit === "usd" ? `$${value.toFixed(2)}` : String(value)
    const last = everyone ? "last " : ""
    const summary = `Possible abuse, ${settings.title}: ${amount(burst.count)} in ${Math.round(settings.within / MINUTE)} min` +
      (burst.repeat ? `, ${amount(burst.totalSinceAlert)} since the last alert` : "")
    options.alert({
      signal,
      userId: source.userId,
      summary,
      text: [
        summary,
        ...(who ? [`${last}from: ${who}`] : []),
        ...(source.what ? [`${last}call: ${source.what}`] : []),
        settings.next,
      ].join("\n"),
    })
  }
}

const log = new Log("monitoring.abuseAlerts")
let telegram: ((message: string) => Promise<void>) | undefined

const deliver = ({ signal, userId, text, summary }: AbuseAlert): void => {
  if (!isProd) return
  // Sentry keeps this line, so the alert survives when the chat can't be reached.
  log.warn("Possible abuse", { signal, summary, ...(userId ? { userId } : {}) })
  sendInlineOnlyBotEvent(text)
  if (process.env["TELEGRAM_ALERTS_CHAT_ID"]) {
    telegram ??= createTelegramAlertSender()
    // Addresses and user ids stay in Inline.
    void telegram(`${summary}\nDetails are in the Inline alerts chat.`).catch(() => {})
  }
}

const record = makeAbuseMonitor({ alert: deliver })

/** Never throws and never waits, so it is safe on any request path. */
export const recordAbuseSignal = (signal: AbuseSignal, source?: AbuseSource): void => {
  try {
    record(signal, source)
  } catch {
    // Reporting must never change the request it reports on.
  }
}

/** Sees every HTTP answer, so a refused admin sign-in counts whatever the reason, malformed ones too. */
export const recordRefusedResponse = (path: string, status: number, ip: string | undefined): void => {
  if (path.startsWith("/admin/auth/") && status >= 400 && status < 500) recordAbuseSignal("adminSignIn", { ip })
  if (REFUSED_STATUSES.has(status)) recordAbuseSignal("refusedRequests", { ip })
}

/** A signed-out or removed account keeps sending its old token; only unknown tokens are guesses. */
export const recordInvalidToken = (
  details: { failure: string; credentialFingerprint?: string | undefined } | undefined,
  ip: string | undefined,
): void => {
  if (details?.failure !== "invalid_auth" && details?.failure !== "user_id_mismatch") return
  recordAbuseSignal("tokenGuessing", { ip, distinct: details.credentialFingerprint })
}

/** Reads a limiter key such as `translate:42` or `oauth:endpoint:register:1.2.3.4`. */
export const limitSource = (key: string): AbuseSource => {
  const parts = key.split(":")
  const callerAt = parts.findIndex((part) => !/^[a-z][a-z-]*$/.test(part))
  if (callerAt === -1) return { what: key }
  // Only a plain user id or an address is shown; the rest can be a hashed contact.
  const caller = parts.slice(callerAt).join(":")
  return {
    what: parts.slice(0, callerAt).join(":"),
    ip: isIP(caller) ? caller : undefined,
    userId: /^\d+$/.test(caller) ? Number(caller) : undefined,
  }
}

export const recordLimitHit = (key: string): void => recordAbuseSignal("limitHit", limitSource(key))
