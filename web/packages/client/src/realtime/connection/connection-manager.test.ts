import {
  ConnectionError_Reason,
  ServerProtocolMessage,
  type ClientMessage,
} from "@inline-chat/protocol/core"
import { ProtocolClient } from "../client/protocol-client"
import { MockTransport } from "../transport/mock-transport"
import { ConnectionManager, defaultBackoffDelayMs } from "./connection-manager"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 300,
) => {
  for (let waited = 0; waited < timeoutMs; waited += 1) {
    if (predicate()) return
    await vi.advanceTimersByTimeAsync(1)
  }
  throw new Error("Timed out waiting for connection state")
}

const createConnection = (options?: {
  authTimeoutMs?: number
  backgroundGraceMs?: number
  wakeProbeTimeoutMs?: number
  backoffDelayMs?: (attempt: number) => number
  returnProbeAfterMs?: number
  returnProbeTimeoutMs?: number
  offlineRetryMs?: number
  now?: () => number
}) => {
  const transport = new MockTransport()
  const session = new ProtocolClient({
    transport,
    getConnectionInit: () => ({
      token: "token",
      layer: 2,
    }),
  })
  const manager = new ConnectionManager({
    session,
    authTimeoutMs: options?.authTimeoutMs,
    backgroundGraceMs: options?.backgroundGraceMs,
    wakeProbeTimeoutMs: options?.wakeProbeTimeoutMs,
    backoffDelayMs: options?.backoffDelayMs,
    returnProbeAfterMs: options?.returnProbeAfterMs,
    returnProbeTimeoutMs: options?.returnProbeTimeoutMs,
    offlineRetryMs: options?.offlineRetryMs,
    now: options?.now,
  })
  return { transport, session, manager }
}

class FailConnectionInitTransport extends MockTransport {
  override async send(message: ClientMessage) {
    if (message.body.oneofKind === "connectionInit") {
      throw new Error("socket write failed")
    }
    await super.send(message)
  }
}

const openConnection = async (
  context: ReturnType<typeof createConnection>,
) => {
  await context.manager.start()
  await context.transport.connect()
  await context.transport.emitMessage(
    ServerProtocolMessage.create({
      body: {
        oneofKind: "connectionOpen",
        connectionOpen: {},
      },
    }),
  )
  await waitFor(() => context.manager.state === "open")
}

const answerPing = async ({ transport }: ReturnType<typeof createConnection>) => {
  const pings = () => transport.sent.flatMap(({ body }) => (body.oneofKind === "ping" ? [body.ping.nonce] : []))
  await waitFor(() => pings().length > 0)
  await transport.emitMessage(ServerProtocolMessage.create({ body: { oneofKind: "pong", pong: { nonce: pings().at(-1)! } } }))
}

