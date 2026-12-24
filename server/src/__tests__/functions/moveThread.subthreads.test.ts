import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { and, eq, inArray, sql } from "drizzle-orm"
import { Effect } from "effect"
import {
  ChatListKind,
  DialogNotificationSettings_Mode,
  type Update,
  type UpdateChatOpen,
} from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import * as schema from "@in/server/db/schema"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { ChatModel } from "@in/server/db/models/chats"
import { addChatParticipant } from "@in/server/functions/messages.addChatParticipant"
import { clearChatHistory } from "@in/server/functions/messages.clearChatHistory"
import { collapseHistory } from "@in/server/functions/messages.collapseHistory"
import { createChat } from "@in/server/functions/messages.createChat"
import { createSubthread } from "@in/server/functions/messages.createSubthread"
import { deleteChat } from "@in/server/functions/messages.deleteChat"
import { createDialogFolder } from "@in/server/functions/messages.dialogFolders"
import { getChats } from "@in/server/functions/messages.getChats"
import { moveThread } from "@in/server/functions/messages.moveThread"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { showInChatList as showInChatListForReal } from "@in/server/functions/messages.showInChatList"
import { updateChatInfo } from "@in/server/functions/messages.updateChatInfo"
import { updateDialogNotificationSettings } from "@in/server/functions/messages.updateDialogNotificationSettings"
import { updateDialogOpen } from "@in/server/functions/messages.updateDialogOpen"
import { updateDialogTranslation } from "@in/server/functions/messages.updateDialogTranslation"
import { getUpdates } from "@in/server/functions/updates.getUpdates"
import { deleteMember } from "@in/server/functions/space.deleteMember"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { chatTitleHash } from "@in/server/modules/encryption/chatTitleStorage"
import { DIALOG_FOLLOWING, setDialogFollowModeForUsers } from "@in/server/modules/dialogFollow"
import { authorizeLiveDeliveries } from "@in/server/modules/internalMessaging/liveAuthorization"
import { MAX_LIVE_UPDATES } from "@in/server/modules/internalMessaging/liveDelivery"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { queueFirstMessageExperience } from "@in/server/modules/subthreadParentMaterialization"
import { ensureLinkedSubthreadDialogs } from "@in/server/modules/subthreads"
import { createUserGroup } from "@in/server/modules/userGroups"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import * as threadLinks from "@in/server/modules/threadGraph/links"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { trackBackgroundWork } from "../background"
import { setupTestLifecycle, testUtils } from "../setup"

const background = trackBackgroundWork()
const replyLinkSpy = spyOn(threadLinks, "materializeReplyThreadLink").mockImplementation(
  background.wrap(threadLinks.materializeReplyThreadLink),
)
afterEach(() => background.drain())
afterAll(() => replyLinkSpy.mockRestore())

const as = (user: { id: number }) => testUtils.functionContext({ userId: user.id })
const chatPeer = (chatId: number) => ({ type: { oneofKind: "chat" as const, chat: { chatId: BigInt(chatId) } } })

async function loadChat(chatId: number): Promise<schema.DbChat> {
  const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, chatId))
  if (!chat) throw new Error(`Chat ${chatId} not found`)
  return chat
}

const canOpen = async (chatId: number, user: { id: number }) =>
  AccessGuards.hasChatAccess(await loadChat(chatId), user.id)

/** A private parent, a titled child and a child of that child, all made by the real creation path. */
async function threadFamily(spaceId: number | null, creator: schema.DbUser, others: schema.DbUser[]) {
  const people = [creator, ...others]
  const created = await createChat(
    {
      title: "Parent",
      isPublic: false,
      ...(spaceId !== null ? { spaceId: BigInt(spaceId) } : {}),
      participants: people.map((user) => ({ userId: BigInt(user.id) })),
    },
    as(creator),
  )
  const parentId = Number(created.chat.id)
  await testUtils.createTestMessage({ chatId: parentId, messageId: 1, fromId: creator.id, text: "anchor" })
  const child = await createSubthread(
    { parentChatId: BigInt(parentId), parentMessageId: 1n, title: "Child" },
    as(creator),
  )
  const childId = Number(child.chat.id)
  const grandchild = await createSubthread({ parentChatId: BigInt(childId), title: "Grandchild" }, as(creator))
  return { parentId, childId, grandchildId: Number(grandchild.chat.id) }
}

