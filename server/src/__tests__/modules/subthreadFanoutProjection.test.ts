import { describe, expect, test } from "bun:test"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import { encryptMessage } from "@in/server/modules/encryption/encryptMessage"
import { getMessageThreadProjectionsForUsers, getMessageThreadProjectionsMap } from "@in/server/modules/subthreads"
import { measureOperation } from "../performance/measure"
import { setupTestLifecycle } from "../setup"

setupTestLifecycle()

async function fixture(readers: number) {
  const users = await db.insert(S.users).values(Array.from({ length: readers + 2 }, (_, index) => ({
    email: `fanout-projection-${readers}-${index}@example.test`,
  }))).returning()
  const author = users[0]!
  const outsider = users.at(-1)!
  const members = users.slice(0, -1)
  const [space] = await db.insert(S.spaces).values({ name: `Fanout projection ${readers}` }).returning()
  if (!space) throw new Error("Expected space")
  await db.insert(S.members).values(members.map((user) => ({
    userId: user.id, spaceId: space.id, role: "member" as const, canAccessPublicChats: true,
  })))
  const [parent] = await db.insert(S.chats).values({
    type: "thread", spaceId: space.id, publicThread: true, title: "Parent", isUntitled: false,
  }).returning()
  if (!parent) throw new Error("Expected parent")
  const anchor = encryptMessage("Anchor")
  await db.insert(S.messages).values({
    chatId: parent.id, fromId: author.id, messageId: 1,
    textEncrypted: anchor.encrypted, textIv: anchor.iv, textTag: anchor.authTag,
  })
  const [reply] = await db.insert(S.chats).values({
    type: "thread", spaceId: space.id, publicThread: false, parentChatId: parent.id, parentMessageId: 1,
    title: "Reply thread", isUntitled: false,
  }).returning()
  if (!reply) throw new Error("Expected reply thread")
  await db.insert(S.messages).values([1, 2, 3].map((messageId) => {
    const text = encryptMessage(`Reply ${messageId}`)
    return { chatId: reply.id, fromId: author.id, messageId, textEncrypted: text.encrypted, textIv: text.iv, textTag: text.authTag }
  }))
  // Readers alternate between unread, fully read, and fully read with a manual unread mark.
  await db.insert(S.dialogs).values(members.map((user, index) => ({
    userId: user.id, chatId: reply.id, spaceId: space.id, open: true, order: "a0",
    readInboxMaxId: index % 3 === 1 ? 0 : 3,
    unreadMark: index % 3 === 2,
  })))
  return { parent, users, outsider }
}

describe("subthread parent card fanout", () => {
  test("matches each user's own projection, including unread state and access", async () => {
    const { parent, users, outsider } = await fixture(6)
    const batched = await getMessageThreadProjectionsForUsers({
      parentChatId: parent.id, parentMessageId: 1, userIds: users.map((user) => user.id),
    })
    for (const user of users) {
      const single = (await getMessageThreadProjectionsMap({ parentChatId: parent.id, parentMessageIds: [1], userId: user.id })).get(1)
      expect(batched.get(user.id)).toEqual(single)
    }
    expect(batched.has(outsider.id)).toBe(false)
    const hasUnread = users.slice(0, -1).map((user) => batched.get(user.id)?.replies?.hasUnread)
    // The author's own replies never count as unread; others follow their dialog.
    expect(hasUnread).toEqual([false, true, true, false, true, true, false])
    expect(batched.get(users[1]!.id)?.replies?.replyCount).toBe(3)
  })

  test("reads a constant number of statements regardless of audience size", async () => {
    const counts: number[] = []
    for (const readers of [3, 60]) {
      const { parent, users } = await fixture(readers)
      const sample = await measureOperation(db.$client.options, async () => {
        const result = await getMessageThreadProjectionsForUsers({
          parentChatId: parent.id, parentMessageId: 1, userIds: users.map((user) => user.id),
        })
        expect(result.size).toBe(readers + 1)
      }, async () => {})
      counts.push(sample.sql.commands)
    }
    expect(counts[1]).toBe(counts[0])
  })
})
