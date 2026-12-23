import { Method, Update, type InputPeer, type RpcResult } from "@inline-chat/protocol/core"
import { chatId, dialogId, messageId, userId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db } from "../../database"
import { DbObjectKind, messageKey } from "../../database/models"
import { applyUpdates, changeRevision } from "../updates"
import { upsertDialog } from "./mappers"
import { decodePendingTransaction } from "./transaction-registry"
import { markAsUnread } from "./mark-as-unread"
import { readMessages } from "./read-messages"

const peerId: InputPeer = {
  type: {
    oneofKind: "chat",
    chat: { chatId: 801n },
  },
}

const makeDb = () => {
  const db = new Db({ autoHydrate: false })
  db.insert({
    kind: DbObjectKind.Chat,
    id: chatId(801),
    lastMsgId: messageId(30),
  })
  db.insert({
    kind: DbObjectKind.Dialog,
    id: dialogId(-801),
    chatId: chatId(801),
    peerThreadId: chatId(801),
    readMaxId: messageId(10),
    unreadCount: 4,
    unreadMark: true,
  })
  return db
}

describe("Inline read-state transactions", () => {
  it("encodes an exact read boundary and declares durable retry safety", () => {
    const transaction = readMessages({
      peerId,
      maxId: messageId("9007199254740993"),
    })

    expect(transaction.method).toBe(Method.READ_MESSAGES)
    expect(transaction.kind).toEqual({
      kind: "mutation",
      config: {
        retryAfterTransportLoss: true,
        retryAfterAck: true,
      },
    })
    expect(transaction.persistence).toEqual({
      type: "read_messages",
      replayPolicy: "idempotent",
    })
    expect(transaction.input(transaction.context)).toEqual({
      oneofKind: "readMessages",
      readMessages: {
        peerId,
        maxId: 9007199254740993n,
      },
    })
  })

  it("advances the resident boundary without falsely clearing newer unread messages", () => {
    const db = makeDb()
    readMessages({ peerId, maxId: messageId(20) }).optimistic(db)

    expect(db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))).toMatchObject({
      readMaxId: messageId(20),
      unreadCount: 4,
      unreadMark: false,
    })

    readMessages({ peerId, maxId: messageId(30) }).optimistic(db)
    expect(db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))).toMatchObject({
      readMaxId: messageId(30),
      unreadCount: 0,
      unreadMark: false,
    })
  })

  describe("the count goes down while reading, before the end", () => {
    const dialog = (db: Db) => db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))!
    const chat = chatId(801)
    /** Unread 11, 13, 15 and 17 (12, 14 and 16 are this user's) and whatever is past the window. */
    const reading = () => {
      const db = makeDb()
      const keys = [11, 12, 13, 14, 15, 16, 17].map((id) => {
        const key = messageKey(chat, messageId(id))
        db.insert({ kind: DbObjectKind.Message, id: key, messageId: messageId(id), chatId: chat, fromId: userId(id % 2 === 1 ? 2 : 1), out: id % 2 === 0, date: id })
        return key
      })
      db.activateResidentMessageWindow(chat)
      db.replaceResidentMessageWindow(chat, keys, false)
      return db
    }
    const answer = (readMaxId: number, unreadCount: number): RpcResult["result"] =>
      ({
        oneofKind: "readMessages",
        readMessages: {
          updates: [
            Update.create({
              update: {
                oneofKind: "updateReadMaxId",
                updateReadMaxId: { peerId: { type: { oneofKind: "chat", chat: { chatId: 801n } } }, readMaxId: BigInt(readMaxId), unreadCount },
              },
            }),
          ],
        },
      })

    it("by the messages passed at once, and to the server's count with its answer", () => {
      const db = reading()
      const read = readMessages({ peerId, maxId: messageId(14) })
      read.optimistic(db)
      expect(dialog(db)).toMatchObject({ readMaxId: messageId(14), unreadCount: 2 })
      read.apply(answer(14, 9), db)
      expect(dialog(db)).toMatchObject({ readMaxId: messageId(14), unreadCount: 9 })
    })

    it("also when this user has sent something since", () => {
      const db = reading()
      const read = readMessages({ peerId, maxId: messageId(14) })
      read.optimistic(db)
      const sent = messageId(-5)
      db.insert({ kind: DbObjectKind.Message, id: messageKey(chat, sent), messageId: sent, chatId: chat, fromId: userId(1), out: true, date: 40 })
      db.update({ ...db.get(db.ref(DbObjectKind.Chat, chat))!, lastMsgId: sent })
      read.apply(answer(14, 1), db)
      expect(dialog(db)).toMatchObject({ readMaxId: messageId(14), unreadCount: 1 })
    })

    it("and an answer that is behind, by a later read or by a message that came since, changes nothing", () => {
      const db = reading()
      const first = readMessages({ peerId, maxId: messageId(12) })
      first.optimistic(db)
      const second = readMessages({ peerId, maxId: messageId(14) })
      second.optimistic(db)
      first.apply(answer(12, 3), db)
      expect(dialog(db)).toMatchObject({ readMaxId: messageId(14), unreadCount: 2 })
      db.update({ ...db.get(db.ref(DbObjectKind.Chat, chat))!, lastMsgId: messageId(31) })
      db.update({ ...dialog(db), unreadCount: 3 })
      second.apply(answer(14, 2), db)
      expect(dialog(db).unreadCount).toBe(3)
    })
  })

  describe("while a read made here is still to be answered, a mark as unread", () => {
    const peer = { type: { oneofKind: "chat" as const, chat: { chatId: 801n } } }
    const answer: RpcResult["result"] = {
      oneofKind: "readMessages",
      readMessages: {
        updates: [
          Update.create({ update: { oneofKind: "updateReadMaxId", updateReadMaxId: { peerId: peer, readMaxId: 30n, unreadCount: 0 } } }),
        ],
      },
    }
    const mark = Update.create({ update: { oneofKind: "markAsUnread", markAsUnread: { peerId: peer, unreadMark: true } } })
    const marked = (db: Db) => db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))!.unreadMark
    /** The dialog was marked, and is read here. */
    const reading = () => {
      const db = makeDb()
      const read = readMessages({ peerId, maxId: messageId(30) })
      read.optimistic(db)
      expect(marked(db)).toBe(false)
      return { db, read, asked: changeRevision(db) }
    }

    it("does not come back with an older record of the account's", () => {
      const { db, read, asked } = reading()
      applyUpdates(db, [mark], "syncCatchup")
      expect(marked(db)).toBe(false)
      read.apply(answer, db, asked)
      expect(marked(db)).toBe(false)
    })

    it("stays when it was made here since", () => {
      const { db, read, asked } = reading()
      markAsUnread({ peerId }).optimistic(db)
      read.apply(answer, db, asked)
      expect(marked(db)).toBe(true)
    })

    it("stays when another device made it since", () => {
      const { db, read, asked } = reading()
      applyUpdates(db, [mark], "realtime")
      read.apply(answer, db, asked)
      expect(marked(db)).toBe(true)
      expect(read.stale).toBe(true)
    })
  })

  it("never moves a read boundary backwards", () => {
    const db = makeDb()
    readMessages({ peerId, maxId: messageId(5) }).optimistic(db)

    expect(
      db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))?.readMaxId,
    ).toBe(messageId(10))
  })

  it("makes mark-unread optimistic and durable", () => {
    const db = makeDb()
    db.replace({
      ...db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))!,
      unreadMark: false,
    })
    const transaction = markAsUnread({ peerId })
    transaction.optimistic(db)

    expect(
      db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))?.unreadMark,
    ).toBe(true)
    expect(transaction.persistence).toEqual({
      type: "mark_as_unread",
      replayPolicy: "idempotent",
    })
  })

  it("stays marked when it is marked twice, also against a copy that was asked for before the answers", () => {
    const db = makeDb()
    const dialog = () => db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))!
    db.replace({ ...dialog(), unreadMark: false })
    const marks = [markAsUnread({ peerId }), markAsUnread({ peerId })]
    for (const mark of marks) mark.optimistic(db)
    const asked = changeRevision(db)
    const peer = { type: { oneofKind: "chat" as const, chat: { chatId: 801n } } }
    const marked = Update.create({ update: { oneofKind: "markAsUnread", markAsUnread: { peerId: peer, unreadMark: true } } })
    // The second one finds it marked: the server has nothing to say.
    for (const [index, updates] of [[marked], []].entries()) {
      marks[index]!.apply({ oneofKind: "markAsUnread", markAsUnread: { updates } }, db, asked)
    }
    upsertDialog(db, { peer, chatId: 801n, readMaxId: 10n, unreadCount: 4, unreadMark: false }, undefined, { asked })
    expect(dialog().unreadMark).toBe(true)
  })

  it("restores both durable read intents from the outbox allowlist", () => {
    const base = {
      kind: DbObjectKind.PendingTransaction as const,
      id: "tx",
      replayPolicy: "idempotent" as const,
      createdAt: 1,
      status: "pending" as const,
    }

    expect(
      decodePendingTransaction({
        ...base,
        type: "read_messages",
        context: { peerId, maxId: messageId(30) },
      }),
    ).toBeDefined()
    expect(
      decodePendingTransaction({
        ...base,
        type: "mark_as_unread",
        context: { peerId },
      }),
    ).toBeDefined()
  })

  it("applies the authoritative server read state", () => {
    const db = makeDb()
    const transaction = readMessages({ peerId, maxId: messageId(30) })
    transaction.apply(
      {
        oneofKind: "readMessages",
        readMessages: {
          updates: [
            Update.create({
              update: {
                oneofKind: "updateReadMaxId",
                updateReadMaxId: {
                  peerId: {
                    type: {
                      oneofKind: "chat",
                      chat: { chatId: 801n },
                    },
                  },
                  readMaxId: 30n,
                  unreadCount: 0,
                },
              },
            }),
          ],
        },
      },
      db,
    )

    expect(db.get(db.ref(DbObjectKind.Dialog, dialogId(-801)))).toMatchObject({
      readMaxId: messageId(30),
      unreadCount: 0,
      unreadMark: false,
    })
  })
})