async function setup(roles: Record<string, "owner" | "admin" | "member">) {
  const space = await testUtils.createSpace("Move Subthreads")
  if (!space) throw new Error("Failed to create space")
  const people: Record<string, schema.DbUser> = {}
  for (const [name, role] of Object.entries(roles)) {
    const user = await testUtils.createUser(`move-subthreads-${name}@example.com`)
    await db.insert(schema.members).values({ spaceId: space.id, userId: user.id, role })
    people[name] = user
  }
  return { space, person: (name: string) => {
    const user = people[name]
    if (!user) throw new Error(`No user ${name}`)
    return user
  } }
}

const showInChatList = (chatId: number, userId: number) =>
  db.update(schema.dialogs).set({ chatListHidden: null })
    .where(and(eq(schema.dialogs.chatId, chatId), eq(schema.dialogs.userId, userId)))

describe("messages.moveThread with subthreads", () => {
  setupTestLifecycle()

  let restoreEncryption: (() => void) | undefined
  afterEach(() => {
    restoreEncryption?.()
    restoreEncryption = undefined
  })

  describe("around a move", () => {
    test("a subthread is created in its parent's space, at any depth", async () => {
      const { space, person } = await setup({ creator: "member" })
      const inSpace = await threadFamily(space.id, person("creator"), [])
      const atHome = await threadFamily(null, person("creator"), [])

      for (const id of Object.values(inSpace)) expect((await loadChat(id)).spaceId).toBe(space.id)
      for (const id of Object.values(atHome)) expect((await loadChat(id)).spaceId).toBeNull()
    })

    test("a subthread created after the move follows the new home and is readable by people added later", async () => {
      const { space, person } = await setup({ creator: "member", other: "member" })
      const outsider = await testUtils.createUser("move-subthreads-late@example.com")
      const { parentId } = await threadFamily(space.id, person("creator"), [person("other")])
      await moveThread({ chatId: parentId, spaceId: null }, as(person("creator")))
      await testUtils.addParticipant(parentId, outsider.id)

      const later = await createSubthread({ parentChatId: BigInt(parentId), title: "Later" }, as(person("creator")))
      expect((await loadChat(Number(later.chat.id))).spaceId).toBeNull()
      expect(await canOpen(Number(later.chat.id), outsider)).toBe(true)
    })

    test("stored access is recomputed for the whole subtree, and titles stay readable", async () => {
      const { space, person } = await setup({ creator: "member", other: "member" })
      const family = await threadFamily(null, person("creator"), [person("other")])
      await moveThread({ chatId: family.parentId, spaceId: space.id }, as(person("creator")))

      const ids = Object.values(family)
      const projected = await getEffectiveChatAccessUserIds(db, ids)
      const stored = await db.select().from(schema.chatAccess).where(inArray(schema.chatAccess.chatId, ids))
      for (const id of ids) {
        expect(stored.filter((row) => row.chatId === id).map((row) => row.userId).sort())
          .toEqual([...(projected.get(id) ?? [])].sort())
        expect(projected.get(id)?.size).toBe(2)
      }
      expect((await loadChat(family.childId)).title).toBe("Child")
      expect((await loadChat(family.grandchildId)).title).toBe("Grandchild")
    })

    test("a move writes no per-user event about a subthread", async () => {
      const { space, person } = await setup({ creator: "member", other: "member" })
      const family = await threadFamily(space.id, person("creator"), [person("other")])
      const userRows = () => db.select().from(schema.updates).where(eq(schema.updates.bucket, UpdateBucket.User))
      const before = (await userRows()).length
      await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))
      expect((await userRows()).length).toBe(before)
    })

    test("in a thread that was always in the space, leaving ends a subthread grant for good", async () => {
      const { space, person } = await setup({ owner: "owner", creator: "member", helper: "member" })
      const { parentId } = await threadFamily(space.id, person("creator"), [person("helper")])
      const child = await createSubthread({ parentChatId: BigInt(parentId), title: "Helper child" }, as(person("helper")))
      const childId = Number(child.chat.id)
      expect(await canOpen(childId, person("helper"))).toBe(true)
      await Effect.runPromise(deleteMember(
        { spaceId: BigInt(space.id), userId: BigInt(person("helper").id), blockJoin: false }, as(person("owner")),
      ))
      await db.insert(schema.members).values({ spaceId: space.id, userId: person("helper").id, role: "member" })
      expect(await canOpen(childId, person("helper"))).toBe(false)
    })

    // What happens, not necessarily what should: a thread refuses to move when a
    // participant isn't a member, but nobody looks at the subthreads' own people.
    test("a person only in a subthread and not in the space loses it silently on a move into the space", async () => {
      const { space, person } = await setup({ creator: "member" })
      const guest = await testUtils.createUser("move-subthreads-guest@example.com")
      const { parentId, childId } = await threadFamily(null, person("creator"), [])
      await testUtils.addParticipant(childId, guest.id)
      expect(await canOpen(childId, guest)).toBe(true)
      await moveThread({ chatId: parentId, spaceId: space.id }, as(person("creator")))
      expect(await canOpen(childId, guest)).toBe(false)
      const told = await db.select().from(schema.updates).where(and(
        eq(schema.updates.bucket, UpdateBucket.User), eq(schema.updates.entityId, guest.id),
      ))
      expect(told).toHaveLength(0)
    })
  })

  test("the list entry of someone who lost the thread moves along, so it is right when they are added again", async () => {
    const { space, person } = await setup({ owner: "owner", creator: "member", reader: "member" })
    const { parentId } = await threadFamily(space.id, person("creator"), [])
    const { group } = await createUserGroup(
      { spaceId: space.id, name: "Readers", userIds: [person("reader").id] }, as(person("owner")),
    )
    await addChatParticipant({ chatId: parentId, groupId: Number(group.id) }, as(person("creator")))
    await updateDialogOpen({ peerId: chatPeer(parentId), open: true }, as(person("reader")))
    const entry = async () => (await db.select().from(schema.dialogs)
      .where(and(eq(schema.dialogs.chatId, parentId), eq(schema.dialogs.userId, person("reader").id))))[0]
    expect(await entry()).toMatchObject({ spaceId: space.id, open: true })

    await moveThread({ chatId: parentId, spaceId: null }, as(person("creator")))
    expect(await entry()).toMatchObject({ spaceId: null, open: true })

    // Leaving the space deletes the entries of its threads, and this is no longer one of them.
    await addChatParticipant({ chatId: parentId, userId: person("reader").id }, as(person("creator")))
    await Effect.runPromise(deleteMember(
      { spaceId: BigInt(space.id), userId: BigInt(person("reader").id), blockJoin: false }, as(person("owner")),
    ))
    expect(await canOpen(parentId, person("reader"))).toBe(true)
    expect(await entry()).toMatchObject({ spaceId: null, open: true })
  })

  test("someone who loses one subthread still hears live where the others went", async () => {
    const { space, person } = await setup({ owner: "owner", creator: "member", reader: "member" })
    const { parentId, childId, grandchildId } = await threadFamily(space.id, person("creator"), [])
    const { group } = await createUserGroup(
      { spaceId: space.id, name: "Readers", userIds: [person("reader").id] }, as(person("owner")),
    )
    await addChatParticipant({ chatId: childId, groupId: Number(group.id) }, as(person("creator")))
    await testUtils.addParticipant(grandchildId, person("reader").id)
    for (const chatId of [childId, grandchildId]) {
      await showInChatListForReal({ peerId: chatPeer(chatId) }, as(person("reader")))
    }
    const moved = await admittedMoves(person("reader").id, () =>
      moveThread({ chatId: parentId, spaceId: null }, as(person("creator"))))

    expect(await canOpen(childId, person("reader"))).toBe(false)
    expect(moved).toEqual([[grandchildId]])
  })

  test("more listed subthreads than one push between servers holds go out in several", async () => {
    const { space, person } = await setup({ creator: "member" })
    const { parentId } = await threadFamily(null, person("creator"), [])
    const many = await db.insert(schema.chats).values(Array.from({ length: MAX_LIVE_UPDATES + 6 }, (_, index) => ({
      type: "thread" as const, title: `Child ${index}`, publicThread: false, createdBy: person("creator").id,
      parentChatId: parentId,
    }))).returning({ id: schema.chats.id })
    await db.insert(schema.dialogs).values(many.map(({ id }) => ({ chatId: id, userId: person("creator").id })))
    const moved = (await admittedMoves(person("creator").id, () =>
      moveThread({ chatId: parentId, spaceId: space.id }, as(person("creator"))))).slice(1)

    expect(moved.map((chatIds) => chatIds.length)).toEqual([MAX_LIVE_UPDATES, 6])
    expect(moved.flat()).toEqual(many.map(({ id }) => id))
  })

  test("home to space: subthreads take the space, a number there, its title lookup and dialog space", async () => {
    const encryption = process.env["CONTENT_ENCRYPTION_WRITES"]
    process.env["CONTENT_ENCRYPTION_WRITES"] = "true"
    restoreEncryption = () => {
      if (encryption === undefined) delete process.env["CONTENT_ENCRYPTION_WRITES"]
      else process.env["CONTENT_ENCRYPTION_WRITES"] = encryption
    }
    const { space, person } = await setup({ creator: "member", other: "member" })
    const family = await threadFamily(null, person("creator"), [person("other")])
    await moveThread({ chatId: family.parentId, spaceId: space.id }, as(person("creator")))

    const parent = await loadChat(family.parentId)
    const child = await loadChat(family.childId)
    const grandchild = await loadChat(family.grandchildId)
    const dialogs = await db.select().from(schema.dialogs)
      .where(inArray(schema.dialogs.chatId, [family.childId, family.grandchildId]))

    expect(parent.spaceId).toBe(space.id)
    expect({
      child: child.spaceId,
      grandchild: grandchild.spaceId,
      dialogSpaces: [...new Set(dialogs.map((dialog) => dialog.spaceId))],
      distinctNumbers: new Set([parent.threadNumber, child.threadNumber, grandchild.threadNumber]).size,
      parentTitleLookup: parent.titleHash?.equals(chatTitleHash("Parent", { spaceId: space.id })),
      childTitleLookup: child.titleHash?.equals(chatTitleHash("Child", { spaceId: space.id })),
    }).toEqual({
      child: space.id,
      grandchild: space.id,
      dialogSpaces: [space.id],
      distinctNumbers: 3,
      parentTitleLookup: true,
      childTitleLookup: true,
    })
  })

  test("home to space: a listed subthread is listed as a space thread, like its parent", async () => {
    const { space, person } = await setup({ creator: "member" })
    const family = await threadFamily(null, person("creator"), [])
    await showInChatList(family.childId, person("creator").id)
    await moveThread({ chatId: family.parentId, spaceId: space.id }, as(person("creator")))

    const list = await getChats(
      { limit: 50, filter: { kinds: [ChatListKind.SPACE_THREAD], spaceIds: [] } } as never,
      as(person("creator")),
    )
    expect(list.chats.map((chat) => Number(chat.id)).sort()).toEqual([family.parentId, family.childId].sort())
  })

  test("home to space: leaving the space ends a grant on a subthread, also after joining again", async () => {
    const { space, person } = await setup({ owner: "owner", creator: "member", helper: "member" })
    const parent = await createChat({
      title: "Parent", isPublic: false,
      participants: [{ userId: BigInt(person("creator").id) }, { userId: BigInt(person("helper").id) }],
    }, as(person("creator")))
    const parentId = Number(parent.chat.id)
    // The helper starts the subthread, so they are its direct participant.
    const child = await createSubthread({ parentChatId: BigInt(parentId), title: "Child" }, as(person("helper")))
    const childId = Number(child.chat.id)
    await moveThread({ chatId: parentId, spaceId: space.id }, as(person("creator")))

    await Effect.runPromise(deleteMember(
      { spaceId: BigInt(space.id), userId: BigInt(person("helper").id), blockJoin: false }, as(person("owner")),
    ))
    expect(await canOpen(childId, person("helper"))).toBe(false)

    await db.insert(schema.members).values({ spaceId: space.id, userId: person("helper").id, role: "member" })
    // The removal ended their place in the parent; the subthread must not be a way back in.
    expect(await canOpen(parentId, person("helper"))).toBe(false)
    expect(await canOpen(childId, person("helper"))).toBe(false)
  })

  test("space to home: someone added to the moved thread can open its older subthreads", async () => {
    const { space, person } = await setup({ creator: "member" })
    const outsider = await testUtils.createUser("move-subthreads-outsider@example.com")
    const family = await threadFamily(space.id, person("creator"), [])
    await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))
    await testUtils.addParticipant(family.parentId, outsider.id)

    expect(await canOpen(family.parentId, outsider)).toBe(true)
    expect(await canOpen(family.childId, outsider)).toBe(true)
    expect(await canOpen(family.grandchildId, outsider)).toBe(true)
  })

  test("space to home: a participant who leaves the old space keeps the thread and its subthreads", async () => {
    const { space, person } = await setup({ owner: "owner", creator: "member" })
    const family = await threadFamily(space.id, person("creator"), [])
    await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))
    await Effect.runPromise(deleteMember(
      { spaceId: BigInt(space.id), userId: BigInt(person("creator").id), blockJoin: false }, as(person("owner")),
    ))

    expect(await canOpen(family.parentId, person("creator"))).toBe(true)
    expect(await canOpen(family.childId, person("creator"))).toBe(true)
  })

  test("space to home: clearing the old space's history leaves the moved subthreads alone", async () => {
    const { space, person } = await setup({ owner: "owner", creator: "member" })
    const family = await threadFamily(space.id, person("creator"), [])
    await testUtils.createTestMessage({
      chatId: family.childId, messageId: 1, fromId: person("creator").id, text: "a reply",
    })
    await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))
    await clearChatHistory(
      { spaceId: space.id, keepLastDays: 0, deleteReplyThreads: false }, as(person("owner")),
    )

    const left = (chatId: number) =>
      db.select({ id: schema.messages.messageId }).from(schema.messages).where(eq(schema.messages.chatId, chatId))
    expect(await left(family.parentId)).toHaveLength(1)
    expect(await left(family.childId)).toHaveLength(1)
  })

  test("space to home: an admin of the old space who isn't in the thread can't delete its subthread", async () => {
    const { space, person } = await setup({ admin: "admin", creator: "member" })
    const family = await threadFamily(space.id, person("creator"), [])
    await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))

    const attempt = async (chatId: number) =>
      deleteChat({ peer: chatPeer(chatId) } as never, as(person("admin"))).then(() => "deleted", () => "refused")
    expect(await canOpen(family.childId, person("admin"))).toBe(false)
    expect(await attempt(family.parentId)).toBe("refused")
    expect(await attempt(family.grandchildId)).toBe("refused")
  })

  test("space to home: a moved subthread's title is free again in the old space", async () => {
    const { space, person } = await setup({ creator: "member" })
    const family = await threadFamily(space.id, person("creator"), [])
    await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))

    const create = (title: string) => createChat({
      title, isPublic: false, spaceId: BigInt(space.id), participants: [{ userId: BigInt(person("creator").id) }],
    }, as(person("creator"))).then(() => "created", (error: Error) => error.message)
    expect(await create("Parent")).toBe("created")
    expect(await create("Child")).toBe("created")
  })

  test("people hear live about a subthread they list, and nothing is stored for the others", async () => {
    const { space, person } = await setup({ creator: "member", other: "member" })
    const family = await threadFamily(null, person("creator"), [person("other")])
    const subthreadIds = [family.childId, family.grandchildId]
    await showInChatList(family.childId, person("creator").id)
    await db.insert(schema.dialogs)
      .values({ chatId: family.childId, userId: person("other").id, chatListHidden: true })
      .onConflictDoUpdate({
        target: [schema.dialogs.chatId, schema.dialogs.userId], set: { chatListHidden: true },
      })
    const subthreadRows = () => db.select().from(schema.updates).where(and(
      eq(schema.updates.bucket, UpdateBucket.Chat), inArray(schema.updates.entityId, subthreadIds),
    ))
    const [rowsBefore, dialogsBefore] = [await subthreadRows(), await dialogOwners(subthreadIds)]
    const pushed: { userId: number; chatId: number; spaceId: number; sequenced: boolean }[] = []
    const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId: number, updates: Update[]) => {
      for (const { update, seq } of updates) {
        if (update.oneofKind !== "chatMoved") continue
        const chat = update.chatMoved.chat
        pushed.push({ userId, chatId: Number(chat?.id), spaceId: Number(chat?.spaceId), sequenced: seq !== undefined })
      }
    })
    try {
      await moveThread({ chatId: family.parentId, spaceId: space.id }, as(person("creator")))
    } finally {
      push.mockRestore()
    }

    const parentPush = { chatId: family.parentId, spaceId: space.id, sequenced: true }
    expect(pushed).toHaveLength(3)
    expect(pushed).toEqual(expect.arrayContaining([
      { userId: person("creator").id, ...parentPush },
      { userId: person("other").id, ...parentPush },
      { userId: person("creator").id, chatId: family.childId, spaceId: space.id, sequenced: false },
    ]))
    // A stored row would make every participant's app fetch, and Apple's then list, a thread they never opened.
    expect(await subthreadRows()).toEqual(rowsBefore)
    expect(await dialogOwners(subthreadIds)).toEqual(dialogsBefore)
  })

  test("the live copy of a subthread is read after the move, so it can't undo a rename that came first", async () => {
    const { space, person } = await setup({ creator: "member" })
    const family = await threadFamily(null, person("creator"), [])
    await showInChatList(family.childId, person("creator").id)
    const encode = Encoders.chatForUsers
    // The parent is encoded between the commit and the subthreads' own push.
    const encoding = spyOn(Encoders, "chatForUsers").mockImplementation(async (chat, userIds) => {
      if (chat.id === family.parentId) {
        await updateChatInfo({ chatId: family.childId, title: "Renamed" }, as(person("creator")))
      }
      return encode(chat, userIds)
    })
    const titles: (string | undefined)[] = []
    const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (_userId: number, updates: Update[]) => {
      for (const { update } of updates) {
        if (update.oneofKind === "chatMoved" && Number(update.chatMoved.chat?.id) === family.childId) {
          titles.push(update.chatMoved.chat?.title)
        }
      }
    })
    try {
      await moveThread({ chatId: family.parentId, spaceId: space.id }, as(person("creator")))
    } finally {
      push.mockRestore()
      encoding.mockRestore()
    }
    expect(titles).toEqual(["Renamed"])
  })

  test("someone who was away gets a subthread they listed in its present place", async () => {
    const { space, person } = await setup({ creator: "member" })
    const family = await threadFamily(null, person("creator"), [])
    await showInChatListForReal({ peerId: chatPeer(family.childId) }, as(person("creator")))
    await moveThread({ chatId: family.parentId, spaceId: space.id }, as(person("creator")))

    const opened = (await replayUser(person("creator"))).flatMap(({ update }) =>
      update.oneofKind === "chatOpen" && Number(update.chatOpen.chat?.id) === family.childId ? [update.chatOpen] : [])
    const child = await loadChat(family.childId)
    expect(opened.length).toBeGreaterThan(0)
    for (const { chat, dialog } of opened) {
      expect({ space: chat?.spaceId, number: chat?.number, dialogSpace: dialog?.spaceId, title: chat?.title }).toEqual({
        space: BigInt(space.id), number: child.threadNumber!, dialogSpace: BigInt(space.id), title: "Child",
      })
    }
  })

  test("a dialog made from a chat that has moved since takes the chat's present space", async () => {
    const { space, person } = await setup({ creator: "member", first: "member", second: "member" })
    const family = await threadFamily(space.id, person("creator"), [person("first"), person("second")])
    const loadedBefore = await loadChat(family.childId)
    await moveThread({ chatId: family.parentId, spaceId: null }, as(person("creator")))
    expect(loadedBefore.spaceId).toBe(space.id)

    const { createdDialogs } = await ensureLinkedSubthreadDialogs({ chat: loadedBefore, userIds: [person("first").id] })
    const { dialogs } = await setDialogFollowModeForUsers({
      chat: loadedBefore, userIds: [person("second").id], followMode: DIALOG_FOLLOWING, pushRealtime: false,
    })
    expect([...createdDialogs, ...dialogs].map((dialog) => [dialog.userId, dialog.spaceId])).toEqual([
      [person("first").id, null], [person("second").id, null],
    ])
  })

  // Every way to open a chat's first dialog loads the chat before it writes the dialog.
  const firstDialogs: Record<string, (peerId: ReturnType<typeof chatPeer>, user: { id: number }) => Promise<unknown>> = {
    "list it": (peerId, user) => showInChatListForReal({ peerId }, as(user)),
    "collapse its history": (peerId, user) => collapseHistory({ peerId, maxId: 1n }, as(user)),
    "translate it": (peerId, user) => updateDialogTranslation({ peerId, enabled: true }, as(user)),
    "mute it": (peerId, user) => updateDialogNotificationSettings(
      { peerId, notificationSettings: { mode: DialogNotificationSettings_Mode.NONE } }, as(user),
    ),
    "keep it open": (peerId, user) => updateDialogOpen({ peerId, open: true }, as(user)),
  }
  for (const [name, change] of Object.entries(firstDialogs)) {
    test(`a thread that moves while someone is about to ${name}: their dialog has its present space`, async () => {
      const { space, person } = await setup({ creator: "member", reader: "member" })
      const { parentId, childId } = await threadFamily(space.id, person("creator"), [person("reader")])
      await testUtils.createTestMessage({ chatId: childId, messageId: 1, fromId: person("creator").id, text: "first" })
      await db.update(schema.chats).set({ lastMsgId: 1 }).where(eq(schema.chats.id, childId))
      await db.delete(schema.dialogs)
        .where(and(eq(schema.dialogs.chatId, childId), eq(schema.dialogs.userId, person("reader").id)))
      const load = ChatModel.getChatFromInputPeerUnchecked
      let raced = false
      const loading = spyOn(ChatModel, "getChatFromInputPeerUnchecked").mockImplementation(async (...args) => {
        const loaded = await load(...args)
        if (loaded.id === childId && !raced) {
          raced = true
          await moveThread({ chatId: parentId, spaceId: null }, as(person("creator")))
        }
        return loaded
      })
      const opened: UpdateChatOpen[] = []
      const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (_userId: number, updates: Update[]) => {
        for (const { update } of updates) if (update.oneofKind === "chatOpen") opened.push(update.chatOpen)
      })
      try {
        await change(chatPeer(childId), person("reader"))
      } finally {
        push.mockRestore()
        loading.mockRestore()
      }
      expect(raced).toBe(true)
      const [dialog] = await db.select().from(schema.dialogs)
        .where(and(eq(schema.dialogs.chatId, childId), eq(schema.dialogs.userId, person("reader").id)))
      expect(dialog).toMatchObject({ spaceId: null })
      // Apps refuse an open whose chat and dialog name different spaces, and so does catching up.
      for (const { chat, dialog: sent } of opened) expect([chat?.spaceId, sent?.spaceId]).toEqual([undefined, undefined])
      const caughtUp = await replayUser(person("reader"))
      expect(caughtUp.filter(({ update }) => update.oneofKind === "chatOpen")).toHaveLength(opened.length)
      if (name === "list it") expect(opened).toHaveLength(1)
    })
  }

  test("a folder entry read later doesn't put a subthread back in the space it left", async () => {
    const { space, person } = await setup({ creator: "member" })
    const { parentId, childId } = await threadFamily(space.id, person("creator"), [])
    await showInChatListForReal({ peerId: chatPeer(childId) }, as(person("creator")))
    await createDialogFolder({ title: "Mine", peers: [chatPeer(childId)] }, as(person("creator")))
    await moveThread({ chatId: parentId, spaceId: null }, as(person("creator")))

    const filed = (await replayUser(person("creator"))).flatMap(({ update }) =>
      update.oneofKind === "dialogFolder" ? update.dialogFolder.dialogs : [])
    expect(filed.map((dialog) => [Number(dialog.chatId), dialog.spaceId])).toEqual([[childId, undefined]])
  })

  test("subthreads by different people get numbers from each person when they move home", async () => {
    const { space, person } = await setup({ creator: "member", helper: "member" })
    const { parentId, childId, grandchildId } = await threadFamily(space.id, person("creator"), [person("helper")])
    const helped = Number((await createSubthread(
      { parentChatId: BigInt(parentId), title: "Helper child" }, as(person("helper")),
    )).chat.id)
    const next = async (user: schema.DbUser) => (await db.select({ number: schema.users.nextThreadNumber })
      .from(schema.users).where(eq(schema.users.id, user.id)))[0]!.number
    const [creatorNext, helperNext] = [await next(person("creator")), await next(person("helper"))]
    await moveThread({ chatId: parentId, spaceId: null }, as(person("creator")))

    const numbers = async (ids: number[]) => (await Promise.all(ids.map(loadChat))).map((chat) => chat.threadNumber)
    expect(await numbers([parentId, childId, grandchildId])).toEqual([creatorNext, creatorNext + 1, creatorNext + 2])
    expect(await numbers([helped])).toEqual([helperNext])
    expect(await next(person("creator"))).toBe(creatorNext + 3)
    expect(await next(person("helper"))).toBe(helperNext + 1)
  })

  test("a subthread created while its parent is moving follows the parent", async () => {
    const { space, person } = await setup({ creator: "member" })
    const { parentId } = await threadFamily(space.id, person("creator"), [])
    let creating: ReturnType<typeof createSubthread> | undefined
    await db.transaction(async (tx) => {
      await tx.update(schema.chats).set({ spaceId: null, threadNumber: null }).where(eq(schema.chats.id, parentId))
      // Starts from the committed parent, which is still in the space, and has to wait for this one.
      creating = createSubthread({ parentChatId: BigInt(parentId), title: "Meanwhile" }, as(person("creator")))
      creating.catch(() => {})
      await waitForLockWaiter()
    })
    expect((await loadChat(Number((await creating!).chat.id))).spaceId).toBeNull()
  })

  test("a subthread's first message while its parent is moving still puts one card in the parent", async () => {
    const { space, person } = await setup({ creator: "member" })
    const { parentId, side } = await sideTopic(space.id, person("creator"))
    const canAccess = AccessGuards.hasChatAccess
    let attempts = 0
    // Only the move checks the parent in a transaction. It has locked the parent and nothing under it yet.
    const checking = spyOn(AccessGuards, "hasChatAccess").mockImplementation(async (...args) => {
      if (args[2] !== undefined && args[0].id === parentId && ++attempts === 1) {
        await sendMessage({ peerId: chatPeer(side), message: "first" }, as(person("creator")))
        await waitForLockWaiter()
      }
      return canAccess(...args)
    })
    try {
      await moveThread({ chatId: parentId, spaceId: null }, as(person("creator")))
    } finally {
      checking.mockRestore()
    }
    await applicationBackgroundWork.waitForIdle()

    expect(attempts).toBe(1)
    expect([(await loadChat(parentId)).spaceId, (await loadChat(side)).spaceId]).toEqual([null, null])
    await expectOneCard(parentId, side)
  })

  test("a subthread's card is put in once when something else locks the subthread before its parent", async () => {
    const { space, person } = await setup({ creator: "member" })
    const { parentId, side } = await sideTopic(space.id, person("creator"))
    await db.transaction(async (tx) => {
      // So that the card gives way here, not this transaction.
      await tx.execute(sql`set local deadlock_timeout = '20s'`)
      const lock = (id: number) => tx.select({ id: schema.chats.id }).from(schema.chats).where(eq(schema.chats.id, id)).for("update")
      await lock(side)
      queueFirstMessageExperience({
        chat: await loadChat(side), message: { ...noForward, messageId: 1, mediaType: null },
        text: "first", entities: undefined, currentUserId: person("creator").id,
      })
      await waitForLockWaiter()
      await lock(parentId)
    })
    await applicationBackgroundWork.waitForIdle()
    await expectOneCard(parentId, side)
  })
})

