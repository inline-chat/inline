import { Log, type LogLevel } from "@inline/log"
import { ConnectionError_Reason } from "@inline-chat/protocol/core"
import { AsyncChannel } from "../../utils/async-channel"
import type { ProtocolClient } from "../client/protocol-client"
import type { ClientEvent } from "../types"

export type ConnectionManagerState =
  | "stopped"
  | "waitingForConstraints"
  | "connectingTransport"
  | "authenticating"
  | "open"
  | "backoff"
  | "backgroundSuspended"

export type ConnectionConstraints = Readonly<{
  authAvailable: boolean
  networkAvailable: boolean
  appActive: boolean
  userWantsConnection: boolean
}>

export type ConnectionManagerOptions = {
  session: ProtocolClient
  logger?: Log
  logLevel?: LogLevel
  authTimeoutMs?: number
  backgroundGraceMs?: number
  wakeProbeTimeoutMs?: number
  backoffDelayMs?: (attempt: number) => number
  /** Probe an open connection when the app returns after at least this long away. */
  returnProbeAfterMs?: number
  /** How long the return probe waits for its pong. */
  returnProbeTimeoutMs?: number
  /** Between attempts while the browser says there is no network. */
  offlineRetryMs?: number
  /** Wall clock; tests pass a fake. */
  now?: () => number
}

/** A connection that lasted this long was a good one (the Mac's `stableOpenDuration`). */
const STABLE_OPEN_MS = 20_000

/**
 * Grows from 0.6 s to 8 s over seven attempts, then 8 to 13 s. Every delay
 * is spread by ±20 % so clients that lost the server together (a deploy, a
 * network blip) do not come back in lockstep.
 */
export const defaultBackoffDelayMs = (attempt: number, random: () => number = Math.random) => {
  if (attempt >= 8) return 8_000 + random() * 5_000
  const base = Math.min(8_000, 200 + Math.pow(attempt, 1.5) * 400)
  return base * (0.8 + random() * 0.4)
}

/**
 * The sole owner of connection attempts, authentication timeout, backoff, and
 * lifecycle constraints. Transport performs one socket attempt; ProtocolClient
 * performs one protocol handshake; neither layer retries or observes browser
 * lifecycle itself.
 */
export class ConnectionManager {
  readonly events = new AsyncChannel<ClientEvent>()

  state: ConnectionManagerState = "stopped"

  private readonly session: ProtocolClient
  private readonly log: Log
  private readonly authTimeoutMs: number
  private backgroundGraceMs: number
  private readonly wakeProbeTimeoutMs: number
  private readonly backoffDelayMs: (attempt: number) => number
  private readonly returnProbeAfterMs: number
  private readonly returnProbeTimeoutMs: number
  private readonly offlineRetryMs: number
  private readonly now: () => number
  private inactiveSince: number | null = null
  private userWantsConnection = false
  private authAvailable = true
  private networkAvailable = true
  private appActive = true
  private backgroundGraceActive = false
  private attempt = 0
  /** Attempts it took to open the current connection, and when: one that does not last continues the backoff. */
  private attemptsAtOpen = 0
  private openedAt: number | null = null
  private generation = 0
  private lifecycleGeneration = 0
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private authTimer: ReturnType<typeof setTimeout> | null = null
  private backgroundGraceTimer: ReturnType<typeof setTimeout> | null =
    null
  private wakeProbeTimer: ReturnType<typeof setTimeout> | null = null
  private wakeProbeNonce: bigint | null = null
  private listenerStarted = false

  constructor(options: ConnectionManagerOptions) {
    this.session = options.session
    this.log =
      options.logger ??
      new Log("RealtimeV2.ConnectionManager", options.logLevel)
    this.authTimeoutMs = options.authTimeoutMs ?? 10_000
    this.backgroundGraceMs = options.backgroundGraceMs ?? 30_000
    this.wakeProbeTimeoutMs = options.wakeProbeTimeoutMs ?? 2_000
    this.backoffDelayMs =
      options.backoffDelayMs ?? ((attempt) => defaultBackoffDelayMs(attempt))
    this.returnProbeAfterMs = options.returnProbeAfterMs ?? 10_000
    this.returnProbeTimeoutMs = options.returnProbeTimeoutMs ?? 5_000
    this.offlineRetryMs = options.offlineRetryMs ?? 20_000
    this.now = options.now ?? (() => Date.now())
    this.startListener()
  }

  get constraints(): ConnectionConstraints {
    return {
      authAvailable: this.authAvailable,
      networkAvailable: this.networkAvailable,
      appActive: this.appActive,
      userWantsConnection: this.userWantsConnection,
    }
  }

  async start() {
    if (this.userWantsConnection) return
    this.userWantsConnection = true
    this.resetAttempts()
    await this.evaluateConstraints()
  }

