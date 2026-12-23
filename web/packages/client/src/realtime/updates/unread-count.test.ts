import { MessageSendMode, Update, type Chat, type Dialog, type Message } from "@inline-chat/protocol/core"
import { chatId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { getDialogId, upsertChat, upsertDialog } from "../transactions/mappers"
import { applyUpdates } from "./apply-updates"
import { countUnread } from "./unread-count"

const peer = { type: { oneofKind: "chat" as const, chat: { chatId: 10n } } }

const chatAt = (seq: number, last: number): Chat => ({ id: 10n, title: "Chat", peerId: peer, date: 1n, seq, lastMsgId: BigInt(last) })
const dialogWith = (unreadCount: number, readMaxId: number, open = true): Dialog => ({
  peer,
  chatId: 10n,
  unreadCount,
  readMaxId: BigInt(readMaxId),
  open,
})

/** A chat read up to message 3, whose log is at 4; `null` for one that is not here yet. */
const setup = (dialog: Dialog | null = dialogWith(0, 3)) => {
  const db = new Db({ autoHydrate: false })
  if (dialog) {
    upsertChat(db, chatAt(4, 3))
    upsertDialog(db, dialog, chatAt(4, 3))
  }
  const row = () => db.get(db.ref(DbObjectKind.Dialog, getDialogId({ peerThreadId: chatId(10) })))
  return {
    db,
    row,
    unread: () => row()?.unreadCount,
    /** As sync commits the next records of the chat's log. */
    page: (...updates: Update[]) => {
      countUnread(db, peer, updates, updates.at(-1)?.seq ?? 0)
      applyUpdates(db, updates, "realtime")
    },
  }
}

const update = (seq: number, body: Update["update"]) => Update.create({ seq, date: BigInt(seq), update: body })

const posted = (seq: number, id: number, extra: Partial<Message> = {}) =>
  update(seq, {
    oneofKind: "newMessage",
    newMessage: {
      message: { id: BigInt(id), chatId: 10n, peerId: peer, fromId: 2n, out: false, message: `Message ${id}`, date: BigInt(id), ...extra },
    },
  })
const quiet = { countsAsUnread: false, sendMode: MessageSendMode.MODE_SILENT }

const cleared = (seq: number, beforeDate?: number) =>
  update(seq, {
    oneofKind: "clearChatHistory",
    clearChatHistory: {
      target: { oneofKind: "peerId", peerId: peer },
      ...(beforeDate ? { beforeDate: BigInt(beforeDate) } : {}),
      deleteReplyThreads: false,
      deletedChatIds: [],
      orphanedChatIds: [],
      detachedChatIds: [],
    },
  })

const deleted = (seq: number, ...ids: number[]) =>
  update(seq, { oneofKind: "deleteMessages", deleteMessages: { peerId: peer, messageIds: ids.map(BigInt) } })

const opened = (chat: Chat, dialog: Dialog) => update(1, { oneofKind: "chatOpen", chatOpen: { chat, dialog } })

const read = (readMaxId: number, unreadCount: number) =>
  Update.create({
    update: { oneofKind: "updateReadMaxId", updateReadMaxId: { peerId: peer, readMaxId: BigInt(readMaxId), unreadCount } },
  })

describe("the unread count", () => {
  it("counts a message that reopens a closed chat once", () => {
    const { db, page, row, unread } = setup(dialogWith(0, 3, false))
    // The server says the chat is open, with the message counted, before it sends the message.
    applyUpdates(db, [opened(chatAt(5, 4), dialogWith(1, 3))], "realtime")
    expect(row()).toMatchObject({ open: true, unreadCount: 1 })
    page(posted(5, 4))
    expect(unread()).toBe(1)
    page(posted(6, 5))
    expect(unread()).toBe(2)
  })

  it("takes nothing from a copy of an earlier day", () => {
    const { db, page, unread } = setup()
    page(posted(5, 4), posted(6, 5), posted(7, 6))
    upsertDialog(db, dialogWith(3, 3), chatAt(7, 6))
    applyUpdates(db, [opened(chatAt(5, 4), dialogWith(1, 3))], "syncCatchup")
    expect(unread()).toBe(3)
  })

  it("adds to a copy what came after it was made", () => {
    const { db, page, unread } = setup()
    page(posted(5, 4), posted(6, 5))
    upsertDialog(db, dialogWith(1, 3), chatAt(5, 4))
    expect(unread()).toBe(2)
    // One that is ahead of what is here has the rest counted.
    upsertDialog(db, dialogWith(4, 3), chatAt(8, 7))
    page(posted(7, 6), posted(8, 7))
    expect(unread()).toBe(4)
  })

  it("leaves out quiet messages, the account's own, and service messages the server does not count", () => {
    const { page, unread } = setup()
    page(posted(5, 4, quiet), posted(6, 5, { out: true }))
    expect(unread()).toBe(0)
    const serviceMessage = { action: { oneofKind: undefined } } as unknown as Message["serviceMessage"]
    page(posted(7, 6, { serviceMessage }), posted(8, 7, { serviceMessage, countsAsUnread: true }))
    expect(unread()).toBe(1)
  })

  it("lets a deleted message go, if it counted", () => {
    const { page, unread } = setup()
    page(posted(5, 4), posted(6, 5, quiet), posted(7, 6))
    expect(unread()).toBe(2)
    page(deleted(8, 5))
    expect(unread()).toBe(2)
    page(deleted(9, 4, 3))
    expect(unread()).toBe(1)
    // Two people deleted some of the same ones: the later record names those again.
    page(posted(10, 7), deleted(11, 7, 4))
    expect(unread()).toBe(1)
  })

  it("takes nothing off for one of the account's own, also when another deletion names it again", () => {
    const { db, page, unread } = setup()
    page(posted(5, 4), posted(6, 5, { out: true }))
    upsertDialog(db, dialogWith(1, 3), chatAt(6, 5))
    page(deleted(7, 5))
    page(deleted(8, 5, 2))
    expect(unread()).toBe(1)
  })

  it("lets a deleted message go that this device never had", () => {
    // A chat that was not opened here: only its last message is stored, and the server counted three.
    const { db, page, unread } = setup()
    upsertDialog(db, dialogWith(3, 3), chatAt(7, 6))
    page(deleted(8, 5))
    expect(unread()).toBe(2)
    // One of those already read changes nothing, and neither does the same one again.
    page(deleted(9, 2), deleted(10, 5))
    expect(unread()).toBe(2)
  })

  it("leaves a message out of a copy that still has it, when it went before it was heard of here", () => {
    const { db, page, row, unread } = setup(dialogWith(0, 3, false))
    // Posted and deleted at once: a page has the deletion only, and what the server said at the post comes last.
    page(deleted(6, 4))
    expect(unread()).toBe(0)
    applyUpdates(db, [opened(chatAt(5, 4), dialogWith(1, 3))], "realtime")
    expect(row()).toMatchObject({ open: true, unreadCount: 0 })
    page(posted(7, 5), posted(8, 6))
    expect(unread()).toBe(2)
    // A copy from before a message was posted never had it.
    page(deleted(10, 7))
    upsertDialog(db, dialogWith(2, 3), chatAt(8, 6))
    expect(unread()).toBe(2)
    // One from after its deletion has it no more.
    upsertDialog(db, dialogWith(2, 3), chatAt(10, 6))
    expect(unread()).toBe(2)
  })

  it("keeps what came after the chat was cleared", () => {
    const { page, unread } = setup()
    page(posted(5, 4), posted(6, 5))
    page(cleared(7), posted(8, 6))
    expect(unread()).toBe(1)
  })

  it("lets the unread messages go that older history takes with it", () => {
    const { db, page, unread } = setup()
    page(posted(5, 4), posted(6, 5, quiet), posted(7, 6), posted(8, 7))
    expect(unread()).toBe(3)
    page(cleared(9, 6), posted(10, 8))
    expect(unread()).toBe(3)
    // A copy that was made after the clear has it already.
    upsertDialog(db, dialogWith(3, 3), chatAt(12, 9))
    page(cleared(11, 7), posted(12, 9))
    expect(unread()).toBe(3)
    // Nothing is left: none is unread, whatever is known of them here.
    page(cleared(13, 99))
    expect(unread()).toBe(0)
  })

  it("does not take a read's count of a message that is still on its way", () => {
    const { db, page, unread } = setup()
    page(posted(5, 4), posted(6, 5))
    // The server has message 6 already.
    applyUpdates(db, [read(5, 1)], "realtime")
    expect(unread()).toBe(0)
    page(posted(7, 6))
    expect(unread()).toBe(1)
  })

  it("still knows the messages one by one when a copy says the same", () => {
    const { db, unread, page } = setup()
    page(posted(5, 4), posted(6, 5), posted(7, 6))
    upsertDialog(db, dialogWith(3, 3), chatAt(7, 6))
    expect(unread()).toBe(3)
    // The read counts one: the last message was deleted before it, and that is still to come.
    applyUpdates(db, [read(4, 1)], "realtime")
    expect(unread()).toBe(2)
    page(deleted(8, 6))
    expect(unread()).toBe(1)
  })

  it("takes the server's count for a read that leaves some from before", () => {
    const { db, unread } = setup(dialogWith(3, 0))
    applyUpdates(db, [read(1, 2)], "realtime")
    expect(unread()).toBe(2)
  })

  it("keeps a read that arrives before its chat", () => {
    const { db, page, row } = setup(null)
    expect(applyUpdates(db, [read(1, 0)], "realtime")).toMatchObject({ deferred: 0 })
    applyUpdates(db, [opened(chatAt(2, 1), dialogWith(1, 0))], "realtime")
    expect(row()).toMatchObject({ readMaxId: messageId(1), unreadCount: 0 })
    page(posted(2, 1), posted(3, 2))
    expect(row()).toMatchObject({ readMaxId: messageId(1), unreadCount: 1 })
  })
})
