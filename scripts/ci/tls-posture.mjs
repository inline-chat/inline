// TLS posture probe: checks each public host against the key exchange and certificate chain
// we expect it to have today. Any drift, better or worse, fails the run with what changed and
// what to do, and Main Health posts that to the CI thread. Run with Bun: Node on GitHub's
// runners cannot offer X25519MLKEM768 yet.
import { appendFileSync } from "node:fs"
import tls from "node:tls"

export const hybridGroup = "X25519MLKEM768"
/** Chrome and Edge reject chains with a P-256 CA key from this date. */
export const p256CaDeadline = "2027-03-15"
export const p256CaWarningDays = 45
const attemptsPerHost = 3
const attemptTimeoutMs = 8_000

/**
 * Expected state per host.
 * keyExchange: "hybrid" must complete a handshake with only X25519MLKEM768 offered; "classical" is a
 * known gap that fails the run once the host accepts the hybrid group; "info" is reported only.
 * p256Ca: true is a known gap (a CA certificate in the chain has a P-256 key); false means none may
 * appear; "info" is reported only. The leaf's own key never counts.
 */
export const expectedHosts = [
  { host: "api.inline.chat", keyExchange: "hybrid", p256Ca: true },
  { host: "inline.chat", keyExchange: "hybrid", p256Ca: true },
  { host: "mcp.inline.chat", keyExchange: "hybrid", p256Ca: true },
  { host: "admin.inline.chat", keyExchange: "hybrid", p256Ca: true },
  { host: "cdn.inline.chat", keyExchange: "hybrid", p256Ca: true },
  { host: "public-assets.inline.chat", keyExchange: "hybrid", p256Ca: true },
  { host: "livekit.inline.chat", keyExchange: "hybrid", p256Ca: false },
  {
    host: "inline-api.fly.dev",
    keyExchange: "classical",
    p256Ca: false,
    onHybrid: "require hybrid on the Cloudflare to origin hop (SSL/TLS > Origin connection & post-quantum encryption)",
  },
  // Apple's push gateway flipped between probes on 4 and 5 Dec 2026.
  { host: "api.push.apple.com", keyExchange: "info", p256Ca: "info" },
]

/** A failed handshake that the server answered with a TLS alert, as opposed to a timeout or network error. */
export const isHandshakeAlert = (error) => /ALERT/i.test(`${error?.code ?? ""} ${error?.message ?? ""}`)

/**
 * Classify a host from its attempts. Each attempt is `{ ok: true, chain }` or `{ ok: false, alert, error }`.
 * Hybrid if any hybrid-only attempt completed; classical only if none did, at least one was refused with a
 * TLS alert, and a default handshake completed; anything else is unreachable.
 */
export function classify(hybridAttempts, defaultAttempts = []) {
  const hybrid = hybridAttempts.find((attempt) => attempt.ok)
  if (hybrid) return { keyExchange: "hybrid", chain: hybrid.chain }
  const refused = hybridAttempts.some((attempt) => attempt.alert)
  const fallback = defaultAttempts.find((attempt) => attempt.ok)
  if (refused && fallback) return { keyExchange: "classical", chain: fallback.chain }
  const error = (defaultAttempts.at(-1) ?? hybridAttempts.at(-1))?.error ?? "no attempt"
  return { keyExchange: "unreachable", error }
}

/** Names of CA certificates (not the leaf) whose key is P-256. */
export function p256CaNames(chain = []) {
  return chain.filter((cert) => cert.ca && cert.curve === "prime256v1").map((cert) => cert.name)
}

export function daysUntil(date, now) {
  return Math.ceil((Date.parse(`${date}T00:00:00Z`) - now.getTime()) / 86_400_000)
}

const configFile = "scripts/ci/tls-posture.mjs"

/** Drift messages for one host: each says what changed and what to do. Unreachable hosts never drift. */
export function evaluate(expected, observed, now) {
  const { host } = expected
  const drift = []
  if (observed.keyExchange === "unreachable") return drift

  if (expected.keyExchange === "hybrid" && observed.keyExchange === "classical") {
    drift.push(`${host} no longer completes a handshake when only ${hybridGroup} is offered: find what changed in front of it and restore hybrid key exchange, or mark it classical in ${configFile} if that is intended`)
  }
  if (expected.keyExchange === "classical" && observed.keyExchange === "hybrid") {
    drift.push(`${host} now negotiates ${hybridGroup}: mark it hybrid in ${configFile}${expected.onHybrid ? ` and ${expected.onHybrid}` : ""}`)
  }

  const p256 = p256CaNames(observed.chain)
  if (expected.p256Ca === true && !p256.length) {
    drift.push(`${host}'s certificate chain no longer has a P-256 CA key: set p256Ca: false for it in ${configFile}`)
  }
  if (expected.p256Ca === true && p256.length) {
    const days = daysUntil(p256CaDeadline, now)
    if (days <= p256CaWarningDays) {
      const when = days > 0 ? `in ${days} days` : "now"
      drift.push(`${host}'s chain still has a P-256 CA key (${p256.join(", ")}) and Chrome and Edge reject such chains from ${p256CaDeadline} (${when}): move its edge certificate to a CA chain without P-256 keys`)
    }
  }
  if (expected.p256Ca === false && p256.length) {
    drift.push(`a P-256 CA key appeared in ${host}'s certificate chain (${p256.join(", ")}), which Chrome and Edge reject from ${p256CaDeadline}: move the certificate to a chain without P-256 CA keys, or set p256Ca: true for it in ${configFile} if it cannot move yet`)
  }
  return drift
}