  async stop() {
    if (
      !this.userWantsConnection &&
      this.state === "stopped"
    ) {
      return
    }
    this.userWantsConnection = false
    this.generation += 1
    this.lifecycleGeneration += 1
    this.cancelAllTimers()
    this.backgroundGraceActive = false
    this.state = "stopped"
    await this.session.stopTransport()
  }

  async setUserWantsConnection(wantsConnection: boolean) {
    if (wantsConnection) {
      await this.start()
    } else {
      await this.stop()
    }
  }

  async setAuthAvailable(available: boolean) {
    if (this.authAvailable === available) return
    this.authAvailable = available
    this.resetAttempts()
    if (!available) {
      await this.handleConstraintLoss("authentication-unavailable")
      return
    }
    await this.evaluateConstraints()
  }

  /**
   * What the browser says of the network is a hint. "Offline" can be wrong
   * (a virtual network adapter is enough), and an app that believes it stays
   * unreachable until the browser changes its mind. So an open connection is
   * asked whether it still answers, and without one the attempts go on, only
   * further apart. "Online" tries at once.
   */
  async setNetworkAvailable(available: boolean) {
    if (this.networkAvailable === available) return
    this.networkAvailable = available
    this.resetAttempts()
    if (this.state === "open") {
      this.startWakeProbe()
      return
    }
    if (available) {
      // An attempt from before may hang until its time limit.
      if (this.state === "connectingTransport" || this.state === "authenticating") await this.reconnectNow("online")
      else await this.evaluateConstraints()
      return
    }
    if (this.backoffTimer) this.armBackoff()
  }

  async setAppActive(active: boolean) {
    if (this.appActive === active) return
    this.appActive = active
    this.lifecycleGeneration += 1

    if (active) {
      const awayMs = this.inactiveSince === null ? 0 : this.now() - this.inactiveSince
      this.inactiveSince = null
      const wasOpen = this.state === "open"
      this.resetAttempts()
      this.backgroundGraceActive = false
      this.cancelBackgroundGrace()
      await this.evaluateConstraints()
      // Kept open through the grace period: a hidden tab's timers are
      // throttled, so the liveness pings may not have run. Check now rather
      // than show a stale connection as connected.
      if (wasOpen && this.state === "open" && awayMs >= this.returnProbeAfterMs) {
        this.startWakeProbe(this.returnProbeTimeoutMs)
      }
      return
    }

    this.inactiveSince = this.now()

    if (
      this.state === "open" ||
      this.state === "connectingTransport" ||
      this.state === "authenticating"
    ) {
      this.backgroundGraceActive = true
      this.scheduleBackgroundGrace(this.lifecycleGeneration)
      return
    }

    this.backgroundGraceActive = false
    await this.evaluateConstraints()
  }

  /** How long a hidden app keeps its connection. For one that is hidden already it counts from now. */
  async setBackgroundGrace(ms: number) {
    if (this.backgroundGraceMs === ms) return
    this.backgroundGraceMs = ms
    if (this.appActive) return
    this.cancelBackgroundGrace()
    this.backgroundGraceActive = this.state === "open" || this.state === "connectingTransport" || this.state === "authenticating"
    if (this.backgroundGraceActive) this.scheduleBackgroundGrace(this.lifecycleGeneration)
    else await this.evaluateConstraints()
  }

  /** The device slept. Whether the app is in front is said by `setAppActive` alone. */
  async systemDidWake() {
    const connectionWasOpen = this.state === "open"
    this.resetAttempts()
    await this.evaluateConstraints()

    if (connectionWasOpen && this.state === "open") {
      this.startWakeProbe()
    }
  }

  async reconnectNow(reason = "requested") {
    if (!this.userWantsConnection) return
    this.log.debug("connection.reconnect.forced", {
      trigger: reason,
    })
    this.generation += 1
    this.resetAttempts()
    this.cancelConnectionTimers()
    this.state = "stopped"
    await this.session.stopTransport()
    await this.evaluateConstraints()
  }

  /**
   * Replace a transport which failed while serving application traffic.
   * Unlike an explicit wake probe, a runtime failure must retain the
   * connection manager's retry history and pass through its coalesced
   * backoff. Otherwise one queued transaction can create a tight
   * open/send-fail/reconnect loop.
   */
  async reconnectAfterFailure(reason = "runtime-failure") {
    if (!this.userWantsConnection) return
    await this.scheduleReconnect(reason)
  }

  private resetAttempts() {
    this.attempt = 0
    this.attemptsAtOpen = 0
  }

  private startListener() {
    if (this.listenerStarted) return
    this.listenerStarted = true
    ;(async () => {
      for await (const event of this.session.events) {
        await this.handleSessionEvent(event)
      }
    })().catch((error) => {
      this.log.error("connection.listener.crashed", { error })
    })
  }

