import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  DialogFollowMode,
  DialogNotificationSettings_Mode,
  MessageEntity_Type,
  type InputPeer,
  type Update,
} from "@inline-chat/protocol/core"
import { and, eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { waitForPostCommitHooks } from "@in/server/db/commitHooks"
import * as schema from "@in/server/db/schema"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { UpdatesModel } from "@in/server/db/models/updates"
import { collapseHistory } from "@in/server/functions/messages.collapseHistory"
import { markAsUnread } from "@in/server/functions/messages.markAsUnread"
import { moveThread } from "@in/server/functions/messages.moveThread"
import { readMessages } from "@in/server/functions/messages.readMessages"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { setChatAutoDelete } from "@in/server/functions/messages.setChatAutoDelete"
import { updateChatInfo } from "@in/server/functions/messages.updateChatInfo"
import { updateDialogFollowMode } from "@in/server/functions/messages.updateDialogFollowMode"
import { updateDialogNotificationSettings } from "@in/server/functions/messages.updateDialogNotificationSettings"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { handler as updateDialog } from "@in/server/methods/updateDialog"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { setupTestLifecycle, testUtils } from "../setup"

const DAY = 86_400

type Kind = NonNullable<Update["update"]["oneofKind"]>
type Cursor = { kind: string | undefined; seq: number | undefined; date: bigint | undefined }

const chatPeer = (chatId: number): InputPeer => ({
  type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } },
})

const cursorOf = (update: Update): Cursor => ({
  kind: update.update.oneofKind,
  seq: update.seq,
  date: update.date,
})

const stored = async (bucket: UpdateBucket, entityId: number) =>
  (
    await db
      .select()
      .from(schema.updates)
      .where(and(eq(schema.updates.bucket, bucket), eq(schema.updates.entityId, entityId)))
      .orderBy(schema.updates.seq)
  ).map((row) => ({ seq: row.seq, date: encodeDateStrict(row.date), update: UpdatesModel.decrypt(row).payload.update }))

const createThread = async (label: string) => {
  const owner = await testUtils.createUser(`${label}-owner@example.com`)
  const member = await testUtils.createUser(`${label}-member@example.com`)
  const chat = await testUtils.createChat(null, "Before", "thread", false, owner.id)
  if (!chat) throw new Error("Chat not created")
  await testUtils.addParticipant(chat.id, owner.id)
  await testUtils.addParticipant(chat.id, member.id)
  await db.insert(schema.dialogs).values([
    { chatId: chat.id, userId: owner.id },
    { chatId: chat.id, userId: member.id },
  ])
  return { owner, member, chat }
}

