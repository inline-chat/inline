/**
 * A server read (a page, a list of messages) against what the device has: a
 * read states the message's reactions and attachments, an update never does,
 * and a change pushed while the read was on its way is not undone by it.
 */
import { Update, type Message } from "@inline-chat/protocol/core"
import { chatId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db, DbObjectKind, messageKey } from "../../index"
import { getMessages } from "../transactions"
import { upsertMessage } from "../transactions/mappers"
import { applyUpdates, forgetLiveMessageChanges } from "../updates"

const chat = 801n
const key = (id: bigint) => messageKey(chatId(chat), messageId(id))

const reaction = (emoji: string, userId = 7n, id = 41n) => ({ emoji, userId, messageId: id, chatId: chat, date: 1_000n })
const preview = (id: bigint) => ({
  id,
  attachment: { oneofKind: "urlPreview" as const, urlPreview: { id: id * 10n, url: `https://example.com/${id}` } },
})

/** As a read gives it: nothing where there is nothing. */
const read = (options: { id?: bigint; rev?: bigint; reactions?: string[]; previews?: bigint[] } = {}): Message => ({
  id: options.id ?? 41n,
  chatId: chat,
  fromId: 7n,
  message: "Hello",
  date: 1_000n,
  out: false,
  rev: options.rev ?? 1n,
  ...(options.reactions ? { reactions: { reactions: options.reactions.map((emoji) => reaction(emoji)) } } : {}),
  ...(options.previews ? { attachments: { attachments: options.previews.map(preview) } } : {}),
})

const added = (emoji: string, userId = 7n) =>
  Update.create({ update: { oneofKind: "updateReaction", updateReaction: { reaction: reaction(emoji, userId) } } })
const removed = (emoji: string, userId = 7n) =>
  Update.create({ update: { oneofKind: "deleteReaction", deleteReaction: { emoji, userId, messageId: 41n, chatId: chat } } })
const attached = (id: bigint) =>
  Update.create({ update: { oneofKind: "messageAttachment", messageAttachment: { chatId: chat, messageId: 41n, attachment: preview(id) } } })

const stored = (db: Db, id = 41n) => {
  const message = db.get(db.ref(DbObjectKind.Message, key(id)))
  return {
    reactions: message?.reactions?.reactions.map(({ emoji, userId }) => `${emoji}${userId}`) ?? [],
    previews: message?.attachments?.attachments.map((attachment) => attachment.id) ?? [],
  }
}

const seeded = (options: Parameters<typeof read>[0]) => {
  const db = new Db({ autoHydrate: false })
  upsertMessage(db, read(options))
  return db
}

describe("a read of a message the device has", () => {
  it("clears the reactions and attachments it leaves out", () => {
    const db = seeded({ reactions: ["👍"], previews: [1n] })
    upsertMessage(db, read())
    expect(stored(db)).toEqual({ reactions: [], previews: [] })
  })

  it("keeps the attachments when it comes without them, as the chat list's last messages do", () => {
    const db = seeded({ reactions: ["👍"], previews: [1n] })
    upsertMessage(db, read(), { withoutAttachments: true })
    expect(stored(db)).toEqual({ reactions: [], previews: [1n] })
  })

  it("is not an update: a pushed message or edit never says who reacted", () => {
    const db = seeded({ reactions: ["👍"], previews: [1n] })
    upsertMessage(db, read({ rev: 2n }), { fromUpdate: true })
    applyUpdates(db, [Update.create({ update: { oneofKind: "editMessage", editMessage: { message: { ...read({ rev: 3n }), message: "Edited" } } } })])
    expect(stored(db)).toEqual({ reactions: ["👍7"], previews: [1n] })
  })

  it("does not undo what was pushed while it was on its way", () => {
    const db = seeded({ reactions: ["👍", "👀"] })
    applyUpdates(db, [added("🎉", 8n), removed("👀"), attached(1n)])
    // Read before all three; one more reaction was added while the device was away.
    upsertMessage(db, read({ reactions: ["👍", "👀", "❤️"] }))
    expect(stored(db)).toEqual({ reactions: ["👍7", "❤️7", "🎉8"], previews: [1n] })
    // Read after them: the same changes twice.
    upsertMessage(db, read({ reactions: ["👍", "❤️"], previews: [1n] }))
    expect(stored(db)).toEqual({ reactions: ["👍7", "❤️7", "🎉8"], previews: [1n] })
  })

  it("is all there is to go by for what an earlier connection said", () => {
    const db = seeded({})
    applyUpdates(db, [added("👍")])
    forgetLiveMessageChanges(db)
    upsertMessage(db, read())
    expect(stored(db).reactions).toEqual([])
  })

  it("says nothing about a message with a newer copy here", () => {
    const db = seeded({ rev: 3n, reactions: ["👍"] })
    upsertMessage(db, read({ rev: 2n }))
    expect(stored(db).reactions).toEqual(["👍7"])
  })

  it("holds after a thousand changes to other messages", () => {
    const db = seeded({})
    applyUpdates(db, [added("👍")])
    for (let other = 0; other < 999; other += 1) {
      applyUpdates(db, [
        Update.create({ update: { oneofKind: "updateReaction", updateReaction: { reaction: reaction("👍", 7n, BigInt(1_000 + other)) } } }),
      ])
    }
    upsertMessage(db, read())
    expect(stored(db).reactions).toEqual(["👍7"])
  })
})

describe("the copy of a message in an update", () => {
  const edited = (rev: bigint, reactions: string[]) =>
    Update.create({ seq: Number(rev), update: { oneofKind: "editMessage", editMessage: { message: { ...read({ rev, reactions }), message: "Edited" } } } })

  it("does not undo a reaction that came while it waited for the updates before it", () => {
    const db = seeded({ reactions: ["👀"] })
    // The edit came first and was held back, so its copy has no 👍 yet.
    applyUpdates(db, [added("👍", 8n)])
    applyUpdates(db, [edited(2n, ["👀"])])
    expect(stored(db).reactions).toEqual(["👀7", "👍8"])
  })

  it("does not bring back one that was taken off while the catch-up was on its way", () => {
    const db = seeded({ reactions: ["👀"] })
    applyUpdates(db, [removed("👀")])
    applyUpdates(db, [edited(2n, ["👀"])], "syncCatchup")
    expect(stored(db).reactions).toEqual([])
  })
})

describe("reading messages again", () => {
  const answer = (messages: Message[]) => ({ oneofKind: "getMessages" as const, getMessages: { messages } })

  it("leaves out one that was deleted while the answer was on its way", () => {
    const db = seeded({})
    const again = getMessages({ messageIds: [messageId(41), messageId(42)], again: true })
    again.apply(answer([read({ reactions: ["👍"] }), read({ id: 42n })]), db)
    expect(stored(db).reactions).toEqual(["👍7"])
    expect(db.get(db.ref(DbObjectKind.Message, key(42n)))).toBeUndefined()
  })

  it("stores one that was asked for because it is not here", () => {
    const db = seeded({})
    getMessages({ messageIds: [messageId(42)] }).apply(answer([read({ id: 42n })]), db)
    expect(db.get(db.ref(DbObjectKind.Message, key(42n)))?.message).toBe("Hello")
  })
})
