import { afterEach, describe, expect, it, vi } from "vitest"
import { PingPongService } from "./ping-pong"
import type { ProtocolClient } from "./protocol-client"

/** A client whose server answers each ping after `rtt` ms, or never (`null`). */
const setup = (rtt: number | null = 50) => {
  const service = new PingPongService()
  const onTimeout = vi.fn()
  const sent: bigint[] = []
  const answers = { rtt }
  const client = {
    state: "open",
    sendPing: async (nonce: bigint) => {
      sent.push(nonce)
      if (answers.rtt !== null) setTimeout(() => service.pong(nonce), answers.rtt)
    },
  } as unknown as ProtocolClient
  service.configure(client, onTimeout)
  return { service, onTimeout, sent, answers, client: client as { state: string } }
}

describe("PingPongService", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("matches a pong that arrives before the ping's send settles", async () => {
    vi.useFakeTimers()
    const service = new PingPongService()
    const onTimeout = vi.fn()
    // An in-process server answers inside the send, before it resolves.
    const client = {
      state: "open",
      sendPing: async (nonce: bigint) => {
        service.pong(nonce)
      },
    } as unknown as ProtocolClient
    service.configure(client, onTimeout)
    service.start()
    await vi.advanceTimersByTimeAsync(120_000)
    service.stop()
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it("pings every 10 s and stays quiet while pongs come back", async () => {
    vi.useFakeTimers()
    const s = setup(80)
    s.service.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.sent).toHaveLength(6)
    expect(s.onTimeout).not.toHaveBeenCalled()
    s.service.stop()
  })

  it("finds a silently dead socket within an interval and a deadline", async () => {
    vi.useFakeTimers()
    const s = setup(null)
    s.service.start()
    // The first ping at 10 s; with no round trips measured its deadline is 8 s.
    await vi.advanceTimersByTimeAsync(17_900)
    expect(s.onTimeout).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(s.onTimeout).toHaveBeenCalledTimes(1)
    // Reported once, not once per pending ping.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(s.onTimeout).toHaveBeenCalledTimes(1)
    s.service.stop()
  })

  it("does not call a busy socket dead when a pong is late", async () => {
    vi.useFakeTimers()
    const s = setup(null)
    s.service.start()
    // Updates keep arriving every 2 s, pongs never do.
    const traffic = setInterval(() => s.service.received(), 2_000)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.onTimeout).not.toHaveBeenCalled()
    // Then the socket goes quiet: dead one deadline after the last frame.
    clearInterval(traffic)
    await vi.advanceTimersByTimeAsync(8_500)
    expect(s.onTimeout).toHaveBeenCalledTimes(1)
    s.service.stop()
  })

  it("gives slow connections a longer deadline, up to 20 s", async () => {
    vi.useFakeTimers()
    const s = setup(3_000)
    s.service.start()
    await vi.advanceTimersByTimeAsync(40_000)
    expect(s.service.deadlineMs()).toBe(16_000)
    s.answers.rtt = 9_000
    await vi.advanceTimersByTimeAsync(200_000)
    expect(s.service.deadlineMs()).toBe(20_000)
    expect(s.onTimeout).not.toHaveBeenCalled()
    s.service.stop()
  })

  it("reports nothing after stop, and nothing while the client is not open", async () => {
    vi.useFakeTimers()
    const s = setup(null)
    s.service.start()
    await vi.advanceTimersByTimeAsync(11_000)
    s.service.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.onTimeout).not.toHaveBeenCalled()

    s.service.start()
    await vi.advanceTimersByTimeAsync(11_000)
    s.client.state = "connecting"
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.onTimeout).not.toHaveBeenCalled()
    s.service.stop()
  })
})
