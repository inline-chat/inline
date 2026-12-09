import { describe, expect, it } from "bun:test"
import {
  classify,
  daysUntil,
  evaluate,
  expectedHosts,
  formatLines,
  formatSummary,
  isHandshakeAlert,
  p256CaNames,
  probeHost,
} from "./tls-posture.mjs"

const leaf = { name: "inline.chat", ca: false, curve: "prime256v1" }
const we1 = { name: "WE1", ca: true, curve: "prime256v1" }
const p384 = { name: "YE2", ca: true, curve: "secp384r1" }
const rsaRoot = { name: "ISRG Root X1", ca: true, curve: undefined }
const p256Chain = [leaf, we1, rsaRoot]
const p384Chain = [leaf, p384, rsaRoot]

const ok = (chain = p384Chain) => ({ ok: true, chain })
const alert = { ok: false, alert: true, error: "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE" }
const timeout = { ok: false, alert: false, error: "timed out after 8 s" }
const beforeWindow = new Date("2026-12-05T12:00:00Z")

describe("TLS posture classification", () => {
  it("is hybrid when any hybrid-only attempt completes", () => {
    expect(classify([timeout, ok(p256Chain)])).toEqual({ keyExchange: "hybrid", chain: p256Chain })
  })

  it("is classical only after a handshake alert and a completed default handshake", () => {
    expect(classify([alert], [timeout, ok()])).toEqual({ keyExchange: "classical", chain: p384Chain })
    expect(classify([alert], [timeout, timeout, timeout]).keyExchange).toBe("unreachable")
    expect(classify([timeout, timeout, timeout]).keyExchange).toBe("unreachable")
    expect(classify([timeout, timeout, timeout], [ok()]).keyExchange).toBe("unreachable")
  })

  it("recognizes handshake alerts but not timeouts or network errors", () => {
    expect(isHandshakeAlert({ code: "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE" })).toBe(true)
    expect(isHandshakeAlert({ message: "error:10000410:SSL routines:OPENSSL_internal:TLSV1_ALERT_INSUFFICIENT_SECURITY" })).toBe(true)
    expect(isHandshakeAlert({ code: "ECONNRESET" })).toBe(false)
    expect(isHandshakeAlert({ code: "ENOTFOUND" })).toBe(false)
  })

  it("tries hybrid three times unless it completes, and only then tries a default handshake", async () => {
    const calls: Array<string | undefined> = []
    const script = [timeout, alert, timeout, ok()]
    const observed = await probeHost("inline-api.fly.dev", async (_host: string, groups?: string) => {
      calls.push(groups)
      return script.shift()!
    })
    expect(calls).toEqual(["X25519MLKEM768", "X25519MLKEM768", "X25519MLKEM768", undefined])
    expect(observed.keyExchange).toBe("classical")

    // Front ends mid-rollout: one refusal does not make the host classical.
    const mixed = [alert, ok()]
    expect((await probeHost("inline-api.fly.dev", async () => mixed.shift()!)).keyExchange).toBe("hybrid")

    const hybridCalls: Array<string | undefined> = []
    await probeHost("api.inline.chat", async (_host: string, groups?: string) => {
      hybridCalls.push(groups)
      return ok()
    })
    expect(hybridCalls).toEqual(["X25519MLKEM768"])
  })

  it("counts only CA certificates with a P-256 key", () => {
    expect(p256CaNames(p256Chain)).toEqual(["WE1"])
    expect(p256CaNames([leaf, p384, rsaRoot])).toEqual([])
  })
})

