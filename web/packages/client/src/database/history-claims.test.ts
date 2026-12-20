/**
 * What the replica claims to know of a chat's history (core.md invariant 5),
 * event by event: it never claims messages nobody sent it, and an open window
 * never shows the newest one directly under the old ones.
 */
import { Chat, Message, Update } from "@inline-chat/protocol/core"
import { chatId as makeChatId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { upsertChat, upsertMessage } from "../realtime/transactions/mappers"
import { applySentUpdates, applyUpdates } from "../realtime/updates/apply-updates"
import { Db } from "./index"
import { isCertified, windowEdges } from "./history-coverage"
import { DbObjectKind, messageKey, MessageSendingStatus } from "./models"

const chat = makeChatId(10n)
const peerId = { type: { oneofKind: "chat" as const, chat: { chatId: 10n } } }
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
const message = (id: number, out = false) =>
  Message.create({ id: BigInt(id), chatId: 10n, fromId: out ? 1n : 2n, out, peerId, date: BigInt(id), message: `m${id}` })

/** A chat this device has followed up to message 60. `window`: open at latest with 41..60. */
const setup = (options: { window?: boolean; proven?: [number, number] } = {}) => {
  const db = new Db({ autoHydrate: false })
  const list = (newest: number) => upsertChat(db, Chat.create({ id: 10n, title: "Plans", peerId, lastMsgId: BigInt(newest) }))
  list(60)
  for (const id of ids(1, 60)) upsertMessage(db, message(id), { fromUpdate: true })
  if (options.window) {
    db.activateResidentMessageWindow(chat)
    db.replaceResidentMessageWindow(chat, ids(41, 60).map((id) => messageKey(chat, messageId(id))), true)
  }
  const latest = (from: number, newest: number) =>
    db.admitHistoryPage(chat, [[BigInt(from), (1n << 63n) - 1n]], ids(from, newest).map(messageId), messageId(newest))
  if (options.window && options.proven) latest(...options.proven)
  return {
    db,
    list,
    /** The chat list brought a newer last message, with its row. */
    ahead: (newest: number) => {
      list(newest)
      upsertMessage(db, message(newest))
    },
    /** A page of the chat's sync: every new message since the last one. */
    sync: (...numbers: number[]) =>
      db.batch(() => {
        db.certifyInOrder(chat, numbers.map(messageId))
        applyUpdates(
          db,
          numbers.map((id) => Update.create({ update: { oneofKind: "newMessage", newMessage: { message: message(id, id === 121) } } })),
          "syncCatchup",
        )
      }),
    send: () => {
      const temporary = messageId(-5)
      db.batch(() => {
        db.insert({
          kind: DbObjectKind.Message, id: messageKey(chat, temporary), messageId: temporary, randomId: 7n, fromId: "1", chatId: chat,
          message: "mine", out: true, date: 1_000, status: MessageSendingStatus.Sending,
        } as never)
        const row = db.get(db.ref(DbObjectKind.Chat, chat))!
        db.update({ ...row, lastMsgId: temporary })
        db.includeMessageInActiveLatestWindow(db.get(db.ref(DbObjectKind.Message, messageKey(chat, temporary)))!)
      })
      /** The server's answer to the send, ahead of the chat's sync. */
      return (id: number) =>
        applySentUpdates(db, [
          Update.create({ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: BigInt(id), randomId: 7n } } }),
          Update.create({ update: { oneofKind: "newMessage", newMessage: { message: message(id, true) } } }),
        ])
    },
    claims: (from: number, to: number) => isCertified(db.historyCoverage(chat), BigInt(from), BigInt(to)),
    shown: () =>
      db.fullChatWindows.keys(chat).map((key) => Number(db.get(db.ref(DbObjectKind.Message, key))!.messageId)).sort((a, b) => a - b),
    edges: () => {
      const numbers = db.fullChatWindows.keys(chat).map((key) => BigInt(db.get(db.ref(DbObjectKind.Message, key))!.messageId))
      const last = db.get(db.ref(DbObjectKind.Chat, chat))!.lastMsgId!
      return windowEdges({
        ranges: db.historyCoverage(chat),
        oldest: numbers.reduce((a, b) => (a < b ? a : b)),
        newest: numbers.reduce((a, b) => (a > b ? a : b)),
        lastMsgId: BigInt(last),
      })
    },
  }
}

describe("history nobody sent is never claimed", () => {
  it("when a chat with nothing proven is opened at an old place before its sync arrives", () => {
    const s = setup()
    s.ahead(65)
    s.db.admitHistoryPage(chat, [[1n, 22n]], ids(1, 22).map(messageId), messageId(65))
    s.sync(...ids(61, 65))
    expect(s.claims(61, 65)).toBe(true)
    expect(s.claims(23, 60)).toBe(false)
  })

  it("when a page of the newest and one of an old place leave the middle unread", () => {
    const s = setup()
    s.ahead(200)
    s.db.admitHistoryPage(chat, [[1n, 22n]], ids(1, 22).map(messageId), messageId(200))
    s.db.admitHistoryPage(chat, [[151n, (1n << 63n) - 1n]], ids(151, 200).map(messageId), messageId(200))
    s.sync(...ids(61, 110))
    expect(s.claims(61, 110)).toBe(true)
    expect(s.claims(23, 60)).toBe(false)
    expect(s.claims(111, 150)).toBe(false)
  })

  it("when a send is confirmed ahead of what was missed", () => {
    const s = setup({ window: true, proven: [41, 60] })
    const confirm = s.send()
    confirm(121)
    expect(s.claims(41, 60)).toBe(true)
    expect(s.claims(61, 120)).toBe(false)
    expect(s.claims(121, 121)).toBe(true)
    // It stays on screen, and what was missed lands before it.
    expect(s.shown()).toEqual([...ids(41, 60), 121])
    s.sync(...ids(61, 110))
    expect(s.shown()).toEqual([...ids(41, 110), 121])
    s.sync(...ids(111, 121))
    expect(s.shown()).toEqual(ids(41, 121))
    expect(s.db.historyCoverage(chat)).toHaveLength(1)
    expect(s.edges()).toMatchObject({ atLatest: true })
  })

  it("though a number nobody has any more is no hole: a send after a deleted message, then its sync", () => {
    const s = setup({ window: true, proven: [41, 60] })
    s.send()(62)
    s.sync(62)
    expect(s.shown()).toEqual([...ids(41, 60), 62])
    expect(s.db.historyCoverage(chat)).toHaveLength(1)
  })
})

describe("an open window whose chat has nothing proven any more", () => {
  it("takes in what follows its last message, in order", () => {
    const s = setup({ window: true })
    s.ahead(65)
    expect(s.shown()).toEqual(ids(41, 60))
    s.sync(...ids(61, 65))
    expect(s.shown()).toEqual(ids(41, 65))
    expect(s.edges()).toMatchObject({ atLatest: true, hasNewer: false })
  })

  it("never puts the newest directly under the old ones: it says there is more", () => {
    const s = setup({ window: true })
    s.ahead(65)
    s.sync(63, 64, 65)
    expect(s.shown()).toEqual(ids(41, 60))
    expect(s.edges()).toMatchObject({ atLatest: false, hasNewer: true })
  })
})
