import { DialogFollowMode, DialogNotificationSettings_Mode, type InputPeer } from "@inline-chat/protocol/core"
import { beforeEach, describe, expect, test } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { collapseHistory } from "@in/server/functions/messages.collapseHistory"
import { createDialogFolder } from "@in/server/functions/messages.dialogFolders"
import { markAsUnread } from "@in/server/functions/messages.markAsUnread"
import { readMessages } from "@in/server/functions/messages.readMessages"
import { updateChatVisibility } from "@in/server/functions/messages.updateChatVisibility"
import { updateDialogFollowMode } from "@in/server/functions/messages.updateDialogFollowMode"
import { updateDialogNotificationSettings } from "@in/server/functions/messages.updateDialogNotificationSettings"
import { updateDialogOrder } from "@in/server/functions/messages.updateDialogOrder"
import { updateDialogTranslation } from "@in/server/functions/messages.updateDialogTranslation"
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
const addReadersDialog = () =>
  db.insert(S.dialogs).values({ chatId: chat.id, userId: readerId, spaceId: chat.spaceId, archived: true })
const readersDialog = () => and(eq(S.dialogs.chatId, chat.id), eq(S.dialogs.userId, readerId))
const collapse = () => collapseHistory({ peerId: peer }, context(readerId))
const follow = () => updateDialogFollowMode({ peerId: peer, followMode: DialogFollowMode.FOLLOWING }, context(readerId))

const waitingForLocks = async () => {
  const [row] = await db.execute<{ count: number }>(sql`
    select count(*)::int as count from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
  `)
  return row!.count
}

const untilWaiting = async (count: number) => {
  for (const deadline = Date.now() + 5_000; ;) {
    if ((await waitingForLocks()) >= count) return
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
      await addReadersDialog()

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

describe("changing an existing dialog while its space is deleted", () => {
  for (const [name, change] of Object.entries({ follow, collapse })) {
    test(name, async () => {
      await db.insert(S.dialogs).values({ chatId: chat.id, userId: readerId, spaceId: chat.spaceId })

      // Deleting a space locks its people and then its chats.
      let changing!: Promise<unknown>
      await db.transaction(async (tx) => {
        await tx.select({ id: S.users.id }).from(S.users).where(eq(S.users.id, readerId)).for("update")
        changing = change()
        changing.catch(() => {})
        await untilWaiting(1)
        await tx.select({ id: S.chats.id }).from(S.chats).where(eq(S.chats.id, chat.id)).for("update")
      })
      await changing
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

describe("changing a dialog while a message from its person is stored", () => {
  const storeMessage = (tx: Transaction) =>
    tx.insert(S.messages).values({ messageId: 1, chatId: chat.id, fromId: readerId, randomId: 1n })
  const read = () => readMessages({ peer, maxId: 1 }, context(readerId))
  const mode = DialogNotificationSettings_Mode.MENTIONS
  const changeSettings = () =>
    updateDialogNotificationSettings({ peerId: peer, notificationSettings: { mode } }, context(readerId))

  const untilDoneOrWaiting = async (call: Promise<unknown>) => {
    let done = false
    call.catch(() => {}).finally(() => { done = true })
    while (!done && (await waitingForLocks()) === 0) await Bun.sleep(5)
    return done
  }

  const changes: Record<string, () => Promise<unknown>> = {
    "reading": read,
    "marking as unread": () => markAsUnread({ peer }, context(readerId)),
    "notification settings": changeSettings,
    "translation": () => updateDialogTranslation({ peerId: peer, enabled: true }, context(readerId)),
    "order": () => updateDialogOrder({ peerId: peer, pinned: true }, context(readerId)),
    "a new folder": () => createDialogFolder({ peers: [peer] }, context(readerId)),
  }
  for (const [name, change] of Object.entries(changes)) {
    test(`${name} does not wait for it`, async () => {
      await addReadersDialog()
      let changing!: Promise<unknown>
      await db.transaction(async (tx) => {
        await storeMessage(tx)
        changing = change()
        expect(await untilDoneOrWaiting(changing)).toBe(true)
      })
      await changing
    })
  }

  test("reading between it and updates for several people", async () => {
    await addReadersDialog()
    const update = { oneofKind: "userAddedToChat" as const, userAddedToChat: { chatId: BigInt(chat.id) } }
    let running!: Promise<PromiseSettledResult<unknown>[]>
    await db.transaction(async (tx) => {
      await storeMessage(tx)
      // Both wait for an earlier change to the person, the read first in line.
      await db.transaction(async (earlier) => {
        await earlier.select({ id: S.users.id }).from(S.users).where(eq(S.users.id, readerId)).for("no key update")
        const reading = read()
        running = Promise.allSettled([reading])
        await untilWaiting(1)
        const updating = db.transaction((other) =>
          UserBucketUpdates.enqueueMany([ownerId, readerId].map((userId) => ({ userId, update })), { tx: other }))
        running = Promise.allSettled([reading, updating])
        await untilWaiting(2)
      })
      await UserBucketUpdates.enqueue({ userId: ownerId, update }, { tx })
    })
    expect((await running).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
  })

  test("notification settings keep the dialog somebody else is adding", async () => {
    let changing!: Promise<unknown>
    await db.transaction(async (tx) => {
      await tx.insert(S.dialogs).values({ chatId: chat.id, userId: readerId, spaceId: chat.spaceId, archived: true })
      changing = changeSettings()
      expect(await untilDoneOrWaiting(changing)).toBe(false)
    })
    await changing
    const [dialog, ...others] = await db.select().from(S.dialogs).where(readersDialog())
    expect(others).toHaveLength(0)
    expect(dialog).toMatchObject({ archived: true, notificationSettings: expect.anything() })
  })
})
