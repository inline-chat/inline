// @vitest-environment happy-dom
/** A bot's suggested message in the empty composer: Tab takes it, Escape and typing drop it, an edit hides it. */
import { chatId as toChatId, messageId as toMessageId, userId as toUserId } from "@inline/ids"
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import { flush } from "solid-js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { ComposerView } from "../composer/ComposerView"
import { createComposerModel } from "../composer/model"
import { SuggestedMessage } from "./SuggestedMessage"

const me = toUserId("1")
const chatId = toChatId("100")
const TEXT = "Look at the payment sheet"

let h: TestHarness | undefined
let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h?.dispose()
  h = undefined
})

const open = async () => {
  h = testHarness({ me })
  const t = h
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const onEscapeEmpty = vi.fn()
  const model = createComposerModel({ send: async () => ({ status: "accepted" }), safeUrl: () => null, platform: "mac", onEscapeEmpty })
  mounted = mount(() => (
    <ComposerView model={model} placeholder="Message" suggestion={<SuggestedMessage session={session} chatId={chatId} model={model} />} />
  ))
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await t.flush()
      for (let j = 0; j < 10; j++) await Promise.resolve()
    }
    flush()
  }
  const suggest = async (text: string | undefined) => {
    t.core.setSuggestion(text)
    await settle()
  }
  await settle()
  const surface = mounted.container.querySelector<HTMLElement>("[aria-placeholder]")!
  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    surface.dispatchEvent(event)
    flush()
    return event.defaultPrevented
  }
  return {
    model,
    suggest,
    press,
    onEscapeEmpty,
    settle,
    shown: () => mounted!.container.textContent,
    placeholder: () => surface.getAttribute("aria-placeholder"),
    dismissed: () => t.core.intents.filter(({ intent }) => intent.kind === "dismissSuggestion").length,
  }
}

describe("a suggested message", () => {
  it("stands where the placeholder is, and Tab puts it in the field", async () => {
    const s = await open()
    expect(s.shown()).toContain("Message")
    expect(s.press("Tab")).toBe(false)
    await s.suggest(TEXT)
    expect(s.shown()).toContain(`${TEXT}Tab`)
    expect(s.shown()).not.toContain("Message")
    expect(s.placeholder()).toBe(`${TEXT}, press Tab to use`)
    expect(s.press("Tab")).toBe(true)
    expect(s.model.composer.doc.peek()).toMatchObject({ text: TEXT, selection: { anchor: TEXT.length, focus: TEXT.length } })
    expect(s.dismissed()).toBeGreaterThan(0)
  })

  it("a tap puts it in the field", async () => {
    const s = await open()
    await s.suggest(TEXT)
    const text = [...mounted!.container.querySelectorAll("span")].find((span) => span.textContent === TEXT)!
    text.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    flush()
    expect(s.model.composer.doc.peek().text).toBe(TEXT)
    expect(s.dismissed()).toBeGreaterThan(0)
  })

  it("goes with Escape, which then stays in the composer", async () => {
    const s = await open()
    await s.suggest(TEXT)
    expect(s.press("Escape")).toBe(true)
    expect(s.dismissed()).toBe(1)
    expect(s.onEscapeEmpty).not.toHaveBeenCalled()
    await s.suggest(undefined)
    expect(s.shown()).toContain("Message")
    s.press("Escape")
    expect(s.onEscapeEmpty).toHaveBeenCalledTimes(1)
  })

  it("is dropped by typing, also when it came during it, and only hidden by an edit", async () => {
    const s = await open()
    await s.suggest(TEXT)
    s.model.composer.startEdit({ messageId: toMessageId("5") }, { text: "Old" })
    flush()
    expect(s.shown()).not.toContain(TEXT)
    s.model.composer.cancelEdit()
    flush()
    expect(s.dismissed()).toBe(0)
    expect(s.shown()).toContain(TEXT)
    s.model.composer.insertText("H")
    flush()
    expect(s.dismissed()).toBe(1)
    await s.suggest(undefined)
    await s.suggest(TEXT)
    expect(s.dismissed()).toBe(1)
    s.model.composer.insertText("i")
    expect(s.dismissed()).toBe(2)
  })
})
