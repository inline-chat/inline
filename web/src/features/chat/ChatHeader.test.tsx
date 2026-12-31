// @vitest-environment happy-dom
/** The chat's title: what each part of it opens, and which line stands under it. */
import { chatId, messageId, spaceId } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { ChatHeader as Header, ChatSubtitle } from "@inline/view/features"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { hasButton, press, watchConsole } from "../../app/test-view"
import type { ComposeStatus } from "../typing"
import { ChatHeader } from "./ChatHeader"
import type { OpenChat } from "./chat-pane-model"

const base = { chatId: chatId("10"), title: "Launch week", avatar: { kind: "initials", seed: "10", text: "L" } } as unknown as Header
const place = { space: { id: spaceId("7"), name: "Team" }, parent: { chatId: chatId("4"), messageId: messageId("40"), title: "Plans" } }

let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>
const header = signal<Header>(base)
const subtitle = signal<ChatSubtitle>({ kind: "none" })
const activity = signal<ComposeStatus | undefined>(undefined)
const localTime = signal<string | undefined>("3:42 PM")
const onOpenInfo = vi.fn()
const onOpenSpace = vi.fn()
const onOpenParent = vi.fn()
const onOpenMessage = vi.fn()

beforeEach(() => {
  watched = watchConsole()
  header.set(base)
  subtitle.set({ kind: "none" })
  for (const spy of [onOpenInfo, onOpenSpace, onOpenParent, onOpenMessage]) spy.mockReset()
  mounted = mount(() => (
    <ChatHeader
      chat={{ header, subtitle, activity } as unknown as OpenChat}
      localTime={localTime}
      onOpenInfo={onOpenInfo}
      onOpenSpace={onOpenSpace}
      onOpenParent={onOpenParent}
      onOpenMessage={onOpenMessage}
    />
  ))
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
  watched.check()
})

it("the title opens Chat Info", () => {
  press("Launch week, Chat Info")
  expect(onOpenInfo).toHaveBeenCalledOnce()
})

it("for a finger the whole area opens Chat Info, once", () => {
  update(() => header.set({ ...base, place }))
  // The last child, over the others; only shown with a coarse pointer.
  const area = mounted!.container.firstElementChild!.lastElementChild as HTMLElement
  expect([area.tagName, area.getAttribute("aria-hidden")]).toEqual(["SPAN", "true"])
  area.click()
  expect(onOpenInfo).toHaveBeenCalledOnce()
  expect(onOpenSpace).not.toHaveBeenCalled()
})

it("for a finger the lower half of the area goes to the question while an agent waits", () => {
  const areas = () => [...mounted!.container.firstElementChild!.querySelectorAll<HTMLElement>(":scope > span[aria-hidden]")]
  expect(areas()).toHaveLength(1)
  update(() => subtitle.set({ kind: "waiting", text: "Agent is waiting for your approval", messageId: messageId("9") }))
  expect(areas()).toHaveLength(2)
  areas()[1]!.click()
  expect(onOpenMessage.mock.calls).toEqual([[messageId("9")]])
  expect(onOpenInfo).not.toHaveBeenCalled()
  areas()[0]!.click()
  expect(onOpenInfo).toHaveBeenCalledOnce()
})

it("a thread's line opens its space, or the message it answers", () => {
  update(() => header.set({ ...base, place }))
  press("Open Parent Chat Plans")
  expect(onOpenParent.mock.calls).toEqual([[chatId("4"), messageId("40")]])
  expect(onOpenSpace).not.toHaveBeenCalled()
  press("Open Space Team")
  expect(onOpenSpace.mock.calls).toEqual([[spaceId("7")]])
  expect(onOpenInfo).not.toHaveBeenCalled()
})

it("the connection stands in that line's place, and a person's local time only in their own chat", () => {
  update(() => header.set({ ...base, place }))
  update(() => subtitle.set({ kind: "connection", state: "connecting" } as ChatSubtitle))
  expect(hasButton("Open Space Team")).toBe(false)
  expect(document.querySelector('[role="status"]')?.textContent).toMatch(/connecting/i)
  update(() => subtitle.set({ kind: "none" }))
  expect(hasButton("Open Space Team")).toBe(true)
  expect(document.body.textContent).not.toContain("3:42 PM")
  update(() => header.set({ ...base, isDirect: true }))
  expect(document.querySelector('[role="status"]')?.textContent).toBe("3:42 PM")
  update(() => header.set({ ...base, isDirect: true, peerIsBot: true }))
  expect(document.body.textContent).not.toContain("3:42 PM")
})

it("an agent that waits for you is a way to its question", () => {
  update(() => header.set({ ...base, place }))
  update(() => subtitle.set({ kind: "waiting", text: "Agent is waiting for your approval", messageId: messageId("9") }))
  expect(hasButton("Open Space Team")).toBe(false)
  press("Agent is waiting for your approval")
  expect(onOpenMessage.mock.calls).toEqual([[messageId("9")]])
  // Its message is not known: words only.
  update(() => subtitle.set({ kind: "waiting", text: "Agent is waiting for your answer" }))
  expect(hasButton("Agent is waiting for your answer")).toBe(false)
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Agent is waiting for your answer")
})

it("the picture says how long the chat keeps its messages, when it deletes them", () => {
  const badge = () => document.querySelector('[role="img"][aria-label^="Auto-delete"]')
  expect(badge()).toBeNull()
  update(() => header.set({ ...base, autoDeletePeriod: 7 * 86_400 }))
  expect([badge()?.textContent, badge()?.getAttribute("aria-label")]).toEqual(["1w", "Auto-delete after 1 week"])
  update(() => header.set({ ...base, autoDeletePeriod: 45 * 86_400 }))
  expect(badge()?.textContent).toBe("45d")
  update(() => header.set(base))
  expect(badge()).toBeNull()
})
