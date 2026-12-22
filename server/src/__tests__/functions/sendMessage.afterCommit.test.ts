import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test"
import { MessageEntity_Type, type InputPeer, type Update } from "@inline-chat/protocol/core"
import { and, eq } from "drizzle-orm"
import { setupTestDatabase, teardownTestDatabase, testUtils } from "../setup"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { sendMultiMedia } from "@in/server/functions/messages.sendMultiMedia"
import type { FunctionContext } from "@in/server/functions/_types"
import { db } from "@in/server/db"
import { chats, dialogs, files, messages, photos, photoSizes, urlPreview, users } from "@in/server/db/schema"
import type { DbChat, DbUser } from "@in/server/db/schema"
import { MessageModel } from "@in/server/db/models/messages"
import { UsersModel } from "@in/server/db/models/users"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { BotUpdateProjector } from "@in/server/modules/botUpdates/projector"
import * as dialogFollow from "@in/server/modules/dialogFollow"
import * as subthreads from "@in/server/modules/subthreads"
import * as threadAutoFollow from "@in/server/modules/threadAutoFollow"
import * as threadTitles from "@in/server/modules/threadTitles"
import { deliveryLimits } from "@in/server/modules/message/delivery/limits"
import { RealtimeUpdates } from "@in/server/realtime/message"

/**
 * Once the message row is committed the send has happened. Nothing that runs afterwards may fail the
 * RPC, and one step failing may not take the others with it.
 */

const runId = Date.now()
let index = 0
const email = (label: string) => `${label}-${runId}-${index++}@example.com`

type Fixture = { sender: DbUser; recipient: DbUser; chat: DbChat; peerId: InputPeer; context: FunctionContext }

async function dm(): Promise<Fixture> {
  const sender = (await testUtils.createUser(email("sender")))!
  const recipient = (await testUtils.createUser(email("recipient")))!
  const chat = (await testUtils.createPrivateChat(sender, recipient))!
  return {
    sender,
    recipient,
    chat,
    peerId: { type: { oneofKind: "user", user: { userId: BigInt(recipient.id) } } },
    context: testUtils.functionContext({ userId: sender.id, sessionId: 1 }),
  }
}

/** A private thread between two people. */
async function thread() {
  const sender = (await testUtils.createUser(email("sender")))!
  const other = (await testUtils.createUser(email("other")))!
  const chat = (await testUtils.createChat(null, "Thread", "thread", false, sender.id))!
  for (const user of [sender, other]) await testUtils.addParticipant(chat.id, user.id)
  const send = (message: string) =>
    sendMessage(
      { peerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } }, message },
      testUtils.functionContext({ userId: sender.id, sessionId: 1 }),
    )
  return { sender, other, chat, send }
}

/** Holds the recipient's `users` row, as a history clear or another send to them does. */
async function holdingUserRow<T>(userId: number, work: () => Promise<T>): Promise<T> {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const holder = db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update")
    held.resolve()
    await release.promise
  })
  await held.promise
  try {
    return await work()
  } finally {
    release.resolve()
    await holder
  }
}

function recordPushes() {
  const pushes: { userId: number; updates: Update[]; skipSessionId: number | undefined }[] = []
  spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId, updates, options) => {
    pushes.push({ userId, updates, skipSessionId: options?.skipSessionId })
  })
  const pushed = (userId: number, kind: Update["update"]["oneofKind"]) =>
    pushes.filter((push) => push.userId === userId && push.updates.some((update) => update.update.oneofKind === kind))
  return { pushed, received: (userId: number, kind: Update["update"]["oneofKind"]) => pushed(userId, kind).length > 0 }
}

/** What a bot does when a message arrives: look up whether it follows the thread. */
function recordFollowModeOnArrival(chat: DbChat, bot: DbUser) {
  const arrival: { followMode?: string | null } = {}
  spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId, updates) => {
    if (userId !== bot.id || !updates.some((update) => update.update.oneofKind === "newMessage")) return
    const [dialog] = await db.select().from(dialogs).where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, bot.id)))
    arrival.followMode = dialog?.followMode ?? null
  })
  return arrival
}

