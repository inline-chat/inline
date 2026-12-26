import { rowKey, type ChatRow, type DialogRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

const chat = makeChatId(10)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "hello" })
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
  await mh.until(() => mh.ui.list(2).length === 1, "window")
  return mh
}

describe("chat to dialog", () => {
  it("every chat row names its dialog, and the chat query carries the dialog row", async () => {
    const mh = await boot()
    mh.ui.subscribeTo(6, { kind: "chat", chatId: chat })
    await mh.until(() => mh.ui.list(6).length === 1, "chat")
    const row = mh.ui.rows(6)[0] as ChatRow
    expect(row.dialogId).toBeDefined()
    const dialog = mh.ui.state.rows.get(rowKey("dialog", row.dialogId!)) as DialogRow | undefined
    expect(dialog).toMatchObject({ kind: "dialog", chatId: chat })
    // The sidebar's dialog row is the same row.
    mh.ui.subscribeTo(7, { kind: "sidebar", mode: "all" })
    await mh.until(() => mh.ui.list(7).length === 1, "sidebar")
    expect(mh.ui.list(7)).toEqual([rowKey("dialog", row.dialogId!)])
    // The dialog changes (a new incoming message): the chat subscription follows it.
    mh.ui.post({ kind: "unsubscribe", sub: 7 })
    const unread = (mh.ui.state.rows.get(rowKey("dialog", row.dialogId!)) as DialogRow).unreadCount
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "again" })
    await mh.until(
      () => (mh.ui.state.rows.get(rowKey("dialog", row.dialogId!)) as DialogRow | undefined)?.unreadCount === unread + 1,
      "dialog follows",
    )
  })
})
