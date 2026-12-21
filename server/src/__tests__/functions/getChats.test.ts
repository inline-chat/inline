import { describe, expect, test } from "bun:test"
import { testUtils, defaultTestContext, setupTestLifecycle } from "../setup"
import { db } from "../../db"
import * as schema from "../../db/schema"
import { eq, and } from "drizzle-orm"
import { getChats } from "@in/server/functions/messages.getChats"
import { UserSettingsModel } from "@in/server/db/models/userSettings/userSettings"
import { MessageModel } from "@in/server/db/models/messages"
import { encryptMessage } from "@in/server/modules/encryption/encryptMessage"
import { parseBlockContent } from "@in/server/modules/message/blockContent"
import { prepareBlockContent } from "@in/server/modules/message/blockContentStorage"
import { parseMarkdown } from "@in/server/modules/message/parseMarkdown"
import type { FunctionContext } from "@in/server/functions/_types"
import { countTransferWork } from "@in/server/modules/transfers/trace"
import { catalogDiagnostics } from "@in/server/modules/message/catalogDiagnostics"

// Helper to create a HandlerContext
const makeHandlerContext = (userId: number): FunctionContext => ({
  currentUserId: userId,
  currentSessionId: defaultTestContext.sessionId,
})

describe("getChats", () => {
  setupTestLifecycle()

  test("complete catalog adds only its snapshot discovery query to an unchanged root catalog", async () => {
    const user = await testUtils.createUser("catalog-query-budget@example.test")
    const chat = await testUtils.createChat(null, "Root", "thread", false, user.id)
    if (!chat) throw new Error("Root not created")
    await testUtils.addParticipant(chat.id, user.id)
    const context = makeHandlerContext(user.id)
    await getChats({}, context)
    catalogDiagnostics.drain()
    const normal = await countTransferWork(() => getChats({}, context))
    const complete = await countTransferWork(() => getChats({ includeSubthreads: true }, context))
    expect(complete.value).toEqual(normal.value)
    expect(complete.counters.sqlStatements).toBe(normal.counters.sqlStatements + 1)
    const windows = catalogDiagnostics.drain()
    expect(windows.find((row) => row.includeSubthreads)?.sqlStatements).toBe(complete.counters.sqlStatements)
    expect(windows.find((row) => row.includeSubthreads)?.returnedChats).toBe(1)
  })

  test("root-only preparation preserves legacy public, home, group and archived roots without creating child or denied dialogs", async () => {
    const { space, users: [owner, reader] } = await testUtils.createSpaceWithMembers("Catalog root preparation", [
      "catalog-roots-owner@example.test", "catalog-roots-reader@example.test",
    ])
    await db.update(schema.members).set({ canAccessPublicChats: null }).where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, reader.id)))
    const legacyPublic = await testUtils.createChat(space.id, "Legacy public", "thread", true, owner.id)
    const home = await testUtils.createChat(null, "Home", "thread", false, owner.id)
    const groupRoot = await testUtils.createChat(space.id, "Group", "thread", false, owner.id)
    const archived = await testUtils.createChat(space.id, "Archived", "thread", false, owner.id)
    const denied = await testUtils.createChat(space.id, "Denied", "thread", false, owner.id)
    if (!legacyPublic || !home || !groupRoot || !archived || !denied) throw new Error("Roots not created")
    await testUtils.addParticipant(home.id, reader.id)
    await testUtils.addParticipant(archived.id, reader.id)
    await testUtils.addParticipant(denied.id, owner.id)
    await db.insert(schema.dialogs).values({ chatId: archived.id, userId: reader.id, spaceId: space.id, archived: true, open: false, chatListHidden: true })
    const [group] = await db.insert(schema.userGroups).values({ spaceId: space.id, name: "Root readers", createdBy: owner.id }).returning()
    if (!group) throw new Error("Group not created")
    await db.insert(schema.userGroupMembers).values({ groupId: group.id, userId: reader.id })
    await db.insert(schema.chatParticipantGroups).values({ groupId: group.id, chatId: groupRoot.id })
    const [child] = await db.insert(schema.chats).values({ type: "thread", title: "Unopened child", parentChatId: home.id }).returning()
    if (!child) throw new Error("Child not created")
    const complete = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(complete.chats.map((chat) => Number(chat.id)).sort((a, b) => a - b)).toEqual(
      [legacyPublic.id, home.id, groupRoot.id, archived.id, child.id].sort((a, b) => a - b),
    )
    const prepared = await db.select({ chatId: schema.dialogs.chatId, archived: schema.dialogs.archived, open: schema.dialogs.open })
      .from(schema.dialogs).where(eq(schema.dialogs.userId, reader.id))
    expect(prepared.map((dialog) => dialog.chatId).sort((a, b) => a - b)).toEqual([legacyPublic.id, home.id, groupRoot.id, archived.id].sort((a, b) => a - b))
    expect(prepared.find((dialog) => dialog.chatId === archived.id)).toMatchObject({ archived: true, open: false })

    await db.delete(schema.members).where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, reader.id)))
    const revoked = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(revoked.chats.map((chat) => Number(chat.id)).sort((a, b) => a - b)).toEqual([home.id, child.id].sort((a, b) => a - b))
  })

  test("returns empty collections for a user with no conversations", async () => {
    const user = await testUtils.createUser("empty@example.com")
    const result = await getChats({}, makeHandlerContext(user.id))
    expect(result).toEqual({ chats: [], dialogs: [], spaces: [], users: [], messages: [], folders: [] })
  })

  test("includes home threads for participants", async () => {
    const owner = await testUtils.createUser("home-chats-owner@example.com")
    const participant = await testUtils.createUser("home-chats-participant@example.com")
    if (!owner || !participant) throw new Error("Users not created")

    const chat = await testUtils.createChat(null, "Home Thread", "thread", false, owner.id)
    if (!chat) throw new Error("Chat not created")

    await testUtils.addParticipant(chat.id, owner.id)
    await testUtils.addParticipant(chat.id, participant.id)

    const result = await getChats({}, makeHandlerContext(owner.id))

    const chatIds = result.chats.map((c) => Number(c.id))
    expect(chatIds).toContain(chat.id)

    const dialogChatIds = result.dialogs.map((d) => Number(d.chatId))
    expect(dialogChatIds).toContain(chat.id)

    const returnedChat = result.chats.find((c) => Number(c.id) === chat.id)
    expect(returnedChat?.spaceId).toBeUndefined()
  })

  test("complete catalog returns empty collections without changing the default snapshot", async () => {
    const user = await testUtils.createUser("empty-catalog@example.test")
    const complete = await getChats({ includeSubthreads: true }, makeHandlerContext(user.id))
    expect(complete).toEqual({ chats: [], dialogs: [], spaces: [], users: [], messages: [], folders: [] })
    const normal = await getChats({ includeSubthreads: false }, makeHandlerContext(user.id))
    expect(normal).toEqual(complete)
  })

  test("complete catalog includes hidden, unopened, archived and nested children without creating child dialogs", async () => {
    const user = await testUtils.createUser("complete-catalog@example.test")
    const parent = await testUtils.createChat(null, "Parent", "thread", false, user.id)
    if (!parent) throw new Error("Parent not created")
    await testUtils.addParticipant(parent.id, user.id)
    const children = await db.insert(schema.chats).values([
      { type: "thread", title: "Hidden", parentChatId: parent.id },
      { type: "thread", title: "Unopened", parentChatId: parent.id },
      { type: "thread", title: "Archived", parentChatId: parent.id },
    ]).returning()
    const [hidden, unopened, archived] = children
    if (!hidden || !unopened || !archived) throw new Error("Children not created")
    const [nested] = await db.insert(schema.chats).values({
      type: "thread", title: "Nested", parentChatId: unopened.id,
    }).returning()
    if (!nested) throw new Error("Nested child not created")
    await db.insert(schema.dialogs).values([
      { chatId: hidden.id, userId: user.id, chatListHidden: true },
      { chatId: archived.id, userId: user.id, archived: true, open: false, chatListHidden: true },
    ])

    const normal = await getChats({}, makeHandlerContext(user.id))
    expect(normal.chats.map((chat) => Number(chat.id))).toEqual([parent.id])

    const complete = await getChats({ includeSubthreads: true }, makeHandlerContext(user.id))
    expect(complete.chats.map((chat) => Number(chat.id)).sort((a, b) => a - b)).toEqual(
      [parent.id, hidden.id, unopened.id, archived.id, nested.id].sort((a, b) => a - b),
    )
    const childDialogs = await db.select({ chatId: schema.dialogs.chatId }).from(schema.dialogs)
      .where(and(eq(schema.dialogs.userId, user.id), eq(schema.dialogs.chatId, unopened.id)))
    expect(childDialogs).toEqual([])
    expect(complete.dialogs.find((dialog) => Number(dialog.chatId) === archived.id)?.archived).toBe(true)
  })

  test("complete catalog discovers direct and group child grants without exposing an unreadable parent", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("Target-only grants", [
      "target-catalog-owner@example.test", "target-catalog-reader@example.test",
    ])
    const [owner, reader] = users
    const parent = await testUtils.createChat(space.id, "Unreadable parent", "thread", false, owner.id)
    if (!parent) throw new Error("Parent not created")
    await testUtils.addParticipant(parent.id, owner.id)
    const [direct, grouped, denied] = await db.insert(schema.chats).values([
      { type: "thread", title: "Direct grant", spaceId: space.id, parentChatId: parent.id },
      { type: "thread", title: "Group grant", publicThread: false, spaceId: space.id, parentChatId: parent.id },
      { type: "thread", title: "No grant", spaceId: space.id, parentChatId: parent.id },
    ]).returning()
    if (!direct || !grouped || !denied) throw new Error("Children not created")
    await testUtils.addParticipant(direct.id, reader.id)
    const [group] = await db.insert(schema.userGroups).values({
      spaceId: space.id, name: "Child Readers", createdBy: owner.id,
    }).returning()
    if (!group) throw new Error("Group not created")
    await db.insert(schema.userGroupMembers).values({ groupId: group.id, userId: reader.id })
    await db.insert(schema.chatParticipantGroups).values({ groupId: group.id, chatId: grouped.id })
    await db.insert(schema.messages).values({
      chatId: parent.id, messageId: 1, fromId: owner.id, text: "private parent preview",
    })
    await db.update(schema.chats).set({ lastMsgId: 1 }).where(eq(schema.chats.id, parent.id))

    const complete = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(complete.chats.map((chat) => Number(chat.id)).sort((a, b) => a - b)).toEqual([direct.id, grouped.id])
    expect(complete.messages).toEqual([])
    expect(complete.users).toEqual([])
    expect(complete.dialogs).toEqual([])

    // Stale grants remain, but current owning-Space authority must remove all
    // child metadata, previews and senders after the reader leaves.
    await db.insert(schema.messages).values({
      chatId: direct.id, messageId: 1, fromId: owner.id, text: "private child preview",
    })
    await db.update(schema.chats).set({ lastMsgId: 1 }).where(eq(schema.chats.id, direct.id))
    await db.delete(schema.members).where(and(
      eq(schema.members.spaceId, space.id), eq(schema.members.userId, reader.id),
    ))
    const revoked = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(revoked.chats).toEqual([])
    expect(revoked.messages).toEqual([])
    expect(revoked.users).toEqual([])
  })

  test("complete catalog discovers child-only home grants and excludes unrelated home trees", async () => {
    const owner = await testUtils.createUser("home-tree-owner@example.test")
    const reader = await testUtils.createUser("home-tree-reader@example.test")
    const parent = await testUtils.createChat(null, "Other user's parent", "thread", false, owner.id)
    if (!parent) throw new Error("Parent not created")
    await testUtils.addParticipant(parent.id, owner.id)
    const [granted, denied] = await db.insert(schema.chats).values([
      { type: "thread", title: "Granted home child", parentChatId: parent.id },
      { type: "thread", title: "Other home child", parentChatId: parent.id },
    ]).returning()
    if (!granted || !denied) throw new Error("Children not created")
    await testUtils.addParticipant(granted.id, reader.id)
    const result = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(result.chats.map((chat) => Number(chat.id))).toEqual([granted.id])
  })

  test("complete catalog uses current public access including legacy null permissions", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("Legacy public access", [
      "legacy-catalog-member@example.test",
    ])
    const reader = users[0]
    const parent = await testUtils.createChat(space.id, "Public parent", "thread", true)
    if (!parent) throw new Error("Parent not created")
    const [child] = await db.insert(schema.chats).values({
      type: "thread", title: "Inherited public child", spaceId: space.id, parentChatId: parent.id,
    }).returning()
    if (!child) throw new Error("Child not created")
    await db.update(schema.members).set({ canAccessPublicChats: null }).where(and(
      eq(schema.members.spaceId, space.id), eq(schema.members.userId, reader.id),
    ))
    const legacy = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(legacy.chats.map((chat) => Number(chat.id)).sort((a, b) => a - b)).toEqual([parent.id, child.id])
    await db.update(schema.members).set({ canAccessPublicChats: false }).where(and(
      eq(schema.members.spaceId, space.id), eq(schema.members.userId, reader.id),
    ))
    const denied = await getChats({ includeSubthreads: true }, makeHandlerContext(reader.id))
    expect(denied.chats).toEqual([])
    expect(denied.dialogs).toEqual([])
  })

  test("includes private space threads granted through a user group", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("Group-granted chats", [
      "group-chat-owner@example.com",
      "group-chat-member@example.com",
      "group-chat-bystander@example.com",
    ])
    const [owner, groupMember, bystander] = users
    if (!owner || !groupMember || !bystander) throw new Error("Users not created")

    const chat = await testUtils.createChat(space.id, "Group-only thread", "thread", false, owner.id)
    if (!chat) throw new Error("Chat not created")
    await testUtils.addParticipant(chat.id, owner.id)

    const [group] = await db
      .insert(schema.userGroups)
      .values({ spaceId: space.id, name: "Group Chat Readers", createdBy: owner.id })
      .returning()
    if (!group) throw new Error("Group not created")
    await db.insert(schema.userGroupMembers).values({ groupId: group.id, userId: groupMember.id })
    await db.insert(schema.chatParticipantGroups).values({ chatId: chat.id, groupId: group.id })

    const memberResult = await getChats({}, makeHandlerContext(groupMember.id))
    expect(memberResult.chats.map((item) => Number(item.id))).toContain(chat.id)
    expect(memberResult.dialogs.map((dialog) => Number(dialog.chatId))).toContain(chat.id)
    expect(memberResult.dialogs.find((dialog) => Number(dialog.chatId) === chat.id)?.open).toBeUndefined()

    const bystanderResult = await getChats({}, makeHandlerContext(bystander.id))
    expect(bystanderResult.chats.map((item) => Number(item.id))).not.toContain(chat.id)

    await db
      .delete(schema.members)
      .where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, groupMember.id)))
    const formerMemberResult = await getChats({}, makeHandlerContext(groupMember.id))
    expect(formerMemberResult.chats.map((item) => Number(item.id))).not.toContain(chat.id)
  })

  test("includes time zones only for sharing DM peers", async () => {
    const currentUser = await testUtils.createUser("get-chats-timezone-current@example.com")
    const sharingPeer = await testUtils.createUser("get-chats-timezone-sharing@example.com")
    const hiddenPeer = await testUtils.createUser("get-chats-timezone-hidden@example.com")
    const threadSender = await testUtils.createUser("get-chats-timezone-thread@example.com")

    await db
      .update(schema.users)
      .set({ timeZone: "Asia/Tehran", shareTimeZone: true })
      .where(eq(schema.users.id, sharingPeer.id))
    await db
      .update(schema.users)
      .set({ timeZone: "Europe/London", shareTimeZone: false })
      .where(eq(schema.users.id, hiddenPeer.id))
    await db
      .update(schema.users)
      .set({ timeZone: "America/Toronto", shareTimeZone: true })
      .where(eq(schema.users.id, threadSender.id))

    const sharingChat = await testUtils.createPrivateChat(currentUser, sharingPeer)
    const hiddenChat = await testUtils.createPrivateChat(currentUser, hiddenPeer)
    await db.insert(schema.dialogs).values([
      { userId: currentUser.id, chatId: sharingChat!.id, peerUserId: sharingPeer.id },
      { userId: currentUser.id, chatId: hiddenChat!.id, peerUserId: hiddenPeer.id },
    ])

    const thread = await testUtils.createChat(null, "Time-zone thread", "thread", false, currentUser.id)
    await testUtils.addParticipant(thread!.id, currentUser.id)
    await db.insert(schema.messages).values({
      chatId: thread!.id,
      messageId: 1,
      fromId: threadSender.id,
      text: "hello",
    })
    await db.insert(schema.dialogs).values({ userId: currentUser.id, chatId: thread!.id })
    await db.update(schema.chats).set({ lastMsgId: 1 }).where(eq(schema.chats.id, thread!.id))

    const result = await getChats({}, makeHandlerContext(currentUser.id))
    const usersById = new Map(result.users.map((user) => [Number(user.id), user]))

    expect(usersById.get(sharingPeer.id)?.timeZone).toBe("Asia/Tehran")
    expect(usersById.get(hiddenPeer.id)?.timeZone).toBeUndefined()
    expect(usersById.get(threadSender.id)?.timeZone).toBeUndefined()
  })

  test("applies time zone exception lists per viewer", async () => {
    const viewer = await testUtils.createUser("get-chats-tz-rule-viewer@example.com")
    const other = await testUtils.createUser("get-chats-tz-rule-other@example.com")
    const trusting = await testUtils.createUser("get-chats-tz-rule-trusting@example.com")
    const excluding = await testUtils.createUser("get-chats-tz-rule-excluding@example.com")

    await UserSettingsModel.updateGeneralWithPatch(trusting.id, {
      privacy: { timeZone: { audience: "nobody", alwaysShare: [viewer.id] } },
    })
    await UserSettingsModel.updateGeneralWithPatch(excluding.id, {
      privacy: { timeZone: { audience: "everyone", neverShare: [viewer.id] } },
    })
    await db.update(schema.users).set({ timeZone: "Asia/Tokyo" }).where(eq(schema.users.id, trusting.id))
    await db.update(schema.users).set({ timeZone: "Europe/Paris" }).where(eq(schema.users.id, excluding.id))

    for (const reader of [viewer, other]) {
      for (const peer of [trusting, excluding]) {
        const chat = await testUtils.createPrivateChat(reader, peer)
        await db.insert(schema.dialogs).values({ userId: reader.id, chatId: chat!.id, peerUserId: peer.id })
      }
    }

    const timeZones = async (readerId: number) => {
      const result = await getChats({}, makeHandlerContext(readerId))
      const byId = new Map(result.users.map((user) => [Number(user.id), user.timeZone]))
      return { trusting: byId.get(trusting.id), excluding: byId.get(excluding.id) }
    }

    expect(await timeZones(viewer.id)).toEqual({ trusting: "Asia/Tokyo", excluding: undefined })
    expect(await timeZones(other.id)).toEqual({ trusting: undefined, excluding: "Europe/Paris" })
  })

  test("includes each chat's last message in result.messages", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("LastMsg Space", [
      "lastmsg-a@example.com",
      "lastmsg-b@example.com",
    ])
    const [userA, userB] = users

    const { chat } = await testUtils.createThreadWithDialogAndMessage({
      spaceId: space.id,
      user: userA,
      otherUsers: [userB],
      title: "Thread With Msg",
      isPublic: true,
      messageText: "hello",
      messageFromUser: userB,
    })

    const result = await getChats({}, makeHandlerContext(userA.id))
    const returnedChat = result.chats.find((c) => Number(c.id) === chat.id)
    expect(returnedChat).toBeDefined()
    expect(returnedChat?.lastMsgId).toBeDefined()

    const lastMsgId = Number(returnedChat!.lastMsgId!)
    const hasLastMsg = result.messages.some((m) => Number(m.chatId) === chat.id && Number(m.id) === lastMsgId)
    expect(hasLastMsg).toBe(true)
  })

  test("preserves equal-revision rich content when refreshing last messages", async () => {
    const user = await testUtils.createUser("get-chats-rich-refresh@example.com")
    const chat = await testUtils.createChat(null, "Rich refresh", "thread", false, user.id)
    if (!chat) throw new Error("Chat not created")

    await testUtils.addParticipant(chat.id, user.id)
    await db.insert(schema.dialogs).values({ chatId: chat.id, userId: user.id })

    const markdown = "# Result\n\nDurable rich content"
    const flat = parseMarkdown(markdown)
    const parsed = parseBlockContent(markdown)
    const rich = prepareBlockContent({
      text: flat.text,
      entities: flat.entities.length > 0 ? { entities: flat.entities } : undefined,
      parsed,
    })
    if (!rich) throw new Error("Rich content not prepared")

    const encryptedText = encryptMessage(flat.text)
    const inserted = await MessageModel.insertMessage({
      chatId: chat.id,
      fromId: user.id,
      date: new Date(),
      textEncrypted: encryptedText.encrypted,
      textIv: encryptedText.iv,
      textTag: encryptedText.authTag,
    }, rich)

    const first = await getChats({}, makeHandlerContext(user.id))
    const firstMessage = first.messages.find((message) =>
      Number(message.chatId) === chat.id && Number(message.id) === inserted.message.messageId
    )
    expect(firstMessage?.blockContent?.blocks.map((block) => block.kind.oneofKind)).toEqual([
      "heading",
      "paragraph",
    ])

    const refreshed = await getChats({}, makeHandlerContext(user.id))
    const refreshedMessage = refreshed.messages.find((message) =>
      Number(message.chatId) === chat.id && Number(message.id) === inserted.message.messageId
    )
    expect(refreshedMessage?.rev).toBe(firstMessage?.rev)
    expect(refreshedMessage?.blockContent).toEqual(firstMessage?.blockContent)
  })

  test("includes authoritative chat and space sequences", async () => {
    const { users, space } = await testUtils.createSpaceWithMembers("Snapshot Seq Space", [
      "snapshot-seq@example.com",
    ])
    const user = users[0]
    if (!user) throw new Error("Fixture creation failed")

    const chat = await testUtils.createChat(space.id, "Snapshot Seq Chat", "thread", true)
    if (!chat) throw new Error("Chat creation failed")

    await db.update(schema.chats).set({ updateSeq: 23 }).where(eq(schema.chats.id, chat.id))
    await db.update(schema.spaces).set({ updateSeq: 11 }).where(eq(schema.spaces.id, space.id))

    const result = await getChats({}, makeHandlerContext(user.id))

    expect(result.chats.find((item) => Number(item.id) === chat.id)?.seq).toBe(23)
    expect(result.spaces.find((item) => Number(item.id) === space.id)?.seq).toBe(11)
  })

  test("closed linked chats remain accessible, but stale dialogs cannot expose revoked space access", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("Linked discovery", [
      "linked-discovery-owner@example.com", "linked-discovery-member@example.com",
    ])
    const [owner, member] = users
    if (!owner || !member) throw new Error("Users not created")
    const parent = await testUtils.createChat(space.id, "Private parent", "thread", false, owner.id)
    if (!parent) throw new Error("Parent not created")
    await testUtils.addParticipant(parent.id, owner.id)
    await testUtils.addParticipant(parent.id, member.id)
    await db.insert(schema.messages).values({ chatId: parent.id, messageId: 1, fromId: owner.id, text: "anchor" })
    const [child] = await db.insert(schema.chats).values({
      type: "thread", title: "Linked child", spaceId: space.id, publicThread: false,
      parentChatId: parent.id, parentMessageId: 1,
    }).returning()
    if (!child) throw new Error("Child not created")
    await testUtils.addParticipant(child.id, member.id)
    await db.insert(schema.dialogs).values({
      chatId: child.id, userId: member.id, spaceId: space.id, open: false, chatListHidden: false,
    })
    const [message] = await db.insert(schema.messages).values({
      chatId: child.id, messageId: 1, fromId: owner.id, text: "private preview",
    }).returning()
    if (!message) throw new Error("Message not created")
    await db.update(schema.chats).set({ lastMsgId: 1 }).where(eq(schema.chats.id, child.id))
    const visible = await getChats({}, makeHandlerContext(member.id))
    expect(visible.chats.some((c) => Number(c.id) === child.id)).toBe(true)
    expect(visible.messages.some((m) => Number(m.chatId) === child.id)).toBe(true)

    // Retain both grants and the closed dialog to reproduce delayed projection cleanup.
    await db.delete(schema.members).where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, member.id)))
    const revoked = await getChats({}, makeHandlerContext(member.id))
    expect(revoked.chats.some((c) => Number(c.id) === child.id)).toBe(false)
    expect(revoked.dialogs.some((d) => Number(d.chatId) === child.id)).toBe(false)
    expect(revoked.messages.some((m) => Number(m.chatId) === child.id)).toBe(false)
    expect(revoked.users.some((u) => Number(u.id) === owner.id)).toBe(false)
    // The candidate rows are read alongside the access check: a denied one must not leak
    // through any sidecar in either catalog mode.
    for (const includeSubthreads of [false, true]) {
      const result = await getChats({ includeSubthreads }, makeHandlerContext(member.id))
      expect(result.chats.map((c) => Number(c.id))).not.toContain(child.id)
      expect(result.chats.map((c) => Number(c.id))).not.toContain(parent.id)
      expect(result.dialogs.map((d) => Number(d.chatId))).not.toContain(child.id)
      expect(result.messages).toEqual([])
      expect(result.users.map((u) => Number(u.id))).not.toContain(owner.id)
      expect(result.spaces).toEqual([])
    }
  })

  test("excludes linked subthreads whose dialog is hidden from chat list", async () => {
    const owner = await testUtils.createUser("hidden-subthread-owner@example.com")
    const participant = await testUtils.createUser("hidden-subthread-participant@example.com")
    if (!owner || !participant) throw new Error("Users not created")

    const parentChat = await testUtils.createChat(null, "Parent Thread", "thread", false, owner.id)
    if (!parentChat) throw new Error("Parent chat not created")

    await testUtils.addParticipant(parentChat.id, owner.id)
    await testUtils.addParticipant(parentChat.id, participant.id)

    await db.insert(schema.messages).values({
      chatId: parentChat.id,
      messageId: 1,
      fromId: owner.id,
      text: "anchor",
    })

    const [childChat] = await db
      .insert(schema.chats)
      .values({
        type: "thread",
        title: "Re: anchor",
        publicThread: false,
        createdBy: owner.id,
        parentChatId: parentChat.id,
        parentMessageId: 1,
      })
      .returning()

    if (!childChat) throw new Error("Child chat not created")

    await db.insert(schema.dialogs).values({
      chatId: childChat.id,
      userId: participant.id,
      chatListHidden: true,
    })

    const hiddenResult = await getChats({}, makeHandlerContext(participant.id))
    expect(hiddenResult.chats.map((chat) => Number(chat.id))).not.toContain(childChat.id)

    await db
      .update(schema.dialogs)
      .set({ chatListHidden: null })
      .where(and(eq(schema.dialogs.chatId, childChat.id), eq(schema.dialogs.userId, participant.id)))

    const visibleResult = await getChats({}, makeHandlerContext(participant.id))
    expect(visibleResult.chats.map((chat) => Number(chat.id))).toContain(childChat.id)
  })
})
