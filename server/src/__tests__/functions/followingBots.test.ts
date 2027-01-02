import {
  DialogFollowMode,
  MessageEntity_Type,
  type InputPeer,
  type MessageEntities,
  type Update,
} from "@inline-chat/protocol/core"
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { chats, dialogs, members, userGroupMembers, userGroups, users, type DbChat, type DbUser } from "@in/server/db/schema"
import { addChatParticipant } from "@in/server/functions/messages.addChatParticipant"
import { createChat } from "@in/server/functions/messages.createChat"
import { createSubthread } from "@in/server/functions/messages.createSubthread"
import { removeChatParticipant } from "@in/server/functions/messages.removeChatParticipant"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { updateChatVisibility } from "@in/server/functions/messages.updateChatVisibility"
import { updateDialogFollowMode } from "@in/server/functions/messages.updateDialogFollowMode"
import { getUpdates } from "@in/server/functions/updates.getUpdates"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { encodeAgentThreadContext } from "@in/server/modules/agentConfiguration"
import { publishSpaceMemberRemoval, removeSpaceMember } from "@in/server/modules/spaces/spaceMemberRemoval"
import * as threadTitles from "@in/server/modules/threadTitles"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { setupTestLifecycle, testUtils } from "../setup"

describe("which bots take a thread's messages", () => {
  setupTestLifecycle()

  let owner: DbUser
  let alice: DbUser
  let scout: DbUser
  let chief: DbUser
  let pushes: { userId: number; update: Update; skipSessionId: number | undefined }[] = []
  const spies: { mockRestore: () => void }[] = []

  beforeEach(async () => {
    const create = (label: string) => testUtils.createUser(`following-${label}-${crypto.randomUUID()}@example.com`)
    const createBot = async (label: string) => {
      const user = await create(label)
      const [bot] = await db
        .update(users)
        .set({ bot: true, botCreatorId: owner.id })
        .where(eq(users.id, user.id))
        .returning()
      return bot!
    }
    owner = await create("owner")
    alice = await create("alice")
    scout = await createBot("scout")
    chief = await createBot("chief")
    pushes = []
    spies.push(
      spyOn(threadTitles, "maybeScheduleThreadTitleGeneration").mockImplementation(() => undefined),
      spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId, updates, options) => {
        for (const update of updates) pushes.push({ userId, update, skipSessionId: options?.skipSessionId })
      }),
    )
  })

  afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()))

  const as = (user: DbUser) => testUtils.functionContext({ userId: user.id, sessionId: 1 })
  const peerOf = (chatId: number): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } })

  async function createThread(members: DbUser[], fields?: Partial<DbChat>): Promise<DbChat> {
    const chat = await testUtils.createChat(null, "Following", "thread", false, members[0]!.id)
    if (!chat) throw new Error("Thread not created")
    for (const member of members) await testUtils.addParticipant(chat.id, member.id)
    if (fields) await db.update(chats).set(fields).where(eq(chats.id, chat.id))
    return chat
  }

  /** "@scout @chief text": one name for each bot, then the words. */
  function naming(bots: DbUser[], words: string) {
    const entities: MessageEntities = { entities: [] }
    let text = ""
    for (const bot of bots) {
      entities.entities.push({
        type: MessageEntity_Type.MENTION,
        offset: BigInt(text.length),
        length: 4n,
        entity: { oneofKind: "mention", mention: { userId: BigInt(bot.id) } },
      })
      text += "@bot "
    }
    return { message: text + words, entities }
  }

  const send = async (from: DbUser, chatId: number, message: { message: string; entities?: MessageEntities }) => {
    const result = await sendMessage({ peerId: peerOf(chatId), ...message }, as(from))
    await applicationBackgroundWork.waitForIdle()
    return result
  }

  const shownTo = async (user: DbUser, chatId: number) => {
    const [chat] = await db.select().from(chats).where(eq(chats.id, chatId))
    const ids = async (encoded: { followingBots?: { userIds: bigint[] } | undefined } | undefined) =>
      encoded?.followingBots?.userIds.map(Number)
    const one = await ids(await Encoders.chatForUser(chat!, { encodingForUserId: user.id }))
    // Every way a chat is sent says the same.
    expect(await ids((await Encoders.chatsForUser([chat!], { encodingForUserId: user.id }))[0])).toEqual(one)
    expect(await ids((await Encoders.chatForUsers(chat!, [user.id])).get(user.id))).toEqual(one)
    return one
  }

  const followChanges = (updates: Update[]) =>
    updates.flatMap(({ seq, update }) =>
      update.oneofKind === "chatInfo" && update.chatInfo.followingBots
        ? [{ seq, userIds: update.chatInfo.followingBots.userIds.map(Number) }]
        : [],
    )
  const pushedTo = (user: DbUser) => pushes.filter((push) => push.userId === user.id).map((push) => push.update)

  test("the bots an opening message names, told right after the message", async () => {
    const chat = await createThread([owner, alice, scout, chief])
    expect(await shownTo(owner, chat.id)).toEqual([])

    const { updates } = await send(owner, chat.id, naming([chief, scout], "compare these"))

    const both = [scout.id, chief.id].sort((a, b) => a - b)
    expect(await shownTo(owner, chat.id)).toEqual(both)
    expect(await shownTo(alice, chat.id)).toEqual(both)
    for (const heard of [updates, pushedTo(alice), pushedTo(scout)]) {
      const inThread = heard.filter(({ update }) => update.oneofKind === "newMessage" || update.oneofKind === "chatInfo")
      expect(inThread.map(({ update }) => update.oneofKind)).toEqual(["newMessage", "chatInfo"])
      expect(inThread.map(({ seq }) => seq)).toEqual([1, 2])
      expect(followChanges(heard)).toEqual([{ seq: 2, userIds: both }])
    }
    // The sender's other sessions hear of it as they hear of the message.
    const own = pushes.filter((push) => push.userId === owner.id)
    const skippedFor = (kind: string) => own.filter(({ update }) => update.update.oneofKind === kind).map((push) => push.skipSessionId)
    expect(skippedFor("chatInfo")).toEqual(skippedFor("newMessage"))
  })

  test("a bot named later answers once and changes nothing", async () => {
    const chat = await createThread([owner, scout, chief])
    await send(owner, chat.id, naming([chief], "plan the launch"))
    pushes = []

    const { updates } = await send(owner, chat.id, naming([scout], "what is churn?"))

    expect(await shownTo(owner, chat.id)).toEqual([chief.id])
    expect(followChanges([...updates, ...pushedTo(owner), ...pushedTo(chief)])).toEqual([])
  })

  test("people talking have none, and a DM doesn't say", async () => {
    const chat = await createThread([owner, alice, scout])
    await send(owner, chat.id, { message: "hi all" })
    expect(await shownTo(owner, chat.id)).toEqual([])

    const [minUserId, maxUserId] = [owner.id, scout.id].sort((a, b) => a - b)
    const [dm] = await db.insert(chats).values({ type: "private", minUserId, maxUserId }).returning()
    expect(await shownTo(owner, dm!.id)).toBeUndefined()
  })

  test("a thread bound to a bot, or made by it, is that bot's until it stops following", async () => {
    const bound = await createThread([owner, alice, scout], {
      agentContext: encodeAgentThreadContext({ botUserId: BigInt(scout.id) }),
    })
    const { chat: made } = await createChat(
      { title: "Update", isPublic: false, participants: [scout, owner, alice].map(({ id }) => ({ userId: BigInt(id) })) },
      as(scout),
    )
    expect(made.followingBots?.userIds).toEqual([BigInt(scout.id)])
    for (const chat of [{ id: bound.id }, { id: Number(made.id) }]) {
      expect(await shownTo(owner, chat.id)).toEqual([scout.id])
      pushes = []

      await updateDialogFollowMode({ peerId: peerOf(chat.id), followMode: DialogFollowMode.UNFOLLOWED }, as(scout))
      expect(await shownTo(owner, chat.id)).toEqual([])
      expect(followChanges(pushedTo(owner)).map(({ userIds }) => userIds)).toEqual([[]])

      await updateDialogFollowMode({ peerId: peerOf(chat.id), followMode: DialogFollowMode.FOLLOWING }, as(scout))
      expect(await shownTo(owner, chat.id)).toEqual([scout.id])
      expect(followChanges(pushedTo(owner)).map(({ userIds }) => userIds)).toEqual([[], [scout.id]])
    }
  })

  test("a bot taken out of its thread is gone, and back when it is added again", async () => {
    const chat = await createThread([owner, alice, scout])
    await send(owner, chat.id, naming([scout], "find flights"))
    pushes = []

    await removeChatParticipant({ chatId: chat.id, userId: scout.id }, as(owner))
    expect(await shownTo(owner, chat.id)).toEqual([])
    await addChatParticipant({ chatId: chat.id, userId: scout.id }, as(owner))
    expect(await shownTo(owner, chat.id)).toEqual([scout.id])
    expect(followChanges(pushedTo(alice)).map(({ userIds }) => userIds)).toEqual([[], [scout.id]])

    // Someone who never took its messages changes nothing.
    pushes = []
    await removeChatParticipant({ chatId: chat.id, userId: alice.id }, as(owner))
    await addChatParticipant({ chatId: chat.id, userId: chief.id }, as(owner))
    expect(followChanges(pushedTo(owner))).toEqual([])
  })

  test("the opening mention of the thread's own bot changes nothing", async () => {
    const chat = await createThread([owner, scout], { agentContext: encodeAgentThreadContext({ botUserId: BigInt(scout.id) }) })

    const { updates } = await send(owner, chat.id, naming([scout], "find flights"))

    expect(await shownTo(owner, chat.id)).toEqual([scout.id])
    expect(followChanges([...updates, ...pushedTo(owner), ...pushedTo(scout)])).toEqual([])
  })

  test("a reply thread in a bot's DM is the bot's for its owner only", async () => {
    const replyThreadInDm = async (person: DbUser) => {
      const dm = await testUtils.createPrivateChat(person, scout)
      await testUtils.createTestMessage({ messageId: 1, chatId: dm!.id, fromId: person.id, text: "my own words" })
      const fields = { type: "thread" as const, parentChatId: dm!.id, parentMessageId: 1, createdBy: person.id }
      const [chat] = await db.insert(chats).values(fields).returning()
      return chat!
    }
    const own = await replyThreadInDm(owner)
    expect(await shownTo(owner, own.id)).toEqual([scout.id])
    expect(await shownTo(alice, (await replyThreadInDm(alice)).id)).toEqual([])

    await updateDialogFollowMode({ peerId: peerOf(own.id), followMode: DialogFollowMode.UNFOLLOWED }, as(scout))
    expect(await shownTo(owner, own.id)).toEqual([])
  })

  describe("in a space", () => {
    let spaceId: number

    beforeEach(async () => {
      const space = await testUtils.createSpace("Following")
      spaceId = space!.id
      await db.insert(members).values([
        { spaceId, userId: owner.id, role: "owner" },
        ...[alice, scout, chief].map(({ id }) => ({ spaceId, userId: id, role: "member" as const })),
      ])
    })

    async function createSpaceThread(isPublic: boolean, people: DbUser[]): Promise<DbChat> {
      const chat = await testUtils.createChat(spaceId, "Following", "thread", isPublic, owner.id)
      if (!chat) throw new Error("Thread not created")
      for (const person of isPublic ? [] : people) await testUtils.addParticipant(chat.id, person.id)
      await db.insert(dialogs).values(people.map(({ id }) => ({ chatId: chat.id, userId: id, spaceId }))).onConflictDoNothing()
      return chat
    }

    test("a bot that leaves the space leaves its threads there", async () => {
      const chat = await createSpaceThread(true, [owner, alice, scout, chief])
      await send(owner, chat.id, naming([scout, chief], "find flights"))
      const quiet = await createSpaceThread(true, [owner, alice, scout])
      pushes = []

      const removal = await removeSpaceMember({
        spaceId,
        userId: scout.id,
        spaceNotFound: () => new Error("no space"),
        memberNotFound: () => new Error("no member"),
      })
      await publishSpaceMemberRemoval(removal)
      await applicationBackgroundWork.waitForIdle()

      expect(await shownTo(owner, chat.id)).toEqual([chief.id])
      expect(followChanges(pushedTo(alice)).map(({ userIds }) => userIds)).toEqual([[chief.id]])
      expect(await shownTo(owner, quiet.id)).toEqual([])
    })

    test("a bot that reads a thread through a group comes and goes with it", async () => {
      const [group] = await db.insert(userGroups).values({ spaceId, name: "Helpers", createdBy: owner.id }).returning()
      await db.insert(userGroupMembers).values({ groupId: group!.id, userId: scout.id })
      const chat = await createSpaceThread(false, [owner, alice, scout])
      await send(owner, chat.id, naming([scout], "find flights"))
      await removeChatParticipant({ chatId: chat.id, userId: scout.id }, as(owner))
      pushes = []

      await addChatParticipant({ chatId: chat.id, groupId: group!.id }, as(owner))
      expect(await shownTo(owner, chat.id)).toEqual([scout.id])
      await removeChatParticipant({ chatId: chat.id, groupId: group!.id }, as(owner))
      expect(await shownTo(owner, chat.id)).toEqual([])

      expect(followChanges(pushedTo(alice)).map(({ userIds }) => userIds)).toEqual([[scout.id], []])
    })

    test("a thread made private without its bot says so to those who were offline", async () => {
      const chat = await createSpaceThread(true, [owner, alice, scout])
      await send(owner, chat.id, naming([scout], "find flights"))

      await updateChatVisibility(
        { chatId: chat.id, isPublic: false, participants: [owner.id, alice.id] },
        { currentUserId: owner.id, currentSessionId: 1 },
      )

      expect(await shownTo(owner, chat.id)).toEqual([])
      const { updates } = await getUpdates(
        {
          bucket: { type: { oneofKind: "chat", chat: { peerId: peerOf(chat.id) } } },
          startSeq: 0n,
          seqEnd: 0n,
          totalLimit: 100,
          limit: 0,
        },
        as(alice),
      )
      expect(followChanges(updates).map(({ userIds }) => userIds)).toEqual([[scout.id], []])
    })
  })

  test("a reply thread on a bot's message comes with the bot, and starts at no missed update", async () => {
    const parent = await createThread([owner, alice, scout])
    await send(scout, parent.id, { message: "the build failed" })
    pushes = []

    const { chat } = await createSubthread({ parentChatId: BigInt(parent.id), parentMessageId: 1n }, as(owner))

    expect(chat.followingBots?.userIds).toEqual([BigInt(scout.id)])
    const [row] = await db.select().from(chats).where(eq(chats.id, Number(chat.id)))
    expect(chat.seq).toBe(row?.updateSeq ?? 0)
    expect(followChanges(pushes.map((push) => push.update))).toEqual([])

    const { updates } = await send(owner, Number(chat.id), { message: "why?" })
    expect(followChanges(updates)).toEqual([])
    expect(await shownTo(owner, Number(chat.id))).toEqual([scout.id])
  })

  test("someone who was offline catches up on it", async () => {
    const chat = await createThread([owner, alice, scout])
    await send(owner, chat.id, naming([scout], "find flights"))

    const { updates } = await getUpdates(
      {
        bucket: { type: { oneofKind: "chat", chat: { peerId: peerOf(chat.id) } } },
        startSeq: 0n,
        seqEnd: 0n,
        totalLimit: 100,
        limit: 0,
      },
      as(alice),
    )
    expect(followChanges(updates)).toEqual([{ seq: 2, userIds: [scout.id] }])
  })
})