/** A parent without messages, so only a card can be there, and a titled subthread of it. */
async function sideTopic(spaceId: number, creator: schema.DbUser) {
  const parent = await createChat({
    title: "Parent", isPublic: false, spaceId: BigInt(spaceId), participants: [{ userId: BigInt(creator.id) }],
  }, as(creator))
  const parentId = Number(parent.chat.id)
  const side = await createSubthread({ parentChatId: BigInt(parentId), title: "Side topic" }, as(creator))
  return { parentId, side: Number(side.chat.id) }
}

const noForward = { fwdFromPeerUserId: null, fwdFromPeerChatId: null, fwdFromMessageId: null, fwdFromSenderId: null }

async function expectOneCard(parentId: number, side: number) {
  const cards = await db.select({ chatId: schema.messages.chatId }).from(schema.subthreadParentMessages)
    .innerJoin(schema.messages, eq(schema.messages.globalId, schema.subthreadParentMessages.parentMessageGlobalId))
    .where(eq(schema.subthreadParentMessages.childChatId, side))
  expect(cards).toEqual([{ chatId: parentId }])
  expect(await db.$count(schema.messages, eq(schema.messages.chatId, parentId))).toBe(1)
}

async function recordPushes(run: () => Promise<unknown>) {
  const pushed: { userId: number; kind: Update["update"]["oneofKind"]; chatId?: number; seq?: number }[] = []
  const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId: number, updates: Update[]) => {
    for (const { update, seq } of updates) {
      pushed.push({
        userId, kind: update.oneofKind, seq,
        chatId: update.oneofKind === "userRemovedFromChat" ? Number(update.userRemovedFromChat.chatId) : undefined,
      })
    }
  })
  try {
    await run()
    return pushed
  } finally {
    push.mockRestore()
  }
}

