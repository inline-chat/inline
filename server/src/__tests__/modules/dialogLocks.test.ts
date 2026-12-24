import { DialogFollowMode, type InputPeer } from "@inline-chat/protocol/core"
import { beforeEach, describe, expect, test } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import { collapseHistory } from "@in/server/functions/messages.collapseHistory"
import { readMessages } from "@in/server/functions/messages.readMessages"
import { updateChatVisibility } from "@in/server/functions/messages.updateChatVisibility"
import { updateDialogFollowMode } from "@in/server/functions/messages.updateDialogFollowMode"
import { unarchiveIfNeeded } from "@in/server/modules/message/unarchiveIfNeeded"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import { setupTestLifecycle, testUtils } from "../setup"

setupTestLifecycle()

let ownerId = 0
let readerId = 0
let chat: S.DbChat
let peer: InputPeer

beforeEach(async () => {
  const { space, users } = await testUtils.createSpaceWithMembers("Dialog locks", ["locks-owner@example.test", "locks-reader@example.test"])
  ownerId = users[0]!.id
  readerId = users[1]!.id
  await db.update(S.members).set({ role: "owner" }).where(and(eq(S.members.spaceId, space.id), eq(S.members.userId, ownerId)))
  chat = (await testUtils.createChat(space.id, "Private", "thread", false, ownerId))!
  peer = { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } }
  for (const userId of [ownerId, readerId]) await testUtils.addParticipant(chat.id, userId)
})

const context = (userId: number) => ({ currentUserId: userId, currentSessionId: 1 })
const readersDialog = () => and(eq(S.dialogs.chatId, chat.id), eq(S.dialogs.userId, readerId))
const collapse = () => collapseHistory({ peerId: peer }, context(readerId))
const follow = () => updateDialogFollowMode({ peerId: peer, followMode: DialogFollowMode.FOLLOWING }, context(readerId))

const untilWaiting = async (count: number) => {
  for (const deadline = Date.now() + 5_000; ;) {
    const [row] = await db.execute<{ count: number }>(sql`
      select count(*)::int as count from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `)
    if (row!.count >= count) return
    if (Date.now() > deadline) throw new Error("The calls never met")
    await Bun.sleep(5)
  }
}

describe("changing a dialog while its person reads the chat", () => {
  const changes: Record<string, () => Promise<unknown>> = {
    "following the thread": follow,
    "collapsing its history": collapse,
    "a new message taking it out of the archive": () =>
      unarchiveIfNeeded({ chat, updateGroup: { type: "threadUsers", userIds: [readerId] }, senderUserId: ownerId }),
    "leaving the person out of the thread": () =>
      updateChatVisibility({ chatId: chat.id, isPublic: false, participants: [ownerId] }, context(ownerId)),
  }

  for (const [name, change] of Object.entries(changes)) {
    test(name, async () => {
      await db.insert(S.dialogs).values({ chatId: chat.id, userId: readerId, spaceId: chat.spaceId, archived: true })

      // The change and then the read wait for the dialog, or for each other, and go on together.
      let running!: Promise<PromiseSettledResult<unknown>[]>
      await db.transaction(async (tx) => {
        await tx.select({ id: S.dialogs.id }).from(S.dialogs).where(readersDialog()).for("no key update")
        const changing = change()
        running = Promise.allSettled([changing])
        await untilWaiting(1)
        running = Promise.allSettled([changing, readMessages({ peer, maxId: 1 }, context(readerId))])
        await untilWaiting(2)
      })

      expect((await running).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
    })
  }
})

describe("a person's first dialog while a message holds the chat", () => {
  for (const [name, change] of Object.entries({ follow, collapse })) {
    test(name, async () => {
      let changing!: Promise<unknown>
      await db.transaction(async (tx) => {
        await tx.select({ id: S.chats.id }).from(S.chats).where(eq(S.chats.id, chat.id)).for("update")
        changing = change()
        changing.catch(() => {})
        await untilWaiting(1)
        await UserBucketUpdates.enqueue({
          userId: readerId,
          update: { oneofKind: "userAddedToChat", userAddedToChat: { chatId: BigInt(chat.id) } },
        }, { tx })
      })
      await changing
      expect(await db.select().from(S.dialogs).where(readersDialog())).toHaveLength(1)
    })
  }
})