const describeP256 = (observed) => {
  if (observed.keyExchange === "unreachable") return "?"
  const names = p256CaNames(observed.chain)
  return names.length ? `yes (${names.join(", ")})` : "no"
}

const expectation = (value) => (value === "info" ? "info" : String(value))

export function formatLines(results) {
  return results.map(({ expected, observed, drift }) => {
    const status = drift.length ? "DRIFT" : observed.keyExchange === "unreachable" ? "unreachable" : "ok"
    const detail = observed.keyExchange === "unreachable" ? ` (${observed.error})` : ""
    return `${status.padEnd(11)} ${expected.host}: key exchange ${observed.keyExchange}${detail} (expected ${expectation(expected.keyExchange)}), P-256 CA ${describeP256(observed)} (expected ${expectation(expected.p256Ca)})`
  })
}

export function formatSummary(results) {
  const rows = results.map(({ expected, observed, drift }) => {
    const status = drift.length ? "❌ drift" : observed.keyExchange === "unreachable" ? "⚠️ unreachable" : "✅"
    return `| ${expected.host} | ${observed.keyExchange} (expected ${expectation(expected.keyExchange)}) | ${describeP256(observed)} (expected ${expectation(expected.p256Ca)}) | ${status} |`
  })
  const drift = results.flatMap((result) => result.drift)
  return [
    "## TLS posture",
    "",
    "| Host | Key exchange | P-256 CA in chain | Status |",
    "| --- | --- | --- | --- |",
    ...rows,
    ...(drift.length ? ["", "### Drift", "", ...drift.map((message) => `- ${message}`)] : []),
    "",
  ].join("\n")
}

/** One TLS handshake; `groups` limits the key exchange groups offered. */
export function handshake(host, groups) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, alert: false, error: `timed out after ${attemptTimeoutMs / 1000} s` }), attemptTimeoutMs)
    const socket = tls.connect({ host, port: 443, servername: host, ...(groups ? { ecdhCurve: groups } : {}) }, () => {
      const chain = []
      const seen = new Set()
      for (let cert = socket.getPeerCertificate(true); cert?.fingerprint256 && !seen.has(cert.fingerprint256); cert = cert.issuerCertificate) {
        seen.add(cert.fingerprint256)
        chain.push({ name: cert.subject?.CN ?? cert.subject?.O ?? "unknown", ca: cert.ca === true, curve: cert.asn1Curve })
      }
      finish({ ok: true, chain })
    })
    socket.on("error", (error) => finish({ ok: false, alert: isHandshakeAlert(error), error: error.code ?? error.message }))
  })
}

/**
 * Three hybrid-only attempts unless one completes, so a host whose front ends are mid-rollout counts as
 * hybrid as soon as any of them accepts it. Default handshakes follow only if hybrid was refused.
 */
export async function probeHost(host, connect = handshake) {
  const hybridAttempts = []
  for (let i = 0; i < attemptsPerHost; i++) {
    const attempt = await connect(host, hybridGroup)
    hybridAttempts.push(attempt)
    if (attempt.ok) break
  }
  const defaultAttempts = []
  if (!hybridAttempts.some((attempt) => attempt.ok) && hybridAttempts.some((attempt) => attempt.alert)) {
    for (let i = 0; i < attemptsPerHost; i++) {
      const attempt = await connect(host)
      defaultAttempts.push(attempt)
      if (attempt.ok) break
    }
  }
  return classify(hybridAttempts, defaultAttempts)
}

async function main() {
  const now = new Date()
  const results = await Promise.all(expectedHosts.map(async (expected) => {
    const observed = await probeHost(expected.host)
    return { expected, observed, drift: evaluate(expected, observed, now) }
  }))
  for (const line of formatLines(results)) console.log(line)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummary(results))
  const drift = results.flatMap((result) => result.drift)
  if (drift.length) {
    console.error(`\nTLS posture drift:\n${drift.map((message) => `- ${message}`).join("\n")}`)
    process.exit(1)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main()
}