/** The chats named by each `chatMoved` push that the server's own permission check lets through to this person. */
async function admittedMoves(userId: number, run: () => Promise<unknown>): Promise<number[][]> {
  const pushed: Update[][] = []
  const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (to: number, updates: Update[]) => {
    if (to === userId && updates.some(({ update }) => update.oneofKind === "chatMoved")) pushed.push(updates)
  })
  try {
    await run()
  } finally {
    push.mockRestore()
  }
  return (await authorizeLiveDeliveries(pushed.map((updates) => ({ userId, updates })))).map(({ updates }) =>
    updates.flatMap(({ update }) => update.oneofKind === "chatMoved" ? [Number(update.chatMoved.chat?.id)] : []))
}

const replayUser = async (user: { id: number }) => (await getUpdates({
  bucket: { type: { oneofKind: "user", user: {} } }, startSeq: 0n, seqEnd: 0n, totalLimit: 100, limit: 100,
}, as(user))).updates

const dialogOwners = async (chatIds: number[]) =>
  (await db.select({ chatId: schema.dialogs.chatId, userId: schema.dialogs.userId, hidden: schema.dialogs.chatListHidden })
    .from(schema.dialogs).where(inArray(schema.dialogs.chatId, chatIds)))
    .sort((a, b) => a.chatId - b.chatId || a.userId - b.userId)

async function waitForLockWaiter() {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const rows = await db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
    `)
    if (Number(rows[0]?.count ?? 0) > 0) return
    await Bun.sleep(5)
  }
  throw new Error("Nothing waited for the moving thread")
}