  private async handleSessionEvent(event: ClientEvent) {
    switch (event.type) {
      case "connecting":
        if (!this.constraintsSatisfied()) return
        if (this.state !== "connectingTransport") {
          this.state = "connectingTransport"
          await this.events.send({ type: "connecting" })
        }
        return

      case "transportConnected":
        if (
          !this.constraintsSatisfied() ||
          this.state !== "connectingTransport"
        ) {
          return
        }
        this.state = "authenticating"
        this.startAuthTimeout(this.generation)
        return

      case "open":
        if (
          !this.constraintsSatisfied() ||
          (this.state !== "authenticating" &&
            this.state !== "connectingTransport")
        ) {
          return
        }
        this.cancelAuthTimeout()
        this.attemptsAtOpen = this.attempt
        this.attempt = 0
        this.openedAt = this.now()
        this.state = "open"
        await this.events.send(event)
        return

      case "disconnected":
        if (
          this.state === "stopped" ||
          this.state === "waitingForConstraints" ||
          this.state === "backgroundSuspended"
        ) {
          return
        }
        await this.scheduleReconnect(
          event.reason ?? "transport-disconnected",
        )
        return

      case "failure":
        if (event.reason === "authentication-missing") {
          this.authAvailable = false
          await this.handleConstraintLoss(
            "authentication-missing",
          )
          await this.events.send({
            type: "authInvalidated",
            reason: "missing",
          })
          return
        }
        await this.scheduleReconnect(event.reason)
        return

      case "connectionError":
        // Only a revocation is final. The server uses UNAUTHORIZED for
        // transient failures too, and INVALID_AUTH (no session found for the
        // token) can be a passing server state: keep the credentials and
        // retry with backoff, as the Apple client does. Stopping here would
        // leave the app offline with nothing on screen saying so.
        if (event.reason !== ConnectionError_Reason.SESSION_REVOKED) {
          await this.scheduleReconnect(`server-auth-${event.reason}`)
          return
        }
        this.authAvailable = false
        await this.handleConstraintLoss(
          `server-auth-${event.reason}`,
        )
        await this.events.send({
          type: "authInvalidated",
          reason: event.reason,
        })
        return

      case "pong":
        if (event.nonce === this.wakeProbeNonce) {
          this.cancelWakeProbe()
        }
        return

      case "ack":
      case "rpcResult":
      case "rpcError":
      case "updates":
      case "authInvalidated":
        if (
          this.state !== "open" ||
          !this.constraintsSatisfied()
        ) {
          return
        }
        await this.events.send(event)
        return

      case "turn":
        await this.events.send(event)
        return
    }
  }

  private async evaluateConstraints() {
    if (!this.userWantsConnection) {
      if (this.state !== "stopped") {
        this.state = "stopped"
        this.cancelAllTimers()
        await this.session.stopTransport()
      }
      return
    }

    if (!this.authAvailable) {
      if (this.state !== "waitingForConstraints") {
        this.state = "waitingForConstraints"
        await this.events.send({ type: "connecting" })
      }
      this.generation += 1
      this.cancelConnectionTimers()
      await this.session.stopTransport()
      return
    }

    if (!this.appActive && !this.mayRunInBackground()) {
      if (this.state !== "backgroundSuspended") {
        this.state = "backgroundSuspended"
        await this.events.send({ type: "connecting" })
      }
      this.generation += 1
      this.cancelConnectionTimers()
      await this.session.stopTransport()
      return
    }

    if (
      this.state === "stopped" ||
      this.state === "waitingForConstraints" ||
      this.state === "backgroundSuspended" ||
      this.state === "backoff"
    ) {
      await this.startAttempt()
    }
  }

  private async handleConstraintLoss(reason: string) {
    this.log.debug("connection.constraint.lost", { reason })
    this.lifecycleGeneration += 1
    this.generation += 1
    this.backgroundGraceActive = false
    this.cancelAllTimers()
    if (!this.userWantsConnection) return
    if (this.state !== "waitingForConstraints") {
      this.state = "waitingForConstraints"
      await this.events.send({ type: "connecting" })
    }
    await this.session.stopTransport()
  }

  private async startAttempt() {
    if (!this.constraintsSatisfied()) {
      await this.evaluateConstraints()
      return
    }
    const generation = ++this.generation
    this.cancelConnectionTimers()
    this.state = "connectingTransport"
    await this.events.send({ type: "connecting" })
    try {
      await this.session.startTransport()
    } catch (error) {
      if (
        generation !== this.generation ||
        !this.constraintsSatisfied()
      ) {
        return
      }
      this.log.warn("connection.transport.start_failed", { error })
      await this.scheduleReconnect("transport-start-failed")
    }
  }