describe("ConnectionManager", () => {
  it("coalesces repeated disconnect signals into one backoff attempt", async () => {
    const context = createConnection({
      backoffDelayMs: () => 20,
    })
    const starts = vi.spyOn(context.transport, "start")

    await context.manager.start()
    await context.transport.disconnect("network")
    await context.transport.events.send({
      type: "disconnected",
      reason: "duplicate-close",
    })

    await waitFor(() => context.manager.state === "backoff")
    expect(starts).toHaveBeenCalledTimes(1)
    await waitFor(() => starts.mock.calls.length === 2)
    expect(starts).toHaveBeenCalledTimes(2)
    await context.manager.stop()
  })

  it("backs off an application transport failure instead of reconnecting immediately", async () => {
    const context = createConnection({
      backoffDelayMs: () => 40,
    })
    const starts = vi.spyOn(context.transport, "start")

    await openConnection(context)
    await context.manager.reconnectAfterFailure("rpc-send-failed")

    expect(context.manager.state).toBe("backoff")
    expect(starts).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15)
    expect(starts).toHaveBeenCalledTimes(1)

    await waitFor(() => starts.mock.calls.length === 2)
    expect(context.manager.state).toBe("connectingTransport")
    await context.manager.stop()
  })

  it("owns authentication timeout and starts one replacement attempt", async () => {
    const context = createConnection({
      authTimeoutMs: 10,
      backoffDelayMs: () => 0,
    })
    const starts = vi.spyOn(context.transport, "start")

    await context.manager.start()
    await context.transport.connect()
    await waitFor(
      () =>
        context.transport.sent.some(
          (message) =>
            message.body.oneofKind === "connectionInit",
        ),
    )
    await waitFor(() => starts.mock.calls.length === 2)

    expect(context.manager.state).toBe(
      "connectingTransport",
    )
    await context.manager.stop()
  })

  it("keeps its credentials and retries after INVALID_AUTH", async () => {
    const context = createConnection({
      backoffDelayMs: () => 5,
    })
    const starts = vi.spyOn(context.transport, "start")
    const events: string[] = []
    void (async () => {
      for await (const event of context.manager.events) events.push(event.type)
    })()

    await context.manager.start()
    await context.transport.connect()
    await context.transport.emitMessage(
      ServerProtocolMessage.create({
        body: {
          oneofKind: "connectionError",
          connectionError: {
            reason: ConnectionError_Reason.INVALID_AUTH,
          },
        },
      }),
    )
    // A session lookup that failed is not a revocation (RealtimeV2's
    // handleConnectionErrorDuringHandshake keeps the stored authority too).
    await waitFor(() => starts.mock.calls.length === 2)
    expect(context.manager.constraints.authAvailable).toBe(true)
    expect(events).not.toContain("authInvalidated")
    await context.manager.stop()
  })

  it("waits for new credentials after the server revokes the session", async () => {
    const context = createConnection({
      backoffDelayMs: () => 0,
    })
    const starts = vi.spyOn(context.transport, "start")

    await context.manager.start()
    await context.transport.connect()
    await context.transport.emitMessage(
      ServerProtocolMessage.create({
        body: {
          oneofKind: "connectionError",
          connectionError: {
            reason: ConnectionError_Reason.SESSION_REVOKED,
          },
        },
      }),
    )
    await waitFor(
      () =>
        context.manager.state ===
        "waitingForConstraints",
    )
    await vi.advanceTimersByTimeAsync(15)

    expect(context.manager.constraints.authAvailable).toBe(
      false,
    )
    expect(starts).toHaveBeenCalledTimes(1)
    await context.manager.stop()
  })

  it("retries a failed connection-init write without invalidating auth", async () => {
    const transport = new FailConnectionInitTransport()
    const session = new ProtocolClient({
      transport,
      getConnectionInit: () => ({
        token: "valid-token",
        layer: 2,
      }),
    })
    const manager = new ConnectionManager({
      session,
      backoffDelayMs: () => 0,
    })
    const starts = vi.spyOn(transport, "start")

    await manager.start()
    await transport.connect()
    await waitFor(() => starts.mock.calls.length === 2)

    expect(manager.constraints.authAvailable).toBe(true)
    expect(manager.state).toBe("connectingTransport")
    await manager.stop()
  })

  it("cancels pending retry when stopped", async () => {
    const context = createConnection({
      backoffDelayMs: () => 30,
    })
    const starts = vi.spyOn(context.transport, "start")

    await context.manager.start()
    await context.transport.disconnect("offline")
    await waitFor(() => context.manager.state === "backoff")
    await context.manager.stop()
    await vi.advanceTimersByTimeAsync(45)

    expect(starts).toHaveBeenCalledTimes(1)
    expect(context.manager.state).toBe("stopped")
  })

  it("tries further apart while the browser says there is no network, and at once when it is back", async () => {
    const context = createConnection({ backoffDelayMs: () => 20, offlineRetryMs: 100 })
    const starts = vi.spyOn(context.transport, "start")

    await context.manager.start()
    await context.transport.disconnect("network")
    await waitFor(() => context.manager.state === "backoff")
    await context.manager.setNetworkAvailable(false)
    await vi.advanceTimersByTimeAsync(50)
    expect(starts).toHaveBeenCalledTimes(1)
    // The browser can be wrong: it is tried all the same.
    await waitFor(() => starts.mock.calls.length === 2)

    await context.transport.disconnect("network")
    await waitFor(() => context.manager.state === "backoff")
    await context.manager.setNetworkAvailable(true)
    expect(starts).toHaveBeenCalledTimes(3)
    expect(context.manager.state).toBe("connectingTransport")
    await context.manager.stop()
  })

  it("keeps a connection that still answers when the browser says there is no network", async () => {
    const context = createConnection({ wakeProbeTimeoutMs: 40 })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)

    await context.manager.setNetworkAvailable(false)
    await answerPing(context)
    await vi.advanceTimersByTimeAsync(60)
    expect(context.manager.state).toBe("open")
    expect(starts).toHaveBeenCalledTimes(1)
    await context.manager.stop()
  })

  it("replaces one that no longer answers, and an attempt that hangs once the network is back", async () => {
    const context = createConnection({ wakeProbeTimeoutMs: 15 })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)

    await context.manager.setNetworkAvailable(false)
    await waitFor(() => starts.mock.calls.length === 2)
    expect(context.manager.state).toBe("connectingTransport")
    await context.manager.setNetworkAvailable(true)
    expect(starts).toHaveBeenCalledTimes(3)
    await context.manager.stop()
  })

  it("keeps an open connection during background grace", async () => {
    const context = createConnection({
      backgroundGraceMs: 20,
    })
    await openConnection(context)

    await context.manager.setAppActive(false)
    await vi.advanceTimersByTimeAsync(5)
    expect(context.manager.state).toBe("open")

    await context.manager.setAppActive(true)
    await vi.advanceTimersByTimeAsync(25)
    expect(context.manager.state).toBe("open")
    expect(context.transport.state).toBe("connected")
    await context.manager.stop()
  })

  it("suspends after background grace and reconnects on foreground", async () => {
    const context = createConnection({
      backgroundGraceMs: 10,
    })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)

    await context.manager.setAppActive(false)
    await waitFor(
      () => context.manager.state === "backgroundSuspended",
    )
    expect(context.transport.state).toBe("idle")
    expect(starts).toHaveBeenCalledTimes(1)

    await context.manager.setAppActive(true)
    await waitFor(() => starts.mock.calls.length === 2)
    expect(context.manager.state).toBe(
      "connectingTransport",
    )
    await context.manager.stop()
  })

  it("a limit set while the app is hidden counts from then, and one taken away brings the connection back", async () => {
    const context = createConnection({ backgroundGraceMs: Number.POSITIVE_INFINITY })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)
    await context.manager.setBackgroundGrace(10)
    await vi.advanceTimersByTimeAsync(50)
    expect(context.manager.state).toBe("open")

    await context.manager.setBackgroundGrace(Number.POSITIVE_INFINITY)
    await context.manager.setAppActive(false)
    await context.manager.setBackgroundGrace(10)
    await vi.advanceTimersByTimeAsync(5)
    expect(context.manager.state).toBe("open")
    await waitFor(() => context.manager.state === "backgroundSuspended")

    await context.manager.setBackgroundGrace(Number.POSITIVE_INFINITY)
    await waitFor(() => starts.mock.calls.length === 2)
    await context.manager.stop()
  })

  it("with no background limit, a hidden app keeps its connection and reconnects a lost one", async () => {
    const context = createConnection({
      backgroundGraceMs: Number.POSITIVE_INFINITY,
      backoffDelayMs: () => 5,
    })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)

    await context.manager.setAppActive(false)
    await vi.advanceTimersByTimeAsync(30)
    expect(context.manager.state).toBe("open")
    expect(context.transport.state).toBe("connected")

    // The socket drops while hidden: it comes back without waiting for the tab.
    await context.transport.disconnect("network")
    await waitFor(() => starts.mock.calls.length === 2)
    expect(context.manager.state).not.toBe("backgroundSuspended")

    // And network loss while hidden resumes on its own too.
    await context.transport.disconnect("network")
    await context.manager.setNetworkAvailable(false)
    await context.manager.setNetworkAvailable(true)
    await waitFor(() => starts.mock.calls.length === 3)
    await context.manager.stop()
  })

  it("uses a wake pong to preserve a healthy open connection", async () => {
    const context = createConnection({
      wakeProbeTimeoutMs: 15,
    })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)

    await context.manager.systemDidWake()
    await waitFor(() =>
      context.transport.sent.some(
        (message) => message.body.oneofKind === "ping",
      ),
    )
    const pings = context.transport.sent.filter(
      (message) => message.body.oneofKind === "ping",
    )
    const ping = pings[pings.length - 1]
    if (ping?.body.oneofKind !== "ping") {
      throw new Error("Expected wake probe ping")
    }
    await context.transport.emitMessage(
      ServerProtocolMessage.create({
        body: {
          oneofKind: "pong",
          pong: { nonce: ping.body.ping.nonce },
        },
      }),
    )
    await vi.advanceTimersByTimeAsync(25)

    expect(context.manager.state).toBe("open")
    expect(starts).toHaveBeenCalledTimes(1)
    await context.manager.stop()
  })

  it("a wake of a hidden app does not count as the app in front", async () => {
    const context = createConnection({ backgroundGraceMs: Number.POSITIVE_INFINITY })
    await openConnection(context)
    await context.manager.setAppActive(false)
    await context.manager.systemDidWake()
    expect(context.manager.constraints.appActive).toBe(false)
    expect(context.manager.state).toBe("open")
    await context.manager.stop()
  })

  it("reconnects an open connection that fails its wake probe", async () => {
    const context = createConnection({
      wakeProbeTimeoutMs: 10,
    })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)

    await context.manager.systemDidWake()
    await waitFor(() => starts.mock.calls.length === 2)

    expect(context.manager.state).toBe(
      "connectingTransport",
    )
    await context.manager.stop()
  })

  it("probes an open connection when the app returns after a while, and replaces it without a pong", async () => {
    let clock = 0
    const context = createConnection({
      backgroundGraceMs: 60_000,
      returnProbeAfterMs: 10_000,
      returnProbeTimeoutMs: 10,
      now: () => clock,
    })
    const starts = vi.spyOn(context.transport, "start")
    await openConnection(context)
    const pingsBefore = context.transport.sent.filter((message) => message.body.oneofKind === "ping").length

    // Away for 30 s (inside the grace period, so the socket was kept).
    await context.manager.setAppActive(false)
    clock += 30_000
    await context.manager.setAppActive(true)
    await waitFor(() => context.transport.sent.filter((message) => message.body.oneofKind === "ping").length > pingsBefore)
    // No pong: the connection is replaced.
    await waitFor(() => starts.mock.calls.length === 2)
    await context.manager.stop()
  })

  it("does not probe after a short absence", async () => {
    let clock = 0
    const context = createConnection({ backgroundGraceMs: 60_000, returnProbeAfterMs: 10_000, now: () => clock })
    await openConnection(context)
    const pingsBefore = context.transport.sent.filter((message) => message.body.oneofKind === "ping").length
    await context.manager.setAppActive(false)
    clock += 2_000
    await context.manager.setAppActive(true)
    await vi.advanceTimersByTimeAsync(20)
    expect(context.transport.sent.filter((message) => message.body.oneofKind === "ping").length).toBe(pingsBefore)
    expect(context.manager.state).toBe("open")
    await context.manager.stop()
  })

  it("keeps backing off from a server that accepts and then closes, and starts over once a connection lasted", async () => {
    let clock = 0
    const attempts: number[] = []
    const context = createConnection({
      now: () => clock,
      backoffDelayMs: (attempt) => {
        attempts.push(attempt)
        return 1
      },
    })
    const reopen = async () => {
      await waitFor(() => context.manager.state === "connectingTransport")
      await context.transport.connect()
      await context.transport.emitMessage(
        ServerProtocolMessage.create({ body: { oneofKind: "connectionOpen", connectionOpen: {} } }),
      )
      await waitFor(() => context.manager.state === "open")
    }
    await openConnection(context)
    for (let i = 0; i < 3; i += 1) {
      clock += 1_000
      await context.transport.disconnect("closed")
      await reopen()
    }
    expect(attempts).toEqual([1, 2, 3])
    clock += 20_000
    await context.transport.disconnect("closed")
    await waitFor(() => attempts.length === 4)
    expect(attempts.at(-1)).toBe(1)
    await context.manager.stop()
  })
})

