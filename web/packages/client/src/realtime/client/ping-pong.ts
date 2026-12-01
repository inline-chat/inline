import { Log } from "@inline/log"
import type { ProtocolClient } from "./protocol-client"

/** Ping every 10 s, every 25 s while round trips are slow. */
const PING_INTERVAL_MS = 10_000
const SLOW_PING_INTERVAL_MS = 25_000
const SLOW_LATENCY_MS = 2_000
/** A ping's deadline: four round trips plus 4 s, kept within these bounds. */
const MIN_DEADLINE_MS = 8_000
const MAX_DEADLINE_MS = 20_000

export type PingPongOptions = {
  /** Wall clock; tests pass a fake. */
  now?: () => number
}

/**
 * Liveness of an open connection (tweb's `ping_delay_disconnect` idea, done
 * on the client): pings go out every 10 s, and each one has its own deadline
 * from the measured round trip (8 to 20 s). At the deadline the connection
 * is dead only if nothing at all arrived since the ping was sent; a socket
 * busy with updates is alive even when a pong is late. A dead socket is
 * reported through `onTimeout` once, and the connection manager replaces it.
 *
 * A socket that dies silently (a NAT that forgot it, a network switch with
 * no offline event) is found within one interval plus one deadline, about
 * 18 to 30 s, instead of waiting for the operating system's TCP timeout.
 */
export class PingPongService {
  private readonly log: Log
  private readonly now: () => number
  private client: ProtocolClient | null = null
  private onTimeout: (() => void) | null = null
  private running = false
  private generation = 0
  private intervalTimer: ReturnType<typeof setTimeout> | null = null
  private readonly deadlines = new Map<bigint, ReturnType<typeof setTimeout>>()

  private pings = new Map<bigint, number>()
  private recentLatenciesMs: number[] = []
  private lastReceivedAt = 0

  constructor(logger?: Log, options: PingPongOptions = {}) {
    this.log = logger ?? new Log("RealtimeV2.PingPongService", "info")
    this.now = options.now ?? (() => Date.now())
  }

  configure(client: ProtocolClient, onTimeout: () => void) {
    this.client = client
    this.onTimeout = onTimeout
  }

  start() {
    if (this.running) return
    this.log.debug("ping_pong.started", {})
    this.running = true
    this.generation += 1
    this.reset()
    this.lastReceivedAt = this.now()
    this.scheduleNext()
  }

  stop() {
    this.log.debug("ping_pong.stopped", {})
    this.running = false
    this.generation += 1
    if (this.intervalTimer) clearTimeout(this.intervalTimer)
    this.intervalTimer = null
    this.reset()
  }

  /** Anything arrived from the server: the socket is alive. */
  received() {
    this.lastReceivedAt = this.now()
  }

  async ping() {
    const client = this.client
    if (!client) return
    if (client.state !== "open") return

    const nonce = this.randomNonce()
    this.log.debug("ping_pong.ping.sent", {})
    // Register before sending: a pong can arrive before the send settles (an
    // in-process or simulated server answers in the same turn), and a pong for
    // an unregistered ping is ignored, which later reads as a timed-out ping.
    const sentAt = this.now()
    this.pings.set(nonce, sentAt)
    if (this.running) this.armDeadline(nonce, sentAt)
    try {
      await client.sendPing(nonce)
    } catch (error) {
      this.forget(nonce)
      throw error
    }
  }

  pong(nonce: bigint) {
    this.log.debug("ping_pong.pong.received", {})
    this.received()
    const pingDate = this.pings.get(nonce)
    if (pingDate === undefined) {
      this.log.trace("ping_pong.pong.unmatched", {
        pendingCount: this.pings.size,
      })
      return
    }

    this.forget(nonce)
    this.recordLatency(pingDate)
    this.log.debug("ping_pong.latency.updated", {
      averageMs: this.avgLatencyMs(),
    })
  }

  /** The deadline a ping gets now, from recent round trips. */
  deadlineMs() {
    return Math.min(MAX_DEADLINE_MS, Math.max(MIN_DEADLINE_MS, this.avgLatencyMs() * 4 + 4_000))
  }

  private scheduleNext() {
    if (!this.running) return
    const generation = this.generation
    this.intervalTimer = setTimeout(() => {
      this.intervalTimer = null
      if (!this.running || generation !== this.generation) return
      void this.ping().catch(() => undefined)
      this.scheduleNext()
    }, this.nextPingDelayMs())
  }

  private armDeadline(nonce: bigint, sentAt: number) {
    const generation = this.generation
    const check = (delay: number) => {
      const timer = setTimeout(() => {
        this.deadlines.delete(nonce)
        if (!this.running || generation !== this.generation || !this.pings.has(nonce)) return
        const deadline = this.deadlineMs()
        // Something arrived since the ping went out: alive, look again a deadline after it.
        const quietSince = Math.max(sentAt, this.lastReceivedAt)
        const quietFor = this.now() - quietSince
        if (quietFor < deadline) {
          this.deadlines.set(nonce, check(deadline - quietFor))
          return
        }
        this.timedOut()
      }, delay)
      return timer
    }
    this.deadlines.set(nonce, check(this.deadlineMs()))
  }

  /** Report once; the next open connection starts the service again. */
  private timedOut() {
    if (this.client?.state !== "open") return
    this.log.warn("ping_pong.timeout", { pendingCount: this.pings.size })
    this.stop()
    this.onTimeout?.()
  }

  private forget(nonce: bigint) {
    this.pings.delete(nonce)
    const timer = this.deadlines.get(nonce)
    if (timer) clearTimeout(timer)
    this.deadlines.delete(nonce)
  }

  private reset() {
    for (const timer of this.deadlines.values()) clearTimeout(timer)
    this.deadlines.clear()
    this.pings.clear()
    this.recentLatenciesMs = []
  }

  private nextPingDelayMs() {
    const averageMs = this.avgLatencyMs()
    if (averageMs > SLOW_LATENCY_MS) {
      this.log.debug("ping_pong.latency.high", {
        averageMs,
        nextIntervalMs: SLOW_PING_INTERVAL_MS,
      })
      return SLOW_PING_INTERVAL_MS
    }
    return PING_INTERVAL_MS
  }

  private recordLatency(pingDateMs: number) {
    const latency = this.now() - pingDateMs
    this.recentLatenciesMs.push(latency)
    if (this.recentLatenciesMs.length > 10) {
      this.recentLatenciesMs.shift()
    }
  }

  private avgLatencyMs() {
    if (this.recentLatenciesMs.length === 0) return 0
    const sum = this.recentLatenciesMs.reduce((acc, value) => acc + value, 0)
    return Math.round(sum / this.recentLatenciesMs.length)
  }

  private randomNonce(): bigint {
    if (typeof crypto !== "undefined" && "getRandomValues" in crypto) {
      const buffer = new Uint32Array(2)
      crypto.getRandomValues(buffer)
      return (BigInt(buffer[0] ?? 0) << 32n) | BigInt(buffer[1] ?? 0)
    }

    return BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER))
  }
}
