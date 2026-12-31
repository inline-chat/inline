import { postFault } from "@inline/link"
import { Log, type LogRecord } from "@inline/log"
import { afterEach, describe, expect, it, vi } from "vitest"
import { contentSecurityPolicy } from "../../tooling/hosting-headers"
import { faultOf } from "./fault"
import { FaultReporter, isTeamBrowser, releaseOf, rememberTeam, REPORT_URL, sendReport } from "./report"
import { logUncaught } from "./uncaught"

const origin = "https://alpha.inline.chat"
const at = (file: string) => `${origin}/assets/${file}`

const setup = (allowed = () => true) => {
  const bodies: string[] = []
  const reporter = new FaultReporter({
    allowed,
    context: () => ({ release: releaseOf("0.1.0", "2026-12-31T10:15:00.123Z"), origin, userAgent: "Test/1" }),
    send: (body) => bodies.push(body),
  })
  const page = new EventTarget()
  const log = new Log("App", { recordSinks: [reporter], sink: false })
  logUncaught(page, log)
  return {
    bodies,
    reporter,
    log,
    throws: (error: unknown) => page.dispatchEvent(Object.assign(new Event("error"), { error })),
    rejects: (reason: unknown) => page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason })),
    event: (index = 0) => JSON.parse(bodies[index]!.split("\n")[2]!),
  }
}

const thrown = (error: Error, stack: string) => Object.assign(error, { stack })
const named = (name: string, error: Error) => Object.assign(error, { name })
const chrome = (said: string) => `${said}\n    at draw (${at("index-AbCdEf12.js")}:3:23)\n    at ${at("shell-Zz12_-Yx.js")}:5:27`

afterEach(() => vi.unstubAllGlobals())

