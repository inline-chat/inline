import type { DialogRow } from "@inline/core-protocol"
import { chatId, userId, type ChatID, type DialogID } from "@inline/ids"
import type { MenuEntry } from "@inline/ui"
import { AccountSession } from "@inline/view/features"
import { afterEach, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import type { ConfirmRequest } from "../chat/message-actions"
import { openChatsMenu } from "./open-chats-menu"

let t: TestHarness
afterEach(() => t.dispose())

const setup = async (dialogs: readonly Partial<DialogRow>[]) => {
  t = testHarness({ me: userId("1") })
  const session = new AccountSession({
    userId: userId("1"),
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  dialogs.forEach((dialog, index) => {
    const id = String(index + 1)
    t.core.setChat({ kind: "chat", id: chatId(id), title: `Chat ${id}`, dialogId: id as DialogID })
    t.core.setDialog({
      kind: "dialog", id: id as DialogID, chatId: chatId(id), pinned: false, archived: false, open: true, unreadCount: 0, unreadMark: false, ...dialog,
    })
  })
  t.core.answer()
  await t.flush()
  const asked: ConfirmRequest[] = []
  const menu = () => openChatsMenu(session, (request) => asked.push(request))
  const item = (label: string) => menu().find((entry) => entry.type === "item" && entry.label === label) as Extract<MenuEntry, { type: "item" }>
  return { session, asked, menu, item }
}

const ids = (list: readonly { chatId: ChatID }[]) => list.map((intent) => intent.chatId)

it("marks every chat with something unseen read, and closes all but the pinned once asked", async () => {
  const { asked, item } = await setup([{ pinned: true, unreadCount: 2 }, { unreadMark: true }, { unreadReactionsCount: 1 }, {}])

  item("Mark All as Read").onSelect?.()
  expect(ids(t.core.intentsOf("readAll"))).toEqual(["1", "2", "3"])

  item("Close All…").onSelect?.()
  expect(t.core.intentsOf("setDialogOpen")).toEqual([])
  asked[0]!.run()
  await t.flush()
  expect(t.core.intentsOf("setDialogOpen")).toEqual(["2", "3", "4"].map((id) => ({ kind: "setDialogOpen", chatId: id, open: false })))
})

it("leaves the chats of a pinned folder open, as pinned ones, and closes those of another", async () => {
  const { asked, item } = await setup([{ folderId: "1" }, { folderId: "2" }, {}])
  t.core.setFolder({ kind: "folder", id: "1", title: "Pinned", order: "a", pinnedOrder: "a" })
  t.core.setFolder({ kind: "folder", id: "2", title: "Team", order: "b" })
  await t.flush()
  item("Close All…").onSelect?.()
  asked[0]!.run()
  await t.flush()
  expect(ids(t.core.intentsOf("setDialogOpen"))).toEqual(["2", "3"])
})

it("is only about the open chats, and offers nothing that would do nothing", async () => {
  const { session, item, menu } = await setup([{ pinned: true }])
  expect(item("Mark All as Read").disabled).toBe(true)
  expect(item("Close All…").disabled).toBe(true)
  session.sidebar.setMode("all")
  expect(menu()).toEqual([])
})
