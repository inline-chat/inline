import { describe, expect, spyOn, test } from "bun:test"
import { and, eq } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import type { Update } from "@inline-chat/protocol/core"
import { encryptMessage } from "@in/server/modules/encryption/encryptMessage"
import {
  getMessageThreadProjectionsForUsers,
  getMessageThreadProjectionsMap,
  pushMessageRepliesUpdate,
} from "@in/server/modules/subthreads"
import { RealtimeUpdates } from "@in/server/realtime/message"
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
  return { parent, reply, space, users, outsider }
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

  test("denies the card per user exactly as the single-user projection does", async () => {
    const { parent, reply, space, users } = await fixture(4)
    // One member loses public-chat access; another leaves the space but keeps a stale dialog.
    const [noPublic, departed] = [users[1]!, users[2]!]
    await db.update(S.members).set({ canAccessPublicChats: false })
      .where(and(eq(S.members.spaceId, space.id), eq(S.members.userId, noPublic.id)))
    await db.delete(S.members).where(and(eq(S.members.spaceId, space.id), eq(S.members.userId, departed.id)))
    expect((await db.select().from(S.dialogs).where(eq(S.dialogs.chatId, reply.id))).some((row) => row.userId === departed.id))
      .toBe(true)

    const batched = await getMessageThreadProjectionsForUsers({
      parentChatId: parent.id, parentMessageId: 1, userIds: users.map((user) => user.id),
    })
    for (const user of users) {
      const single = (await getMessageThreadProjectionsMap({ parentChatId: parent.id, parentMessageIds: [1], userId: user.id })).get(1)
      expect(batched.get(user.id)).toEqual(single)
    }
    expect(batched.has(noPublic.id)).toBe(false)
    expect(batched.has(departed.id)).toBe(false)
    expect(batched.has(users[0]!.id)).toBe(true)
  })

  test("pushes each recipient its own parent card", async () => {
    const { parent, users } = await fixture(5)
    const pushed = new Map<number, Update[]>()
    const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId: number, updates: Update[]) => {
      pushed.set(userId, [...(pushed.get(userId) ?? []), ...updates])
    })
    try {
      await pushMessageRepliesUpdate({
        parentChatId: parent.id, parentMessageId: 1, currentUserId: users[0]!.id, update: { seq: 7, date: new Date() },
      })
    } finally {
      push.mockRestore()
    }
    const members = users.slice(0, -1)
    expect([...pushed.keys()].sort((a, b) => a - b)).toEqual(members.map((user) => user.id).sort((a, b) => a - b))
    const hasUnread: (boolean | undefined)[] = []
    for (const user of members) {
      const updates = pushed.get(user.id)!
      expect(updates).toHaveLength(1)
      const update = updates[0]!.update
      if (update.oneofKind !== "editMessage") throw new Error("Expected an editMessage update")
      const single = (await getMessageThreadProjectionsMap({ parentChatId: parent.id, parentMessageIds: [1], userId: user.id })).get(1)
      expect(update.editMessage.message?.replies).toEqual(single?.replies)
      expect(update.editMessage.message?.subthread).toEqual(single?.subthread)
      expect(update.editMessage.message?.replies?.replyCount).toBe(3)
      hasUnread.push(update.editMessage.message?.replies?.hasUnread)
    }
    // Unread differs per recipient: the author never, then unread, then marked unread.
    expect(hasUnread).toEqual([false, true, true, false, true, true])
  })
})
