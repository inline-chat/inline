// @vitest-environment happy-dom
/** "Auto-Delete" in the chat's menu: its choices, and what is asked and waited for before anything is deleted. */
import type { ChatRow } from "@inline/core-protocol"
import { chatId as toChatId, userId as toUserId } from "@inline/ids"
import type { MenuEntry } from "@inline/ui"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { AUTO_DELETE_UNDO_MS } from "./auto-delete"
import type { ContentToast } from "./chat-content"
import { ChatMenus } from "./chat-menus"
import type { ConfirmRequest } from "./message-actions"

const DAY = 86_400
const me = toUserId("1")
const other = toUserId("2")
const chatId = toChatId("100")

let h: TestHarness | undefined
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  h?.dispose()
  h = undefined
  vi.useRealTimers()
})

const setup = async (chat: Partial<ChatRow> = {}) => {
  h = testHarness({ me })
  const t = h
  t.client.subscribe({ kind: "chat", chatId })
  const session = new AccountSession({ userId: me, token: "t", connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }), clock: t.time })
  const set = async (next: Partial<ChatRow>) => {
    t.core.setChat({ kind: "chat", id: chatId, title: "Launch", createdBy: me, ...next })
    await t.flush()
  }
  await set(chat)
  const asked: ConfirmRequest[] = []
  const toasts: ContentToast[] = []
  const open = () =>
    new ChatMenus({ session, chat: { chatId }, dialog: session.dialogFor(chatId), actions: { ask: (request) => asked.push(request), toast: (toast) => toasts.push(toast) } })
  const menus = open()
  const submenu = (from = menus) => {
    const entry = from.more().find((each) => each.id === "autoDelete")
    return entry?.type === "submenu" ? entry : undefined
  }
  const items = (from = menus): readonly MenuEntry[] => {
    const list = submenu(from)?.items ?? []
    return typeof list === "function" ? list() : list
  }
  const choose = async (label: string, from = menus) => {
    for (const entry of items(from)) if (entry.type === "radio" && entry.label === label) entry.onSelect?.()
    await t.flush()
  }
  const sent = () =>
    t.core.scripted.commands("intent").flatMap(({ intent }) => (intent.kind === "setChatAutoDelete" ? [intent.period] : []))
  return { t, set, open, submenu, items, choose, asked, toasts, sent }
}

describe("Auto-Delete", () => {
  it("offers Off, a day, a week and a month, with a check on what the chat has", async () => {
    const { set, submenu, items } = await setup()
    const shown = () => items().map((entry) => (entry.type === "radio" ? `${entry.checked ? "*" : ""}${entry.label}` : entry.type === "note" ? entry.label : entry.type))
    expect(submenu()?.label).toBe("Auto-Delete")
    expect(shown()).toEqual(["*Off", "1 day", "1 week", "1 month", "Deletes older messages for everyone in this chat."])
    await set({ autoDeletePeriod: 45 * DAY })
    expect(submenu()?.label).toBe("Auto-Delete: 45 days")
    expect(shown().slice(0, 5)).toEqual(["Off", "1 day", "1 week", "1 month", "*45 days"])
  })

  it("is only for those who may delete the history", async () => {
    const { set, submenu } = await setup({ createdBy: other })
    expect(submenu()).toBeUndefined()
    await set({ peerUserId: other })
    expect(submenu()).toBeDefined()
    await set({ parentChatId: toChatId("7") })
    expect(submenu()).toBeUndefined()
  })

  it("asks before it turns on, then waits for an Undo", async () => {
    const { t, choose, asked, toasts, sent } = await setup()
    await choose("1 week")
    expect(asked[0]).toMatchObject({
      title: "Auto-delete messages after 1 week?",
      description: "Messages older than 1 week will be deleted for everyone, now and from then on. This can't be undone.",
      confirmLabel: "Turn On",
      destructive: true,
    })
    asked[0]!.run()
    expect(toasts).toMatchObject([{ title: "Turning on auto-delete", duration: AUTO_DELETE_UNDO_MS, action: { label: "Undo" } }])
    toasts[0]!.action!.onAction()
    await vi.advanceTimersByTimeAsync(AUTO_DELETE_UNDO_MS)
    expect(sent()).toEqual([])
    expect(toasts.at(-1)?.title).toBe("Auto-delete canceled")

    asked[0]!.run()
    await vi.advanceTimersByTimeAsync(AUTO_DELETE_UNDO_MS - 1)
    expect(sent()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await t.flush()
    expect(sent()).toEqual([7 * DAY])
  })

  it("asks to shorten it; longer and off apply at once", async () => {
    const { choose, asked, sent } = await setup({ autoDeletePeriod: 7 * DAY })
    await choose("1 day")
    expect(asked).toHaveLength(1)
    expect(sent()).toEqual([])
    await choose("1 month")
    await choose("Off")
    await choose("1 week")
    expect(asked).toHaveLength(1)
    expect(sent()).toEqual([30 * DAY, 0])
  })

  it("does the later choice only, from whichever menu of the chat", async () => {
    const { open, choose, asked, toasts, sent } = await setup({ autoDeletePeriod: 7 * DAY })
    await choose("1 day")
    asked[0]!.run()
    const info = open()
    await choose("Off", info)
    await vi.advanceTimersByTimeAsync(AUTO_DELETE_UNDO_MS)
    expect(sent()).toEqual([0])

    // Back to what it has: nothing is left to do.
    asked[0]!.run()
    await choose("1 week", info)
    await vi.advanceTimersByTimeAsync(AUTO_DELETE_UNDO_MS)
    expect(sent()).toEqual([0])
    expect(toasts.at(-1)?.title).toBe("Auto-delete canceled")
  })
})