describe("TLS posture drift", () => {
  const api = expectedHosts.find((host) => host.host === "api.inline.chat")!
  const liveFly = expectedHosts.find((host) => host.host === "inline-api.fly.dev")!
  // The Fly origin's entry before it negotiated the hybrid group; keeps the onHybrid path covered.
  const fly = {
    host: "inline-api.fly.dev",
    keyExchange: "classical",
    p256Ca: false,
    onHybrid: "require hybrid on the Cloudflare to origin hop (SSL/TLS > Origin connection & post-quantum encryption)",
  } as const
  const livekit = expectedHosts.find((host) => host.host === "livekit.inline.chat")!
  const apple = expectedHosts.find((host) => host.host === "api.push.apple.com")!

  it("passes today's state", () => {
    expect(evaluate(api, { keyExchange: "hybrid", chain: p256Chain }, beforeWindow)).toEqual([])
    expect(evaluate(liveFly, { keyExchange: "hybrid", chain: p384Chain }, beforeWindow)).toEqual([])
    expect(evaluate(livekit, { keyExchange: "hybrid", chain: p384Chain }, beforeWindow)).toEqual([])
  })

  it("fails when the Fly origin starts accepting the hybrid group, and says what to do", () => {
    expect(evaluate(fly, { keyExchange: "hybrid", chain: p384Chain }, beforeWindow)).toEqual([
      "inline-api.fly.dev now negotiates X25519MLKEM768: mark it hybrid in scripts/ci/tls-posture.mjs and require hybrid on the Cloudflare to origin hop (SSL/TLS > Origin connection & post-quantum encryption)",
    ])
  })

  it("fails when a hybrid host falls back to classical", () => {
    const [message] = evaluate(api, { keyExchange: "classical", chain: p256Chain }, beforeWindow)
    expect(message).toStartWith("api.inline.chat no longer completes a handshake when only X25519MLKEM768 is offered")
  })

  it("fails when the P-256 CA key leaves the chain so the expectation gets updated", () => {
    expect(evaluate(api, { keyExchange: "hybrid", chain: p384Chain }, beforeWindow)).toEqual([
      "api.inline.chat's certificate chain no longer has a P-256 CA key: set p256Ca: false for it in scripts/ci/tls-posture.mjs",
    ])
  })

  it("fails when a P-256 CA key appears where there was none", () => {
    const [message] = evaluate(livekit, { keyExchange: "hybrid", chain: p256Chain }, beforeWindow)
    expect(message).toStartWith("a P-256 CA key appeared in livekit.inline.chat's certificate chain (WE1)")
  })

  it("fails from 45 days before the Chrome deadline while the P-256 CA key remains", () => {
    const observed = { keyExchange: "hybrid", chain: p256Chain }
    expect(daysUntil("2027-03-15", new Date("2027-01-28T00:00:00Z"))).toBe(46)
    expect(evaluate(api, observed, new Date("2027-01-28T00:00:00Z"))).toEqual([])
    expect(evaluate(api, observed, new Date("2027-01-29T00:00:00Z"))).toEqual([
      "api.inline.chat's chain still has a P-256 CA key (WE1) and Chrome and Edge reject such chains from 2027-03-15 (in 45 days): move its edge certificate to a CA chain without P-256 keys",
    ])
    expect(evaluate(api, observed, new Date("2027-04-01T00:00:00Z"))[0]).toContain("(now)")
  })

  it("never fails for informational hosts or unreachable hosts", () => {
    expect(evaluate(apple, { keyExchange: "hybrid", chain: p256Chain }, beforeWindow)).toEqual([])
    expect(evaluate(apple, { keyExchange: "classical", chain: p384Chain }, beforeWindow)).toEqual([])
    expect(evaluate(fly, { keyExchange: "unreachable", error: "ENOTFOUND" }, new Date("2027-04-01T00:00:00Z"))).toEqual([])
  })

  it("reports every host with its status in lines and in the summary table", () => {
    const results = [
      { expected: api, observed: { keyExchange: "hybrid", chain: p256Chain }, drift: [] },
      { expected: fly, observed: { keyExchange: "hybrid", chain: p384Chain }, drift: ["inline-api.fly.dev now negotiates X25519MLKEM768"] },
      { expected: apple, observed: { keyExchange: "unreachable", error: "timed out after 8 s" }, drift: [] },
    ]
    expect(formatLines(results)).toEqual([
      "ok          api.inline.chat: key exchange hybrid (expected hybrid), P-256 CA yes (WE1) (expected true)",
      "DRIFT       inline-api.fly.dev: key exchange hybrid (expected classical), P-256 CA no (expected false)",
      "unreachable api.push.apple.com: key exchange unreachable (timed out after 8 s) (expected info), P-256 CA ? (expected info)",
    ])
    const summary = formatSummary(results)
    expect(summary).toContain("| inline-api.fly.dev | hybrid (expected classical) | no (expected false) | ❌ drift |")
    expect(summary).toContain("| api.push.apple.com | unreachable (expected info) | ? (expected info) | ⚠️ unreachable |")
    expect(summary).toContain("### Drift\n\n- inline-api.fly.dev now negotiates X25519MLKEM768")
  })
})
