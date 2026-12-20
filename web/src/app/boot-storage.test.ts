// @vitest-environment happy-dom
/** Site storage blocked by the browser: every read of `localStorage` throws. The page still comes up, or says why not. */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { startDocumentAppearance } from "@inline/ui/theme/stylex"
import { boot } from "./boot"
import { showBootFailure } from "./boot-failure"
import { createBootMetrics } from "./perf"

beforeEach(() => {
  // As in production: no demo, no development snapshot.
  vi.stubEnv("DEV", false)
  vi.stubGlobal("__INLINE_DEMO__", false)
  for (const name of ["localStorage", "sessionStorage"]) {
    vi.spyOn(globalThis as never, name as never, "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it("boots without site storage", async () => {
  expect(() => localStorage).toThrow("blocked")
  const services = await boot({
    appearance: startDocumentAppearance(),
    metrics: createBootMetrics({ performance: globalThis.performance }),
  })
  expect(services.runtime.storage).toBeUndefined()
})

it("a boot that throws leaves a message and a Reload button, made without an HTML sink", () => {
  const root = document.createElement("div")
  const sink = vi.spyOn(Element.prototype, "innerHTML", "set")
  const reload = vi.fn()
  showBootFailure(root, reload)
  expect(root.querySelector("[role=alert]")?.textContent).toContain("Inline couldn't start")
  root.querySelector("button")!.click()
  expect(reload).toHaveBeenCalledOnce()
  expect(sink).not.toHaveBeenCalled()
})
