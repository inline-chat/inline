import { Chat, Dialog, DialogFollowMode, Method, type RpcResult } from "@inline-chat/protocol/core"
import { chatId, dialogId, messageId, spaceId, userId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { AuthStore } from "../../auth"
import { Db } from "../../database"
import { HISTORY_TOP } from "../../database/history-coverage"
import { DbObjectKind, messageKey, type Message } from "../../database/models"
import { createSubthread } from "./create-subthread"
import { decodePendingTransaction } from "./transaction-registry"

const PARENT = chatId(71)
const RESERVED = chatId(901)
const ANCHOR = messageId(5)

const setup = (text: string | undefined = "Ship it", title?: string) => {
  const db = new Db({ autoHydrate: false })
  const auth = new AuthStore()
  void auth.login({ token: "token", userId: userId(31) })
  db.insert({ kind: DbObjectKind.ReservedChatID, id: RESERVED, chatId: RESERVED, expiresAt: Math.floor(Date.now() / 1_000) + 60, createdAt: Date.now() })
  db.insert({ kind: DbObjectKind.Chat, id: PARENT, title: "Launch", spaceId: spaceId(9), isPublic: true })
  const key = messageKey(PARENT, ANCHOR)
  db.insert({ kind: DbObjectKind.Message, id: key, chatId: PARENT, messageId: ANCHOR, fromId: userId(8), date: 1, message: text } as Message)
  const transaction = createSubthread({ parentChatId: PARENT, parentMessageId: ANCHOR, reservedChatId: RESERVED, title })
  const open = () =>
    db.batch(() => {
      transaction.prepare(db)
      transaction.optimistic(db, auth)
    })
  return {
    db,
    transaction,
    open,
    chat: (id = RESERVED) => db.get(db.ref(DbObjectKind.Chat, id)),
    dialog: () => db.get(db.ref(DbObjectKind.Dialog, dialogId(-901))),
    leadsTo: () => {
      const id = db.get(db.ref(DbObjectKind.Message, key))?.replies?.chatId
      return id === undefined ? undefined : chatId(id)
    },
  }
}

const answer = (id: bigint): RpcResult["result"] => ({
  oneofKind: "createSubthread",
  createSubthread: {
    chat: Chat.create({ id, title: "Ship it", parentChatId: 71n, parentMessageId: 5n }),
    dialog: Dialog.create({ chatId: id, peer: { type: { oneofKind: "chat", chat: { chatId: id } } } }),
  },
})

describe("CreateSubthreadTransaction", () => {
  it("opens the thread under its reserved ID, in its parent's space, where only its message leads to it", () => {
    const s = setup()
    s.open()
    expect(s.transaction.persistence).toEqual({ type: "create_subthread", replayPolicy: "idempotent" })
    expect(s.db.get(s.db.ref(DbObjectKind.ReservedChatID, RESERVED))).toBeUndefined()
    expect(s.chat()).toMatchObject({
      title: "Ship it",
      untitled: true,
      spaceId: spaceId(9),
      isPublic: true,
      parentChatId: PARENT,
      parentMessageId: ANCHOR,
      createdBy: userId(31),
      createState: "pending",
    })
    expect(s.dialog()).toMatchObject({ chatId: RESERVED, open: false, chatListHidden: true, followMode: DialogFollowMode.FOLLOWING })
    // Nobody has written in it: its history is known to be empty.
    expect(s.db.historyCoverage(RESERVED)).toEqual([[1n, HISTORY_TOP]])
    expect(s.leadsTo()).toBe(RESERVED)
    expect(s.transaction.input(s.transaction.context)).toMatchObject({
      oneofKind: "createSubthread",
      createSubthread: { parentChatId: 71n, parentMessageId: 5n, reservedChatId: 901n },
    })
  })

  it("names it as the server will: after its message, or the name it was given", () => {
    const title = (text: string | undefined, given?: string) => {
      const s = setup(text, given)
      s.open()
      return [s.chat()?.title, s.chat()?.untitled]
    }
    expect(title("  two\n\nlines\u0000 ")).toEqual(["two lines\uFFFD", true])
    // 60 characters as people count most of them, not UTF-16 units.
    expect(title("🚀".repeat(61))).toEqual(["🚀".repeat(60), true])
    expect(title(`${"a".repeat(59)} b`)).toEqual(["a".repeat(59), true])
    expect(title(" ")).toEqual(["Message", true])
    expect(title("Ship it", " Launch day ")).toEqual(["Launch day", undefined])
  })

  it("asks the server to make it first without a reserved ID, and stores nothing", () => {
    const transaction = createSubthread({ parentChatId: PARENT, parentMessageId: ANCHOR })
    expect(transaction.method).toBe(Method.CREATE_SUBTHREAD)
    expect(transaction.persistence).toBeUndefined()
    const input = transaction.input(transaction.context)
    expect(input.oneofKind === "createSubthread" && input.createSubthread.reservedChatId).toBeUndefined()
  })

  it("is the server's once that has made it", () => {
    const s = setup()
    s.open()
    expect(s.transaction.movedBy(answer(901n))).toBeUndefined()
    s.db.batch(() => s.transaction.apply(answer(901n), s.db))
    expect(s.chat()).toMatchObject({ title: "Ship it" })
    expect(s.chat()?.createState).toBeUndefined()
    expect(s.leadsTo()).toBe(RESERVED)
  })

  it("leads to the thread that somebody else started first", () => {
    const s = setup()
    s.open()
    expect(s.transaction.movedBy(answer(55n))).toEqual({ from: RESERVED, to: chatId(55) })
    s.db.batch(() => s.transaction.apply(answer(55n), s.db))
    expect(s.chat(chatId(55))).toMatchObject({ title: "Ship it", parentChatId: PARENT })
    expect(s.leadsTo()).toBe(chatId(55))
  })

  it("leaves nothing of a refused thread, or a row in the sidebar for what was written in it", () => {
    const refused = setup()
    refused.open()
    refused.db.batch(() => refused.transaction.failed({ kind: "rpc-error" }, refused.db))
    expect([refused.chat(), refused.dialog(), refused.leadsTo()]).toEqual([undefined, undefined, undefined])

    const written = setup()
    written.open()
    written.db.batch(() => {
      written.db.update({ kind: DbObjectKind.Chat, id: RESERVED, lastMsgId: messageId(-1) })
      written.transaction.failed({ kind: "rpc-error" }, written.db)
    })
    expect(written.chat()?.createState).toBe("failed")
    expect(written.dialog()).toMatchObject({ open: true })
    expect(written.dialog()?.chatListHidden).toBeUndefined()
    expect(written.leadsTo()).toBeUndefined()
  })

  it("comes back after a restart only when it had claimed its ID", () => {
    const stored = (context: object) =>
      decodePendingTransaction({
        kind: DbObjectKind.PendingTransaction,
        id: "reply-thread",
        type: "create_subthread",
        replayPolicy: "idempotent",
        context: { parentChatId: PARENT, parentMessageId: ANCHOR, ...context },
        createdAt: 1,
        status: "pending",
      })
    expect(stored({ reservedChatId: RESERVED })).toBeUndefined()
    expect(stored({ reservationClaimed: true })).toBeUndefined()
    const restored = stored({ reservedChatId: RESERVED, reservationClaimed: true })
    expect(restored?.context).toMatchObject({ reservedChatId: RESERVED, reservationClaimed: true })

    // What it made is stored: it makes it no second time.
    const s = setup()
    s.open()
    s.db.batch(() => {
      s.db.update({ kind: DbObjectKind.Chat, id: RESERVED, lastMsgId: messageId(-1) })
      restored?.optimistic?.(s.db, new AuthStore())
    })
    expect(s.chat()).toMatchObject({ lastMsgId: messageId(-1), createState: "pending" })
  })
})
