import { Chat, Dialog, GetChatsResult, Message, Peer } from "@inline-chat/protocol/core"
import { chatId, dialogId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db } from "../../database"
import { DbObjectKind, messageKey } from "../../database/models"
import { getChats } from "./get-chats"

const threadPeer = (id: bigint): Peer => ({ type: { oneofKind: "chat", chat: { chatId: id } } })

const catalog = () =>
  GetChatsResult.create({
    chats: [
      Chat.create({ id: 1n, title: "Server title", lastMsgId: 9n, peerId: threadPeer(1n) }),
      Chat.create({ id: 2n, title: "New chat", lastMsgId: 3n, peerId: threadPeer(2n) }),
    ],
    dialogs: [
      Dialog.create({ chatId: 1n, peer: threadPeer(1n), open: false }),
      Dialog.create({ chatId: 2n, peer: threadPeer(2n), open: true }),
    ],
    messages: [
      Message.create({ id: 9n, chatId: 1n, fromId: 5n, message: "old snapshot text", date: 10n, peerId: threadPeer(1n) }),
      Message.create({ id: 3n, chatId: 2n, fromId: 5n, message: "hello", date: 11n, peerId: threadPeer(2n) }),
    ],
  })

const seeded = () => {
  const db = new Db({ autoHydrate: false })
  db.insert({ kind: DbObjectKind.Chat, id: chatId(1), title: "Local title", lastMsgId: messageId(9) })
  db.insert({ kind: DbObjectKind.Dialog, id: dialogId(-1), chatId: chatId(1), peerThreadId: chatId(1), open: true, pinned: false })
  return db
}

describe("getChats", () => {
  it("fill mode installs only what the replica lacks: newer local chats and dialogs keep their state", () => {
    const db = seeded()
    getChats({ fill: true }).apply({ oneofKind: "getChats", getChats: catalog() }, db)

    expect(db.get(db.ref(DbObjectKind.Chat, chatId(1)))?.title).toBe("Local title")
    expect(db.get(db.ref(DbObjectKind.Dialog, dialogId(-1)))?.open).toBe(true)
    expect(db.get(db.ref(DbObjectKind.Chat, chatId(2)))?.title).toBe("New chat")
    // Each chat's last message arrives for the sidebar preview.
    expect(db.get(db.ref(DbObjectKind.Message, messageKey(chatId(1), messageId(9))))?.message).toBe("old snapshot text")
    expect(db.get(db.ref(DbObjectKind.Message, messageKey(chatId(2), messageId(3))))?.message).toBe("hello")
  })

  it("a repair replaces stored chats with the catalog", () => {
    const db = seeded()
    getChats().apply({ oneofKind: "getChats", getChats: catalog() }, db)
    expect(db.get(db.ref(DbObjectKind.Chat, chatId(1)))?.title).toBe("Server title")
  })
})