describe("reports of errors", () => {
  it("is an envelope with one event, as Sentry documents it", () => {
    const h = setup()
    h.throws(thrown(new TypeError("Cannot read properties of null"), chrome("TypeError: Cannot read properties of null")))
    expect(h.bodies).toHaveLength(1)
    const lines = h.bodies[0]!.split("\n").map((line) => JSON.parse(line))
    expect(lines).toHaveLength(3)
    const id = lines[0].event_id
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(lines[0]).toEqual({ event_id: id, sent_at: expect.stringMatching(/^\d{4}-.*Z$/) })
    expect(lines[1]).toEqual({ type: "event" })
    const frame = (file: string, lineno: number, colno: number) => ({ filename: at(file), abs_path: at(file), lineno, colno, in_app: true })
    // The whole event: a field that is added has to be added here too.
    expect(lines[2]).toEqual({
      event_id: id,
      timestamp: expect.stringMatching(/^\d{4}-.*Z$/),
      platform: "javascript",
      level: "error",
      release: "inline-web@0.1.0+20261231T101500123Z",
      environment: "alpha",
      request: { headers: { "User-Agent": "Test/1" } },
      tags: { place: "page" },
      user: { geo: {} },
      exception: { values: [{ type: "TypeError", value: "uncaught error", stacktrace: { frames: [frame("shell-Zz12_-Yx.js", 5, 27), frame("index-AbCdEf12.js", 3, 23)] } }] },
      sdk: { name: "inline.javascript.web", version: "1.0.0", settings: { infer_ip: "never" } },
    })
  })

  // Real stacks, taken from each browser with the page served as a build is; Firefox's is written after its documented form.
  it.each([
    ["Chrome", `SyntaxError: Expected ',' or '}' after property value in JSON at position 32 (line 1 column 33)\n    at JSON.parse (<anonymous>)\n    at parse (${at("index-AbCdEf12.js")}:2:23)\n    at ${at("index-AbCdEf12.js")}:5:27`, [[5, 27], [2, 23]]],
    ["Safari", `parse@[native code]\nparse@${at("index-AbCdEf12.js")}:2:28\nmodule code@${at("index-AbCdEf12.js")}:5:28`, [[5, 28], [2, 28]]],
    ["Safari, a function without a name", `@${at("index-AbCdEf12.js")}:4:139\nforEach@[native code]\nmodule code@${at("index-AbCdEf12.js")}:5:28`, [[5, 28], [4, 139]]],
    ["Firefox", `parse@${at("index-AbCdEf12.js")}:2:23\nasync*later@${at("index-AbCdEf12.js")}:6:40\n@${at("index-AbCdEf12.js")}:5:27\n`, [[5, 27], [6, 40], [2, 23]]],
  ])("reads the positions of %s", (_browser, stack, places) => {
    const h = setup()
    h.throws(thrown(new SyntaxError("Expected ',' or '}' after property value in JSON at position 32 (line 1 column 33)"), stack))
    expect(h.event().exception.values[0].stacktrace.frames.map((frame: { lineno: number; colno: number }) => [frame.lineno, frame.colno])).toEqual(places)
  })

  it("holds nothing of what an error says", () => {
    const h = setup()
    const secrets = [
      `Unexpected token 'D', "Dinner with Alice at 8" is not valid JSON`,
      `SQLITE_CONSTRAINT: INSERT INTO messages VALUES (77001, 'Dinner with Alice at 8')`,
      `ENOENT: no such file /Users/alice/Payslip-Alice.pdf`,
      `GET https://api.inline.chat/v1/getChat?chatId=77001&token=tok_abc123 for alice@example.com failed`,
      // Written like lines of a stack.
      `Alice wrote\n    at Payslip-Alice001.js:7:7\nPayslip@${at("Payslip-Alice001.js")}:7:7`,
    ]
    for (const said of secrets) {
      const make = (kind: typeof Error) => thrown(new kind(said, { cause: thrown(new Error(said), chrome(`Error: ${said}`)) }), chrome(`${kind.name}: ${said}`))
      h.throws(make(TypeError))
      h.rejects(make(RangeError))
      // Its message was replaced after it was made, so the stack still holds the first.
      h.throws(Object.assign(thrown(new Error(said), `Error: ${said.split("\n")[0]}\n    at draw (${at("index-AbCdEf12.js")}:9:9)`), { message: "short" }))
      h.log.error("sync.bucket.commit_failed", { bucketKind: said, code: said, seq: 77001, chatId: "77001", title: said, error: make(EvalError) })
      h.log.error("transaction.apply.failed", { method: 3, detail: said, error: { name: "Alice", message: said, stack: `x@${at("Payslip-Alice001.js")}:7:7` } })
      h.log.error("sync.bucket.stalled", { bucketKind: "chat", reason: said, error: said })
      h.log.error(said, { error: make(Error) })
    }
    h.rejects({ name: "Alice", message: "hi", stack: chrome("Alice: hi") })
    h.rejects("Dinner with Alice at 8")
    // The same places each time, so each was sent once.
    expect(h.bodies).toHaveLength(6)
    const sent = h.bodies.join("\n")
    for (const word of ["Alice", "alice", "Dinner", "Payslip", "SQLITE", "INSERT", "token", "tok_", "getChat", "77001", "example.com", "/Users", "Unexpected", "draw"]) {
      expect(sent).not.toContain(word)
    }
  })

  it("sends the numbers and words a line of the core may give, and nothing else of it", () => {
    const h = setup()
    const logged: LogRecord[] = []
    const core = new Log("Core.Host", { sink: false, recordSinks: [{ write: (record) => logged.push(record) }] })
    core.error("sync.bucket.commit_failed", { bucketKind: "chat", seq: 42, code: 11, error: named("DatabaseCommitError", new Error("x", { cause: named("SQLite3Error", new Error("y")) })) })
    core.error("sync.bucket.stalled", { bucketKind: "user", reason: "retry-limit", attempts: 8, error: undefined })
    for (const record of logged) h.reporter.write(record, "core")
    expect(h.event(0)).toMatchObject({
      tags: { place: "core", bucketKind: "chat", code: 11 },
      fingerprint: ["sync.bucket.commit_failed", "DatabaseCommitError", "chat", "11"],
      exception: { values: [{ type: "SQLite3Error", value: "cause" }, { type: "DatabaseCommitError", value: "sync.bucket.commit_failed" }] },
    })
    expect(h.event(0).tags).not.toHaveProperty("seq")
    expect(h.event(1)).toMatchObject({ tags: { bucketKind: "user", reason: "retry-limit" } })
  })

  it("tries each fault once, whether or not it arrived", async () => {
    const fetch = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")))
    vi.stubGlobal("fetch", fetch)
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    const reporter = new FaultReporter({ allowed: () => true, context: () => ({ release: "r", origin, userAgent: "u" }) })
    const log = new Log("App", { recordSinks: [reporter], sink: false })
    for (let frame = 0; frame < 100; frame++) log.error("uncaught error", { error: thrown(new Error(`${frame}`), chrome(`Error: ${frame}`)) })
    log.error("uncaught error", { error: thrown(new Error("x"), `Error: x\n    at ${at("index-AbCdEf12.js")}:8:8`) })
    await new Promise((resolve) => setTimeout(resolve, 5))
    process.off("unhandledRejection", unhandled)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it("leaves out what is not a fault: no connection, stopped work, a full disk, another window, other people's scripts", () => {
    const h = setup()
    for (const name of ["AbortError", "TransportError", "TransactionFailure:not-connected", "TransactionFailure:timeout", "TransactionFailure:stopped"]) {
      h.rejects(thrown(named(name, new Error("x")), chrome("Error: x")))
    }
    h.log.error("sync.bucket.commit_failed", { bucketKind: "chat", error: named("DatabaseCommitError", new Error("x", { cause: named("QuotaExceededError", new Error("y")) })) })
    h.log.error("sync.discovery.crashed", { error: new AggregateError([new DOMException("x", "AbortError")]) })
    h.log.error("session.start.failed", { outdated: false, damaged: false, busy: true, error: new Error("x") })
    h.throws(thrown(new TypeError("x"), "TypeError: x\n    at chrome-extension://abcdef/content-AbCdEf12.js:1:2"))
    h.throws(thrown(new TypeError("x"), "f@moz-extension://abcdef/content-AbCdEf12.js:1:2"))
    h.log.warn("session.resetData.unmarked", { error: new Error("x") })
    h.log.error("constructor", { error: new Error("x") })
    expect(h.bodies).toEqual([])
  })

  it("reports only from a browser the team has signed in on", () => {
    const kept = new Map<string, string>()
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
    const h = setup(() => isTeamBrowser(() => storage))
    const fail = () => h.throws(thrown(new Error("x"), chrome("Error: x")))
    fail()
    expect(h.bodies).toHaveLength(0)
    rememberTeam(storage)
    // The one before did not count as sent.
    fail()
    expect(h.bodies).toHaveLength(1)
    expect(isTeamBrowser(() => { throw new DOMException("blocked", "SecurityError") })).toBe(false)
  })

  it("goes to the one address the content policy allows, without cookies or an address of ours", () => {
    const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response()))
    vi.stubGlobal("fetch", fetch)
    sendReport("body")
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(REPORT_URL)
    expect(init).toMatchObject({ method: "POST", credentials: "omit", referrerPolicy: "no-referrer" })
    const allowed = contentSecurityPolicy({ extraConnect: [] }).split("; ").find((rule) => rule.startsWith("connect-src"))!.split(" ").filter((source) => source.includes("sentry"))
    expect(allowed).toEqual([REPORT_URL.split("?")[0]])
  })

  it("the core hands over plain data", () => {
    const h = setup()
    const core = new Log("Core", { sink: false, recordSinks: [{ write: (record) => postFault({ postMessage: (message) => h.reporter.write((structuredClone(message) as { record: LogRecord }).record, "core") }, record) }] })
    core.error("transaction.loop.crashed", { error: new Error("x") })
    expect(h.event()).toMatchObject({ tags: { place: "core" }, fingerprint: ["transaction.loop.crashed", "Error"] })
    expect(faultOf({ timestamp: 0, sequence: 0, level: "error", scope: "", event: "core crashed" })).toEqual({ event: "core crashed", fields: {}, errors: [] })
  })
})
