// @vitest-environment happy-dom
import { signal } from "@inline/reactive"
import { expect, it } from "vitest"
import { bindLeaveGuard } from "./leave-guard"

const asks = () => {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

it("asks before the page goes only while something would stop, and never when the app itself leaves", () => {
  const uploading = signal(false)
  const guard = bindLeaveGuard(window, uploading)
  expect(asks()).toBe(false)
  uploading.set(true)
  expect(asks()).toBe(true)
  uploading.set(false)
  expect(asks()).toBe(false)
  uploading.set(true)
  guard.leaving()
  expect(asks()).toBe(false)
  guard.dispose()
  expect(asks()).toBe(false)
})
