/**
 * The answer to a send that had to be sent again only names the message. The
 * catch-up runs beside it and may have brought the message first, as it is
 * now on the server: edited, with reactions. That copy stays.
 */
import { Message, Update } from "@inline-chat/protocol/core"
import { chatId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { createGatedStore } from "../../database/__tests__/gated-store"
import { Db, DbObjectKind, messageKey } from "../../index"
import { DbQueryPlanType } from "../../database/types"
import { MessageSendingStatus } from "../../database/models"
import { applySentUpdates, applyUpdates, hydrateNamedMessages } from "../updates"

const chat = chatId(10)
const temporary = messageId(-5)
const key = messageKey(chat, messageId(4))
const receipt = [Update.create({ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 4n, randomId: 7n } } })]
const fromServer = Message.create({
  id: 4n, chatId: 10n, fromId: 1n, out: true, date: 1_000n, message: "as edited", rev: 2n,
  reactions: { reactions: [{ emoji: "🎉", userId: 2n, messageId: 4n, chatId: 10n, date: 1_001n }] },
})

const typedHere = (db: Db) =>
  db.insert({
    kind: DbObjectKind.Message, id: messageKey(chat, temporary), messageId: temporary, randomId: 7n, fromId: "1", chatId: chat,
    message: "as typed", out: true, date: 1_000, status: MessageSendingStatus.Sending,
  } as never)
const caughtUp = (db: Db) =>
  applyUpdates(db, [Update.create({ seq: 5, update: { oneofKind: "newMessage", newMessage: { message: fromServer } } })], "syncCatchup")
const messages = (db: Db) =>
  db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Message, () => true).map((message) => ({
    id: message.id,
    text: message.message,
    reactions: message.reactions?.reactions.map((reaction) => reaction.emoji) ?? [],
  }))

describe("the answer to a retried send", () => {
  it("leaves the server's copy of the message as the catch-up brought it", () => {
    const db = new Db({ autoHydrate: false })
    typedHere(db)
    caughtUp(db)
    applySentUpdates(db, receipt)
    expect(messages(db)).toEqual([{ id: key, text: "as edited", reactions: ["🎉"] }])
  })

  it("also when that copy is only on disk", async () => {
    const { store } = createGatedStore()
    const db = new Db({ persistenceStore: store, autoHydrate: false })
    await db.openPersistence()
    await db.commit(() => {
      typedHere(db)
      caughtUp(db)
    })
    // The chat is closed: its older rows leave memory.
    db.pruneInactiveChatMessages(chat, 0)
    expect(messages(db).map(({ text }) => text)).toEqual(["as typed"])
    await hydrateNamedMessages(db, receipt)
    await db.commit(() => void applySentUpdates(db, receipt))
    expect(messages(db)).toEqual([{ id: key, text: "as edited", reactions: ["🎉"] }])
    await db.closePersistence()
  })

  it("makes the message typed here the sent one when nothing brought it yet", () => {
    const db = new Db({ autoHydrate: false })
    typedHere(db)
    applySentUpdates(db, receipt)
    expect(messages(db)).toEqual([{ id: key, text: "as typed", reactions: [] }])
  })
})
