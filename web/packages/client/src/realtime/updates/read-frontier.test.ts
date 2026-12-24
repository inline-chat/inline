import { Update } from "@inline-chat/protocol/core"
import { chatId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { getDialogId, upsertDialog } from "../transactions/mappers"
import { applyUpdates, applyUpdateSidecars } from "./apply-updates"

const peer = { type: { oneofKind: "chat" as const, chat: { chatId: 10n } } }
const dialogRef = (db: Db) =>
  db.ref(DbObjectKind.Dialog, getDialogId({ peerThreadId: chatId(10) }))

const setup = (readMaxId: number, unreadCount: number) => {
  const db = new Db({ autoHydrate: false })
  upsertDialog(db, {
    peer,
    chatId: 10n,
    readMaxId: BigInt(readMaxId),
    unreadCount,
    archived: true,
  }, { id: 10n, title: "Chat", seq: 6 })
  return db
}

const read = (readMaxId: number, unreadCount: number) =>
  Update.create({
    update: {
      oneofKind: "updateReadMaxId",
      updateReadMaxId: { peerId: peer, readMaxId: BigInt(readMaxId), unreadCount },
    },
  })

const mark = (unreadMark: boolean) =>
  Update.create({ update: { oneofKind: "markAsUnread", markAsUnread: { peerId: peer, unreadMark } } })

describe("the read frontier only moves forward", () => {
  it("ignores a replayed read at or behind the stored frontier", () => {
    const db = setup(2, 1)
    applyUpdates(db, [read(2, 0)], "syncCatchup")
    applyUpdates(db, [read(1, 5)], "realtime")
    expect(db.get(dialogRef(db))).toMatchObject({
      readMaxId: messageId(2),
      unreadCount: 1,
    })
    applyUpdates(db, [read(3, 0)], "realtime")
    expect(db.get(dialogRef(db))).toMatchObject({
      readMaxId: messageId(3),
      unreadCount: 0,
    })
  })

  it("takes a mark as unread away when the read is replayed after it, and not when it is only late", () => {
    const db = setup(2, 1)
    applyUpdates(db, [mark(true), read(2, 0)], "syncCatchup")
    expect(db.get(dialogRef(db))).toMatchObject({ unreadMark: false, unreadCount: 1 })
    applyUpdates(db, [read(2, 0), mark(true)], "syncCatchup")
    applyUpdates(db, [read(2, 0)], "realtime")
    expect(db.get(dialogRef(db))).toMatchObject({ unreadMark: true })
    applyUpdates(db, [read(3, 0)], "realtime")
    expect(db.get(dialogRef(db))).toMatchObject({ unreadMark: false })
  })

  it("keeps a mark as unread when the record of the chat being opened is from before it", () => {
    const db = setup(2, 1)
    const opened = (readMaxId: bigint) =>
      Update.create({
        update: {
          oneofKind: "chatOpen",
          chatOpen: { chat: { id: 10n, title: "Chat", seq: 6 }, dialog: { peer, chatId: 10n, open: true, readMaxId, unreadCount: 0 } },
        },
      })
    applyUpdates(db, [mark(true)], "realtime")
    applyUpdates(db, [opened(2n)], "realtime")
    expect(db.get(dialogRef(db))).toMatchObject({ open: true, unreadMark: true })
    applyUpdates(db, [opened(3n)], "realtime")
    expect(db.get(dialogRef(db))?.unreadMark ?? false).toBe(false)
  })

  it("keeps the stored frontier and its count when a snapshot is older", () => {
    const db = setup(5, 2)
    upsertDialog(db, { peer, chatId: 10n, readMaxId: 3n, unreadCount: 9 }, { id: 10n, title: "Chat", seq: 7 })
    expect(db.get(dialogRef(db))).toMatchObject({
      readMaxId: messageId(5),
      unreadCount: 2,
    })
  })

  it("takes only read state from a sidecar for a stored dialog, never user-owned fields", () => {
    const db = setup(2, 1)
    applyUpdateSidecars(db, {
      users: [],
      chats: [{ id: 10n, title: "Chat", seq: 7 }],
      dialogs: [
        { peer, chatId: 10n, readMaxId: 2n, unreadCount: 4, archived: false },
      ],
      spaces: [],
      userGroups: [],
    })
    expect(db.get(dialogRef(db))).toMatchObject({
      readMaxId: messageId(2),
      unreadCount: 4,
      archived: true,
    })

    // Behind the stored frontier: nothing is taken.
    applyUpdateSidecars(db, {
      users: [],
      chats: [{ id: 10n, title: "Chat", seq: 8 }],
      dialogs: [{ peer, chatId: 10n, readMaxId: 1n, unreadCount: 9 }],
      spaces: [],
      userGroups: [],
    })
    expect(db.get(dialogRef(db))).toMatchObject({ unreadCount: 4 })
  })
})