describe("defaultBackoffDelayMs", () => {
  it("grows to 8 s and spreads every delay by 20 percent", () => {
    expect(defaultBackoffDelayMs(1, () => 0.5)).toBeCloseTo(600)
    expect(defaultBackoffDelayMs(1, () => 0)).toBeCloseTo(480)
    expect(defaultBackoffDelayMs(1, () => 0.999999)).toBeCloseTo(720, 0)
    expect(defaultBackoffDelayMs(7, () => 0.5)).toBeCloseTo(7_608, 0)
    expect(defaultBackoffDelayMs(9, () => 0)).toBe(8_000)
    expect(defaultBackoffDelayMs(9, () => 0.999999)).toBeCloseTo(13_000, 0)
    for (let attempt = 1; attempt < 20; attempt++) expect(defaultBackoffDelayMs(attempt, () => 0.999999)).toBeLessThanOrEqual(13_000)
  })
})

it("a tab hidden right after the browser went offline still finds out that the connection is dead", async () => {
  const context = createConnection({ wakeProbeTimeoutMs: 15, backgroundGraceMs: Number.POSITIVE_INFINITY })
  await openConnection(context)
  await context.manager.setNetworkAvailable(false)
  await context.manager.setAppActive(false)
  await vi.waitFor(() => expect(context.manager.state).not.toBe("open"))
  await context.manager.stop()
})
