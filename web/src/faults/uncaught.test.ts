import { Log, LogRingBuffer } from "@inline/log"
import { describe, expect, it } from "vitest"
import { buildDiagnostics } from "../app/diagnostics"
import { logUncaught } from "./uncaught"

const setup = () => {
  const target = new EventTarget()
  const logs = new LogRingBuffer(10)
  logUncaught(target, new Log("App", { recordSinks: [logs], sink: false }))
  const send = (type: string, fields: object) => target.dispatchEvent(Object.assign(new Event(type), fields))
  return { send, report: () => JSON.parse(buildDiagnostics({ buildId: "b", phase: "signedIn", logs: logs.snapshot() })).logs }
}

describe("uncaught errors", () => {
  it("puts errors and rejections in the diagnostics, with the place in the code and without its address", () => {
    const h = setup()
    const error = new Error("cannot read x")
    error.stack = "Error: cannot read x\n    at Row (https://app.inline.chat/assets/shell-Ab_1.js:3:4512)\n    at https://app.inline.chat/assets/index-9.js:1:20"
    h.send("error", { error })
    h.send("unhandledrejection", { reason: new TypeError("no") })
    const [first, second] = h.report()
    expect(first).toMatchObject({ level: "error", event: "uncaught error", fields: { error: { message: "cannot read x", stack: "    at Row (shell-Ab_1.js:3:4512)\n    at index-9.js:1:20" } } })
    expect(JSON.stringify(first)).not.toContain("app.inline.chat")
    expect(second).toMatchObject({ event: "unhandled rejection", fields: { error: { name: "TypeError", message: "no" } } })
  })

  it("leaves out the browser's notices, which carry no error", () => {
    const h = setup()
    h.send("error", { message: "ResizeObserver loop completed with undelivered notifications.", error: null })
    expect(h.report()).toEqual([])
  })
})