/** A stored link preview whose author has a picture. */
async function previewWithAuthorPhoto(ownerId: number): Promise<{ previewId: bigint; authorPhotoId: bigint }> {
  const [file] = await db.insert(files).values({ fileUniqueId: `INP_author_${runId}_${index++}`, userId: ownerId }).returning()
  const [photo] = await db.insert(photos).values({ format: "jpeg" }).returning()
  await db.insert(photoSizes).values({ photoId: photo!.id, fileId: file!.id, size: "f" })
  const [preview] = await db.insert(urlPreview).values({ authorPhotoId: photo!.id }).returning()
  return { previewId: BigInt(preview!.id), authorPhotoId: BigInt(photo!.id) }
}

const authorPhotoIds = (updates: Update[]) =>
  updates.flatMap(({ update }) => {
    if (update.oneofKind !== "messageAttachment") return []
    const attachment = update.messageAttachment.attachment?.attachment
    return attachment?.oneofKind === "urlPreview" ? [attachment.urlPreview.authorPhoto?.id] : []
  })

describe("a committed send", () => {
  const testLimits = { ...deliveryLimits }
  beforeAll(async () => {
    // As in production: these tests hold rows past the limit.
    Object.assign(deliveryLimits, { followBeforeMessage: 6_000, dialogsBeforeMessage: 500, parentCardBeforeReturn: 500 })
    await setupTestDatabase()
  })
  afterEach(async () => {
    await applicationBackgroundWork.waitForIdle()
    mock.restore()
  })
  afterAll(async () => {
    Object.assign(deliveryLimits, testLimits)
    await teardownTestDatabase()
  })

  test("reaches the recipient and succeeds while their row stays locked past the lock timeout", async () => {
    const { sender, recipient, chat, peerId, context } = await dm()
    const { received } = recordPushes()
    const projected = spyOn(BotUpdateProjector, "messageCreated")

    const outcome = await holdingUserRow(recipient.id, () =>
      sendMessage({ peerId, message: "hello", randomId: 71n }, context).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      ),
    )

    const [stored] = await db.select().from(messages)
      .where(and(eq(messages.chatId, chat.id), eq(messages.fromId, sender.id)))
    expect(stored).toBeDefined()
    expect(outcome).not.toHaveProperty("error")
    expect(received(recipient.id, "newMessage")).toBe(true)
    expect(projected).toHaveBeenCalledTimes(1)
  }, 20_000)

  test("does not make the recipient wait for their busy row to get the message", async () => {
    const { recipient, peerId, context } = await dm()
    const { received } = recordPushes()

    await holdingUserRow(recipient.id, async () => {
      const sending = sendMessage({ peerId, message: "hello", randomId: 72n }, context).catch(() => undefined)
      const deadline = Date.now() + 2_000
      while (!received(recipient.id, "newMessage") && Date.now() < deadline) await Bun.sleep(10)
      expect(received(recipient.id, "newMessage")).toBe(true)
      void sending
    })
  }, 20_000)

  test("still opens the chat for the recipient once their row is free", async () => {
    const { recipient, chat, peerId, context } = await dm()
    await db.insert(dialogs).values({ chatId: chat.id, userId: recipient.id, open: false })
    const { received } = recordPushes()

    await holdingUserRow(recipient.id, async () => {
      await sendMessage({ peerId, message: "hello", randomId: 73n }, context).catch(() => undefined)
    })
    await applicationBackgroundWork.waitForIdle()

    const [dialog] = await db.select().from(dialogs)
      .where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, recipient.id)))
    expect(dialog?.open).toBe(true)
    expect(received(recipient.id, "chatOpen")).toBe(true)
  }, 30_000)

  test("opens the chat for everyone else while one recipient's row stays locked", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const { chat, other: busy, send } = await thread()
    const free = (await testUtils.createUser(email("free")))!
    const archiver = (await testUtils.createUser(email("archiver")))!
    for (const user of [free, archiver]) await testUtils.addParticipant(chat.id, user.id)
    await db.insert(dialogs).values([
      { chatId: chat.id, userId: busy.id, open: false, archived: true, followMode: "following" },
      { chatId: chat.id, userId: free.id, open: false, followMode: "following" },
      { chatId: chat.id, userId: archiver.id, archived: true },
    ])
    const dialogOf = async (user: DbUser) =>
      (await db.select().from(dialogs).where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, user.id))))[0]
    const { received } = recordPushes()

    await holdingUserRow(busy.id, async () => {
      await send("hello")
      // One lock timeout for the attempt with everyone, and before a second one could end.
      const deadline = Date.now() + 8_000
      while (!received(free.id, "chatOpen") && Date.now() < deadline) await Bun.sleep(20)
      expect((await dialogOf(free))?.open).toBe(true)
      expect(received(free.id, "chatOpen")).toBe(true)
      expect(received(busy.id, "chatOpen")).toBe(false)
    })
    await applicationBackgroundWork.waitForIdle()

    expect((await dialogOf(busy))?.open).toBe(true)
    expect((await dialogOf(archiver))?.archived).toBe(false)
  }, 30_000)

  test("a lookup that keeps failing keeps a thread closed only for the people it was for", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const failures = [
      { fails: "repliedTo", lookup: () => spyOn(MessageModel, "getSenderIdForMessage") },
      { fails: "follower", lookup: () => spyOn(dialogFollow, "getFollowingDialogUserIds") },
    ] as const
    for (const { fails, lookup } of failures) {
      const { chat, sender, other: repliedTo } = await thread()
      const mentioned = (await testUtils.createUser(email("mentioned")))!
      const follower = (await testUtils.createUser(email("follower")))!
      for (const user of [mentioned, follower]) await testUtils.addParticipant(chat.id, user.id)
      const peerId: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } }
      await sendMessage({ peerId, message: "a question" }, testUtils.functionContext({ userId: repliedTo.id, sessionId: 1 }))
      await applicationBackgroundWork.waitForIdle()
      const [question] = await db.select().from(messages).where(eq(messages.chatId, chat.id))
      // Closed and out of sight for all three, and only one of them follows the thread.
      await db.delete(dialogs).where(eq(dialogs.chatId, chat.id))
      await db.insert(dialogs).values([
        { chatId: chat.id, userId: repliedTo.id, open: false, followMode: "unfollowed" },
        { chatId: chat.id, userId: mentioned.id, open: false, followMode: "unfollowed" },
        { chatId: chat.id, userId: follower.id, open: false, followMode: "following" },
      ])
      const { received } = recordPushes()
      const failing = lookup().mockRejectedValue(new Error("connection lost"))

      const entity = { oneofKind: "mention", mention: { userId: BigInt(mentioned.id) } } as const
      await sendMessage(
        {
          peerId,
          message: "@them an answer",
          replyToMessageId: BigInt(question!.messageId),
          entities: { entities: [{ type: MessageEntity_Type.MENTION, offset: 0n, length: 5n, entity }] },
        },
        testUtils.functionContext({ userId: sender.id, sessionId: 1 }),
      )
      await applicationBackgroundWork.waitForIdle()
      failing.mockRestore()

      const opened = Object.entries({ repliedTo, mentioned, follower }).filter(([, user]) => received(user.id, "chatOpen"))
      expect(opened.map(([name]) => name)).toEqual(["repliedTo", "mentioned", "follower"].filter((name) => name !== fails))
      const open = await db.select().from(dialogs).where(and(eq(dialogs.chatId, chat.id), eq(dialogs.open, true)))
      expect(open.map((dialog) => dialog.userId)).toEqual(expect.arrayContaining(opened.map(([, user]) => user.id)))
    }
  }, 30_000)

  test("leaves a chat closed for a recipient who read the message before the opening could be repeated", async () => {
    const { recipient, chat, peerId, context } = await dm()
    const theirDialog = and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, recipient.id))
    await db.insert(dialogs).values({ chatId: chat.id, userId: recipient.id, open: false })
    const { received } = recordPushes()

    await holdingUserRow(recipient.id, async () => {
      await sendMessage({ peerId, message: "hello", randomId: 75n }, context)
      expect(received(recipient.id, "newMessage")).toBe(true)
      const [stored] = await db.select().from(messages).where(eq(messages.chatId, chat.id))
      await db.update(dialogs).set({ readInboxMaxId: stored!.messageId }).where(theirDialog)
      // Past the lock timeout, so the first try has failed.
      await Bun.sleep(5_200)
    })
    await applicationBackgroundWork.waitForIdle()

    expect((await db.select().from(dialogs).where(theirDialog))[0]?.open).toBe(false)
    expect(received(recipient.id, "chatOpen")).toBe(false)
  }, 30_000)

  test("a busy bot follows a thread before the thread's first message reaches it", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const { chat, sender, other: bot, send } = await thread()
    await db.update(users).set({ bot: true }).where(eq(users.id, bot.id))
    const arrival = recordFollowModeOnArrival(chat, bot)

    let sending: Promise<unknown> | undefined
    await holdingUserRow(bot.id, async () => {
      sending = send("find flights")
      await Bun.sleep(1_200)
    })
    await sending
    expect(sender.id).not.toBe(bot.id)
    expect(arrival.followMode).toBe("following")
  }, 30_000)

  test("a bot that can't follow a thread in time gets its first message once it does, and holds up nobody else", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const projected = spyOn(BotUpdateProjector, "messageCreated")
    const { chat, sender, other: bot, send } = await thread()
    await db.update(users).set({ bot: true }).where(eq(users.id, bot.id))
    const { received } = recordPushes()

    let arrival: { followMode?: string | null } = {}
    await holdingUserRow(bot.id, async () => {
      // Answers past the limit, and past the lock timeout of the first try.
      await send("find flights")
      expect(received(sender.id, "newMessage")).toBe(true)
      expect(received(bot.id, "newMessage")).toBe(false)
      expect(projected).not.toHaveBeenCalled()
      arrival = recordFollowModeOnArrival(chat, bot)
    })
    await applicationBackgroundWork.waitForIdle()
    expect(arrival.followMode).toBe("following")
    expect(projected).toHaveBeenCalledTimes(1)
  }, 30_000)

  test("a bot also waits while the thread's new followers are still being looked up", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const { chat, sender, other: bot, send } = await thread()
    await db.update(users).set({ bot: true }).where(eq(users.id, bot.id))
    const { received } = recordPushes()
    const lookUp = threadAutoFollow.resolveThreadAutoFollowUserIds
    const slow = Promise.withResolvers<void>()
    spyOn(threadAutoFollow, "resolveThreadAutoFollowUserIds").mockImplementation(async (input) => {
      await slow.promise
      return lookUp(input)
    })

    const { followBeforeMessage } = deliveryLimits
    deliveryLimits.followBeforeMessage = 100
    try {
      await send("find flights")
    } finally {
      deliveryLimits.followBeforeMessage = followBeforeMessage
    }
    expect(received(sender.id, "newMessage")).toBe(true)
    expect(received(bot.id, "newMessage")).toBe(false)

    const arrival = recordFollowModeOnArrival(chat, bot)
    slow.resolve()
    await applicationBackgroundWork.waitForIdle()
    expect(arrival.followMode).toBe("following")
  }, 20_000)

  test("a bot that can't be told from a person still gets a thread's first message only once it follows", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const lookUp = threadAutoFollow.resolveThreadAutoFollowUserIds
    spyOn(threadAutoFollow, "resolveThreadAutoFollowUserIds").mockImplementation(async (input) => {
      const userIds = await lookUp(input)
      // It needs to know the bots too: only what comes after it fails.
      spyOn(threadAutoFollow, "getBotUserIds").mockRejectedValue(new Error("connection lost"))
      return userIds
    })
    const projected = spyOn(BotUpdateProjector, "messageCreated")
    const { chat, sender, other: bot, send } = await thread()
    await db.update(users).set({ bot: true }).where(eq(users.id, bot.id))
    const { received } = recordPushes()

    let arrival: { followMode?: string | null } = {}
    const { followBeforeMessage } = deliveryLimits
    deliveryLimits.followBeforeMessage = 100
    try {
      await holdingUserRow(bot.id, async () => {
        await send("find flights")
        expect(received(sender.id, "newMessage")).toBe(true)
        expect(received(bot.id, "newMessage")).toBe(false)
        expect(projected).not.toHaveBeenCalled()
        arrival = recordFollowModeOnArrival(chat, bot)
      })
    } finally {
      deliveryLimits.followBeforeMessage = followBeforeMessage
    }
    await applicationBackgroundWork.waitForIdle()
    expect(arrival.followMode).toBe("following")
    expect(projected).toHaveBeenCalledTimes(1)
  }, 30_000)

  test.each(["finding who follows", "storing the bot's follow"])(
    "a bot gets a thread's first message only once it follows, also when %s failed on every early try",
    async (fails) => {
      spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
      const projected = spyOn(BotUpdateProjector, "messageCreated")
      const { chat, other: bot, send } = await thread()
      await db.update(users).set({ bot: true }).where(eq(users.id, bot.id))
      const arrival = recordFollowModeOnArrival(chat, bot)
      // As many as a step tries.
      let failures = 3
      const failAtFirst = () => {
        if (failures-- > 0) throw new Error("connection lost")
      }
      const lookUp = threadAutoFollow.resolveThreadAutoFollowUserIds
      const store = dialogFollow.setDialogFollowModeForUsers
      if (fails === "finding who follows") {
        spyOn(threadAutoFollow, "resolveThreadAutoFollowUserIds").mockImplementation(async (input) => {
          failAtFirst()
          return lookUp(input)
        })
      } else {
        spyOn(dialogFollow, "setDialogFollowModeForUsers").mockImplementation(async (input) => {
          if (input.userIds.includes(bot.id)) failAtFirst()
          return store(input)
        })
      }

      await send("find flights")
      await applicationBackgroundWork.waitForIdle()

      expect(failures).toBeLessThan(0)
      expect(arrival.followMode).toBe("following")
      expect(projected).toHaveBeenCalledTimes(1)
    },
    30_000,
  )

  test.each(["finding who follows", "storing the follow"])(
    "a person follows a thread in the end when %s failed on every early try, with no bot in it",
    async (fails) => {
      spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
      const { sender, other, chat, send } = await thread()
      const { pushed } = recordPushes()
      // As many as a step tries.
      let failures = 3
      const failAtFirst = () => {
        if (failures-- > 0) throw new Error("connection lost")
      }
      const lookUp = threadAutoFollow.resolveThreadAutoFollowUserIds
      const store = dialogFollow.setDialogFollowModeForUsers
      if (fails === "finding who follows") {
        spyOn(threadAutoFollow, "resolveThreadAutoFollowUserIds").mockImplementation(async (input) => {
          failAtFirst()
          return lookUp(input)
        })
      } else {
        spyOn(dialogFollow, "setDialogFollowModeForUsers").mockImplementation(async (input) => {
          if (input.userIds.includes(sender.id)) failAtFirst()
          return store(input)
        })
      }

      await send("find flights")
      await applicationBackgroundWork.waitForIdle()

      expect(failures).toBeLessThan(0)
      const [dialog] = await db
        .select()
        .from(dialogs)
        .where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, sender.id)))
      expect(dialog?.followMode).toBe("following")
      expect(pushed(other.id, "newMessage")).toHaveLength(1)
    },
    30_000,
  )

  test("a bot still gets a thread's first message when nobody can say who follows it", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    spyOn(threadAutoFollow, "resolveThreadAutoFollowUserIds").mockRejectedValue(new Error("connection lost"))
    const { other: bot, send } = await thread()
    await db.update(users).set({ bot: true }).where(eq(users.id, bot.id))
    const { pushed } = recordPushes()

    await send("find flights")
    await applicationBackgroundWork.waitForIdle()

    expect(pushed(bot.id, "newMessage")).toHaveLength(1)
  }, 30_000)

  test("a person doesn't wait for a thread's followers when telling bots apart fails once", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    spyOn(threadAutoFollow, "getBotUserIds").mockRejectedValueOnce(new Error("connection lost"))
    const { other, send } = await thread()
    const { received } = recordPushes()
    const lookUp = threadAutoFollow.resolveThreadAutoFollowUserIds
    const slow = Promise.withResolvers<void>()
    spyOn(threadAutoFollow, "resolveThreadAutoFollowUserIds").mockImplementation(async (input) => {
      await slow.promise
      return lookUp(input)
    })

    const { followBeforeMessage } = deliveryLimits
    deliveryLimits.followBeforeMessage = 100
    try {
      await send("find flights")
      expect(received(other.id, "newMessage")).toBe(true)
    } finally {
      deliveryLimits.followBeforeMessage = followBeforeMessage
      slow.resolve()
    }
  }, 20_000)

  test("tells the recipient a thread left their archive even when showing it in the list fails at first", async () => {
    spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined)
    const { chat, sender, other: recipient, send } = await thread()
    const parent = (await testUtils.createChat(null, "Parent", "thread", false, sender.id))!
    await db.update(chats).set({ parentChatId: parent.id }).where(eq(chats.id, chat.id))
    await db.insert(dialogs).values({ chatId: chat.id, userId: recipient.id, archived: true, chatListHidden: true })
    const { received } = recordPushes()
    const show = spyOn(subthreads, "promoteLinkedSubthreadDialogsToChatList").mockRejectedValueOnce(new Error("lock timeout"))

    await send("hello")
    await applicationBackgroundWork.waitForIdle()

    const [dialog] = await db.select().from(dialogs).where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, recipient.id)))
    expect(dialog).toMatchObject({ archived: false, chatListHidden: null })
    expect(show).toHaveBeenCalledTimes(2)
    expect(received(recipient.id, "dialogArchived")).toBe(true)
    expect(received(recipient.id, "chatOpen")).toBe(true)
  }, 30_000)

  test("a random id already used in another chat is refused instead of reporting that chat's message", async () => {
    const first = await dm()
    const third = (await testUtils.createUser(email("third")))!
    const other = (await testUtils.createPrivateChat(first.sender, third))!
    recordPushes()

    await sendMessage({ peerId: first.peerId, message: "for the first chat", randomId: 74n }, first.context)
    const second = sendMessage({
      peerId: { type: { oneofKind: "user", user: { userId: BigInt(third.id) } } },
      message: "for the other chat",
      randomId: 74n,
    }, first.context)

    await expect(second).rejects.toThrow()
    expect(await db.select().from(messages).where(eq(messages.chatId, other.id))).toHaveLength(0)
  })

  test("an album whose random ids belong to another chat is refused", async () => {
    const first = await dm()
    const third = (await testUtils.createUser(email("third")))!
    await testUtils.createPrivateChat(first.sender, third)
    recordPushes()
    for (const randomId of [81n, 82n]) await sendMessage({ peerId: first.peerId, message: "one", randomId }, first.context)

    await expect(sendMultiMedia({
      peerId: { type: { oneofKind: "user", user: { userId: BigInt(third.id) } } },
      groupedId: 9n,
      items: [{ randomId: 81n, photoId: 1n }, { randomId: 82n, photoId: 2n }],
    }, first.context)).rejects.toThrow()
  })

  test("is delivered a moment later when its recipients can't be looked up", async () => {
    const { recipient, peerId, context } = await dm()
    const { received } = recordPushes()
    spyOn(UsersModel, "getActiveUserIds").mockRejectedValueOnce(new Error("database unavailable"))

    const { updates } = await sendMessage({ peerId, message: "hello", randomId: 75n }, context)
    expect(updates.map((update) => update.update.oneofKind)).toEqual(["updateMessageId", "newMessage"])

    await applicationBackgroundWork.waitForIdle()
    expect(received(recipient.id, "newMessage")).toBe(true)
  })

  test("one recipient's failed push does not keep it from the others", async () => {
    const { sender, recipient, peerId, context } = await dm()
    const reached: number[] = []
    spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId) => {
      if (userId === sender.id) throw new Error("socket closed")
      reached.push(userId)
    })

    const { updates } = await sendMessage({ peerId, message: "hello", randomId: 76n }, context)
    expect(updates).toHaveLength(2)
    expect(reached).toContain(recipient.id)
  })

  test("its link preview reaches everyone whole, the sender's other devices included", async () => {
    const { sender, recipient, peerId, context } = await dm()
    const { previewId, authorPhotoId } = await previewWithAuthorPhoto(sender.id)
    const { pushed } = recordPushes()

    const { updates } = await sendMessage(
      { peerId, message: "look", randomId: 77n, messageAttachments: [{ urlPreviewId: previewId }] },
      context,
    )

    expect(authorPhotoIds(updates)).toEqual([authorPhotoId])
    const toRecipient = pushed(recipient.id, "messageAttachment")
    expect(toRecipient.flatMap((push) => authorPhotoIds(push.updates))).toEqual([authorPhotoId])
    const toSender = pushed(sender.id, "messageAttachment")
    expect(toSender.flatMap((push) => authorPhotoIds(push.updates))).toEqual([authorPhotoId])
    expect(toSender[0]?.skipSessionId).toBe(context.currentSessionId)
  })
})