  private async scheduleReconnect(_reason: string) {
    if (
      !this.userWantsConnection ||
      this.state === "stopped" ||
      this.state === "waitingForConstraints" ||
      this.state === "backgroundSuspended"
    ) {
      return
    }
    if (this.state === "backoff" && this.backoffTimer) return
    if (!this.constraintsSatisfied()) {
      await this.evaluateConstraints()
      return
    }

    this.cancelAuthTimeout()
    this.cancelWakeProbe()
    if (this.state === "open" && this.openedAt !== null && this.now() - this.openedAt < STABLE_OPEN_MS) {
      this.attempt = this.attemptsAtOpen
    }
    this.openedAt = null
    this.state = "backoff"
    this.attempt += 1
    const generation = ++this.generation
    await this.events.send({ type: "connecting" })
    await this.session.stopTransport()
    if (
      !this.constraintsSatisfied() ||
      generation !== this.generation
    ) {
      return
    }
    this.armBackoff()
  }

  private armBackoff() {
    if (this.backoffTimer) clearTimeout(this.backoffTimer)
    const generation = this.generation
    const delay = this.networkAvailable ? this.backoffDelayMs(this.attempt) : this.offlineRetryMs * (0.8 + Math.random() * 0.4)
    this.log.debug("connection.reconnect.scheduled", {
      attempt: this.attempt,
      delayMs: delay,
    })
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (
        !this.constraintsSatisfied() ||
        generation !== this.generation
      ) {
        return
      }
      void this.startAttempt()
    }, delay)
  }

  private startAuthTimeout(generation: number) {
    this.cancelAuthTimeout()
    this.authTimer = setTimeout(() => {
      this.authTimer = null
      if (
        !this.constraintsSatisfied() ||
        generation !== this.generation ||
        this.state !== "authenticating"
      ) {
        return
      }
      void this.scheduleReconnect("authentication-timeout")
    }, this.authTimeoutMs)
  }

  private cancelAuthTimeout() {
    if (!this.authTimer) return
    clearTimeout(this.authTimer)
    this.authTimer = null
  }

  private scheduleBackgroundGrace(lifecycleGeneration: number) {
    this.cancelBackgroundGrace()
    // No limit (the web): the socket stays open while hidden. A browser would
    // fire an over-long timer at once, so none is scheduled.
    if (!Number.isFinite(this.backgroundGraceMs)) return
    this.backgroundGraceTimer = setTimeout(() => {
      this.backgroundGraceTimer = null
      if (
        lifecycleGeneration !== this.lifecycleGeneration ||
        this.appActive ||
        !this.userWantsConnection
      ) {
        return
      }
      this.backgroundGraceActive = false
      void this.evaluateConstraints()
    }, this.backgroundGraceMs)
  }

  private cancelBackgroundGrace() {
    if (!this.backgroundGraceTimer) return
    clearTimeout(this.backgroundGraceTimer)
    this.backgroundGraceTimer = null
  }

  private startWakeProbe(timeoutMs = this.wakeProbeTimeoutMs) {
    this.cancelWakeProbe()
    if (this.state !== "open") return

    const nonce = this.randomNonce()
    const generation = this.generation
    this.wakeProbeNonce = nonce
    this.wakeProbeTimer = setTimeout(() => {
      this.wakeProbeTimer = null
      if (
        this.wakeProbeNonce !== nonce ||
        generation !== this.generation ||
        this.state !== "open"
      ) {
        return
      }
      this.wakeProbeNonce = null
      void this.reconnectNow("wake-probe-timeout")
    }, timeoutMs)
    void this.session.sendPing(nonce)
  }

  private cancelWakeProbe() {
    this.wakeProbeNonce = null
    if (!this.wakeProbeTimer) return
    clearTimeout(this.wakeProbeTimer)
    this.wakeProbeTimer = null
  }

  private cancelConnectionTimers() {
    this.cancelAuthTimeout()
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    this.cancelWakeProbe()
  }

  private cancelAllTimers() {
    this.cancelConnectionTimers()
    this.cancelBackgroundGrace()
  }

  private constraintsSatisfied() {
    return (
      this.userWantsConnection &&
      this.authAvailable &&
      (this.appActive || this.mayRunInBackground())
    )
  }

  /**
   * Inside the grace period, or always when there is no limit (the web, where
   * a hidden tab still owes notifications and unread counts). A connection lost while hidden then reconnects too.
   */
  private mayRunInBackground() {
    return this.backgroundGraceActive || !Number.isFinite(this.backgroundGraceMs)
  }

  private randomNonce() {
    if (
      typeof crypto !== "undefined" &&
      "getRandomValues" in crypto
    ) {
      const buffer = new Uint32Array(2)
      crypto.getRandomValues(buffer)
      return (
        (BigInt(buffer[0] ?? 0) << 32n) |
        BigInt(buffer[1] ?? 0)
      )
    }
    return BigInt(
      Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
    )
  }
}