describe("live pushes of stored updates carry the stored sequence", () => {
  setupTestLifecycle()

  let pushes: { userId: number; update: Update }[] = []
  let pushSpy: ReturnType<typeof spyOn<typeof RealtimeUpdates, "pushToUser">>

  beforeEach(() => {
    pushes = []
    pushSpy = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId, updates) => {
      for (const update of updates) pushes.push({ userId, update })
    })
  })

  afterEach(() => {
    pushSpy.mockRestore()
  })

  const pushedTo = (userId: number, kind: Kind): Cursor[] =>
    pushes.filter((push) => push.userId === userId && push.update.update.oneofKind === kind).map((push) => cursorOf(push.update))

  test("a new message is pushed with the sequence it was stored under", async () => {
    const { owner, member, chat } = await createThread("push-seq-control")

    await sendMessage({ peerId: chatPeer(chat.id), message: "hello" }, testUtils.functionContext({ userId: owner.id }))

    const [row] = await stored(UpdateBucket.Chat, chat.id)
    expect(row?.update.oneofKind).toBe("newMessage")
    expect(pushedTo(member.id, "newMessage")).toEqual([{ kind: "newMessage", seq: row!.seq, date: row!.date }])
  })

  test("renaming a thread pushes chatInfo with its stored sequence", async () => {
    const { owner, member, chat } = await createThread("push-seq-rename")

    await updateChatInfo({ chatId: chat.id, title: "After" }, testUtils.functionContext({ userId: owner.id }))

    const [row] = await stored(UpdateBucket.Chat, chat.id)
    expect(row?.update.oneofKind).toBe("chatInfo")
    expect(row?.seq).toBe(1)
    expect(pushedTo(member.id, "chatInfo")).toEqual([{ kind: "chatInfo", seq: row!.seq, date: row!.date }])
  })

  test("moving a thread into a space pushes chatMoved with its stored sequence", async () => {
    const { owner, member, chat } = await createThread("push-seq-move")
    const space = await testUtils.createSpace("Push Seq Move")
    if (!space) throw new Error("Space not created")
    await db.insert(schema.members).values([
      { userId: owner.id, spaceId: space.id, role: "owner" },
      { userId: member.id, spaceId: space.id, role: "member" },
    ])

    await moveThread({ chatId: chat.id, spaceId: space.id }, testUtils.functionContext({ userId: owner.id }))

    const [row] = await stored(UpdateBucket.Chat, chat.id)
    expect(row?.update.oneofKind).toBe("chatMoved")
    expect(pushedTo(member.id, "chatMoved")).toEqual([{ kind: "chatMoved", seq: row!.seq, date: row!.date }])
  })

  test("setting auto-delete on a thread pushes every stored chat update without a hole", async () => {
    const { owner, member, chat } = await createThread("push-seq-auto-delete")

    await setChatAutoDelete(
      { peer: chatPeer(chat.id), period: 7 * DAY },
      testUtils.functionContext({ userId: owner.id }),
    )

    const rows = await stored(UpdateBucket.Chat, chat.id)
    // The same request stores the setting and then a service message, so the
    // service message always lands one past the setting.
    expect(rows.map((row) => row.update.oneofKind)).toEqual(["chatInfo", "newMessage"])
    const live = [...pushedTo(member.id, "chatInfo"), ...pushedTo(member.id, "newMessage")]
    expect(live).toEqual(rows.map((row) => ({ kind: row.update.oneofKind, seq: row.seq, date: row.date })))
  })

  test("setting auto-delete in a DM pushes no sequence, which belongs to a bucket each side names differently", async () => {
    const owner = await testUtils.createUser("push-seq-dm-owner@example.com")
    const member = await testUtils.createUser("push-seq-dm-member@example.com")
    const chat = await testUtils.createPrivateChat(owner, member)
    if (!chat) throw new Error("Chat not created")

    await setChatAutoDelete(
      { peer: { type: { oneofKind: "user", user: { userId: BigInt(member.id) } } }, period: 7 * DAY },
      testUtils.functionContext({ userId: owner.id }),
    )

    expect(pushedTo(member.id, "chatInfo")).toEqual([{ kind: "chatInfo", seq: undefined, date: undefined }])
  })

  // A person's own settings are stored in their user bucket. The live copy goes to their other
  // sessions and the returned copy to the session that made the change.
  const userBucketCases: {
    name: string
    kind: Kind
    storedKind: string
    run: (input: { chatId: number; userId: number }) => Promise<{ updates: Update[] }>
  }[] = [
    {
      name: "readMessages",
      kind: "updateReadMaxId",
      storedKind: "userReadMaxId",
      run: ({ chatId, userId }) =>
        readMessages({ peer: chatPeer(chatId), maxId: 1 }, testUtils.functionContext({ userId })),
    },
    {
      name: "collapseHistory",
      kind: "dialogCollapsedMaxId",
      storedKind: "userDialogCollapsedMaxId",
      run: ({ chatId, userId }) =>
        collapseHistory({ peerId: chatPeer(chatId), maxId: 1n }, testUtils.functionContext({ userId })),
    },
    {
      name: "updateDialogNotificationSettings",
      kind: "dialogNotificationSettings",
      storedKind: "userDialogNotificationSettings",
      run: ({ chatId, userId }) =>
        updateDialogNotificationSettings(
          { peerId: chatPeer(chatId), notificationSettings: { mode: DialogNotificationSettings_Mode.NONE } },
          testUtils.functionContext({ userId }),
        ),
    },
  ]

  for (const item of userBucketCases) {
    test(`user bucket: ${item.name} pushes ${item.kind} with its stored sequence`, async () => {
      const { owner, member, chat } = await createThread(`push-seq-${item.name.toLowerCase()}`)
      await db.insert(schema.messages).values({ chatId: chat.id, messageId: 1, fromId: owner.id, text: "one" })
      await db.update(schema.chats).set({ lastMsgId: 1, messageIdCounter: 1 }).where(eq(schema.chats.id, chat.id))

      const returned = await item.run({ chatId: chat.id, userId: member.id })

      const row = (await stored(UpdateBucket.User, member.id)).find(
        (candidate) => candidate.update.oneofKind === item.storedKind,
      )
      expect(row?.update.oneofKind as string | undefined).toBe(item.storedKind)
      expect(pushedTo(member.id, item.kind)).toEqual([{ kind: item.kind, seq: row!.seq, date: row!.date }])
      expect(returned.updates.filter((update) => update.update.oneofKind === item.kind).map(cursorOf))
        .toEqual([{ kind: item.kind, seq: row!.seq, date: row!.date }])
    })
  }

  // Apple apps before August 2026 count a markAsUnread's sequence against the chat, while it is
  // stored in the user's bucket. Its live copy goes out without one, as it always has.
  const unreadMarkCases: {
    name: string
    unreadMark: boolean
    run: (input: { chatId: number; userId: number }) => Promise<{ updates: Update[] }>
  }[] = [
    {
      name: "marking a chat unread",
      unreadMark: true,
      run: ({ chatId, userId }) => markAsUnread({ peer: chatPeer(chatId) }, testUtils.functionContext({ userId })),
    },
    {
      name: "a read that only clears the unread mark",
      unreadMark: false,
      run: ({ chatId, userId }) => readMessages({ peer: chatPeer(chatId) }, testUtils.functionContext({ userId })),
    },
  ]

  for (const item of unreadMarkCases) {
    test(`user bucket: ${item.name} stores the change and pushes markAsUnread without a sequence`, async () => {
      const { member, chat } = await createThread(`push-seq-unread-mark-${item.unreadMark}`)
      await db.update(schema.dialogs).set({ unreadMark: !item.unreadMark })
        .where(and(eq(schema.dialogs.chatId, chat.id), eq(schema.dialogs.userId, member.id)))

      const returned = await item.run({ chatId: chat.id, userId: member.id })

      const row = (await stored(UpdateBucket.User, member.id)).find(
        (candidate) => candidate.update.oneofKind === "userMarkAsUnread",
      )
      expect(row?.update).toMatchObject({ userMarkAsUnread: { unreadMark: item.unreadMark } })
      const live = [{ kind: "markAsUnread", seq: undefined, date: undefined }]
      expect(pushedTo(member.id, "markAsUnread")).toEqual(live)
      expect(returned.updates.map(cursorOf)).toEqual(live)
      expect(returned.updates[0]?.update).toMatchObject({ markAsUnread: { unreadMark: item.unreadMark } })
    })
  }

  test("reading a chat and its mentions pushes both in the order they were stored", async () => {
    const { owner, member, chat } = await createThread("push-seq-activity")
    await sendMessage(
      {
        peerId: chatPeer(chat.id),
        message: "@you look",
        entities: { entities: [{
          type: MessageEntity_Type.MENTION, offset: 0n, length: 4n,
          entity: { oneofKind: "mention", mention: { userId: BigInt(member.id) } },
        }] },
      },
      testUtils.functionContext({ userId: owner.id }),
    )
    const before = (await stored(UpdateBucket.User, member.id)).length
    pushes = []

    await readMessages({ peer: chatPeer(chat.id), readActivity: true }, testUtils.functionContext({ userId: member.id }))
    await waitForPostCommitHooks()

    const rows = (await stored(UpdateBucket.User, member.id)).slice(before)
    expect(rows.map((row) => row.update.oneofKind)).toEqual(["userReadMaxId", "userUnreadActivity"])
    // A client drops nothing and waits for nothing only when they arrive as stored.
    const live = pushes.filter((push) => push.userId === member.id && push.update.seq !== undefined)
    expect(live.map((push) => push.update.seq)).toEqual(rows.map((row) => row.seq))
  })

  test("turning on all notifications in a thread pushes the setting before the follow it leads to", async () => {
    const { member, chat } = await createThread("push-seq-notify-all")

    const returned = await updateDialogNotificationSettings(
      { peerId: chatPeer(chat.id), notificationSettings: { mode: DialogNotificationSettings_Mode.ALL } },
      testUtils.functionContext({ userId: member.id }),
    )

    const rows = await stored(UpdateBucket.User, member.id)
    expect(rows.map((row) => row.update.oneofKind).slice(0, 2))
      .toEqual(["userDialogNotificationSettings", "userDialogFollowMode"])
    expect(pushes.filter((push) => push.userId === member.id).map((push) => push.update.seq))
      .toEqual(rows.map((row) => row.seq))
    expect(returned.updates[0]?.update.oneofKind).toBe("dialogNotificationSettings")
  })

  test("archiving a chat pushes dialogArchived with its stored sequence", async () => {
    const { member, chat } = await createThread("push-seq-archive")

    await updateDialog({ peerThreadId: String(chat.id), archived: true }, {
      currentUserId: member.id, currentSessionId: 1, ip: undefined,
    })

    const [row] = await stored(UpdateBucket.User, member.id)
    expect(row?.update.oneofKind).toBe("userDialogArchived")
    expect(pushedTo(member.id, "dialogArchived")).toEqual([{ kind: "dialogArchived", seq: row!.seq, date: row!.date }])
  })

  test("a chat that leaves the archive for a new message is pushed with its stored sequence", async () => {
    const { owner, member, chat } = await createThread("push-seq-unarchive")
    await db.update(schema.dialogs).set({ archived: true })
      .where(and(eq(schema.dialogs.chatId, chat.id), eq(schema.dialogs.userId, member.id)))

    await sendMessage({ peerId: chatPeer(chat.id), message: "hello" }, testUtils.functionContext({ userId: owner.id }))
    await waitForPostCommitHooks()

    const row = (await stored(UpdateBucket.User, member.id)).find((entry) => entry.update.oneofKind === "userDialogArchived")
    expect(row).toBeDefined()
    expect(pushedTo(member.id, "dialogArchived")).toEqual([{ kind: "dialogArchived", seq: row!.seq, date: row!.date }])
  })

  for (const [name, change] of [["read", readMessages], ["mark", markAsUnread]] as const) {
    test(`a ${name} that was stored succeeds when the card in the parent can't be refreshed`, async () => {
      const { owner, member, chat } = await createThread(`push-seq-card-${name}`)
      await db.insert(schema.messages).values({ chatId: chat.id, messageId: 1, fromId: owner.id, text: "anchor" })
      const [reply] = await db.insert(schema.chats).values({
        type: "thread", title: "Re: anchor", publicThread: false, createdBy: owner.id,
        parentChatId: chat.id, parentMessageId: 1,
      }).returning()
      if (!reply) throw new Error("Reply thread not created")
      await db.insert(schema.messages).values({ chatId: reply.id, messageId: 1, fromId: owner.id, text: "reply" })
      await db.update(schema.chats).set({ lastMsgId: 1, messageIdCounter: 1 }).where(eq(schema.chats.id, reply.id))
      await db.insert(schema.dialogs).values({ chatId: reply.id, userId: member.id })
      const insert = UpdatesModel.insertUpdate
      const refresh = spyOn(UpdatesModel, "insertUpdate").mockImplementation(async (...args) => {
        if (args[1].bucket === UpdateBucket.Chat) throw new Error("card refresh failed")
        return insert.apply(UpdatesModel, args)
      })
      try {
        const { updates } = await change({ peer: chatPeer(reply.id) }, testUtils.functionContext({ userId: member.id }))
        await applicationBackgroundWork.waitForIdle()
        expect(refresh.mock.calls.some(([, input]) => input.bucket === UpdateBucket.Chat)).toBe(true)
        expect(updates).toHaveLength(1)
      } finally {
        refresh.mockRestore()
      }
    })
  }

  test("user bucket: following a reply thread pushes dialogFollowMode with its stored sequence", async () => {
    const { owner, member, chat } = await createThread("push-seq-follow")
    await db.insert(schema.messages).values({ chatId: chat.id, messageId: 1, fromId: owner.id, text: "anchor" })
    const [reply] = await db
      .insert(schema.chats)
      .values({
        type: "thread",
        title: "Re: anchor",
        publicThread: false,
        createdBy: owner.id,
        parentChatId: chat.id,
        parentMessageId: 1,
      })
      .returning()
    if (!reply) throw new Error("Reply thread not created")

    await updateDialogFollowMode(
      { peerId: chatPeer(reply.id), followMode: DialogFollowMode.FOLLOWING },
      testUtils.functionContext({ userId: member.id }),
    )

    const row = (await stored(UpdateBucket.User, member.id)).find(
      (candidate) => candidate.update.oneofKind === "userDialogFollowMode",
    )
    expect(row?.update.oneofKind).toBe("userDialogFollowMode")
    expect(pushedTo(member.id, "dialogFollowMode")).toEqual([
      { kind: "dialogFollowMode", seq: row!.seq, date: row!.date },
    ])
  })
})
