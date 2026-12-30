// @vitest-environment happy-dom

import { chatId as toChatId, messageId as toMessageId } from "@inline/ids"
import type { MessageTarget } from "@inline/view/features"
import { afterEach, expect, it, vi } from "vitest"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  document.documentElement.removeAttribute("style")
  document.body.replaceChildren()
})

it("all emoji stand at the bottom of what a phone shows: above the home bar, and above the keyboard once they are searched", async () => {
  const visual = Object.assign(new EventTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0, scale: 1 })
  vi.stubGlobal("visualViewport", visual)
  vi.stubGlobal("innerHeight", 844)
  vi.stubGlobal("innerWidth", 390)
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }))
  document.documentElement.style.setProperty("--safe-bottom", "34px")
  const { MessageLayers } = await import("./message-layers")
  const layers = new MessageLayers({ anchorsFor: () => undefined, actions: {} } as never)
  const content = document.body.appendChild(document.createElement("div"))
  content.getBoundingClientRect = () => new DOMRect(0, 0, 374, 392)
  const detach = layers.picker.content.attach(content)
  const target = { chatId: toChatId("5"), messageId: toMessageId("1"), rowId: "5:1" } as unknown as MessageTarget
  layers.openPicker(target, undefined, undefined, true)
  const bottom = () => Number.parseFloat(content.style.top) + 392
  expect(bottom()).toBe(844 - 34 - 6)
  // Safari lays the keyboard over the page.
  document.documentElement.style.setProperty("--safe-bottom", "0px")
  visual.height = 508
  visual.dispatchEvent(new Event("resize"))
  await vi.waitFor(() => expect(bottom()).toBe(508 - 6))
  detach?.()
  layers.dispose()
})
