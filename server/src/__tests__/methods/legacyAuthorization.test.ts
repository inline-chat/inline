import { describe, expect, spyOn, test } from "bun:test"
import { handler as addMember } from "@in/server/methods/addMember"
import { handler as addReaction } from "@in/server/methods/addReaction"
import { handler as createThread } from "@in/server/methods/createThread"
import { handler as deleteMessage } from "@in/server/methods/deleteMessage"
import { handler as getChatHistory } from "@in/server/methods/getChatHistory"
import { handler as sendMessage } from "@in/server/methods/sendMessage"
import { setupTestLifecycle, testUtils } from "../setup"
import { db } from "@in/server/db"
import * as schema from "@in/server/db/schema"
import type { HandlerContext } from "@in/server/controllers/helpers"
import { and, asc, eq } from "drizzle-orm"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { UpdatesModel } from "@in/server/db/models/updates"
import { Updates } from "@in/server/modules/updates/updates"
import { ReactionModel } from "@in/server/db/models/reactions"

const makeContext = (userId: number): HandlerContext => ({
  currentUserId: userId,
  currentSessionId: 1,
  ip: "127.0.0.1",
})

describe("legacy method authorization", () => {
  setupTestLifecycle()

  test("requires a space admin to add members", async () => {
    const space = await testUtils.createSpace("legacy-add-member-space")
    const owner = await testUtils.createUser("legacy-add-owner@example.com")
    const member = await testUtils.createUser("legacy-add-member@example.com")
    const target = await testUtils.createUser("legacy-add-target@example.com")
    const outsider = await testUtils.createUser("legacy-add-outsider@example.com")
    if (!space || !owner || !member || !target) throw new Error("Failed to create test data")

    await db.insert(schema.members).values([
      { spaceId: space.id, userId: owner.id, role: "owner" },
      { spaceId: space.id, userId: member.id, role: "member" },
    ])

    await expect(
      addMember({ spaceId: space.id, userId: target.id }, makeContext(member.id)),
    ).rejects.toMatchObject({ type: "SPACE_ADMIN_REQUIRED" })
    await expect(
      addMember({ spaceId: space.id, userId: target.id }, makeContext(outsider.id)),
    ).rejects.toMatchObject({ type: "SPACE_INVALID" })

    const result = await addMember({ spaceId: space.id, userId: target.id }, makeContext(owner.id))
    expect(result.member.userId).toBe(target.id)

    const spaceUpdates = await db
      .select()
      .from(schema.updates)
      .where(and(eq(schema.updates.bucket, UpdateBucket.Space), eq(schema.updates.entityId, space.id)))
      .orderBy(asc(schema.updates.seq))
    expect(spaceUpdates.map((row) => UpdatesModel.decrypt(row).payload.update.oneofKind)).toEqual([
      "spaceMemberAdd",
    ])

    const targetUpdates = await db
      .select()
      .from(schema.updates)
      .where(and(eq(schema.updates.bucket, UpdateBucket.User), eq(schema.updates.entityId, target.id)))
      .orderBy(asc(schema.updates.seq))
    expect(targetUpdates.map((row) => UpdatesModel.decrypt(row).payload.update.oneofKind)).toEqual([
      "userJoinSpace",
    ])

    await expect(
      addMember({ spaceId: space.id, userId: target.id }, makeContext(owner.id)),
    ).rejects.toMatchObject({ type: "INTERNAL" })
  })

  test("requires space membership to create legacy public threads", async () => {
    const space = await testUtils.createSpace("legacy-create-thread-space")
    const outsider = await testUtils.createUser("legacy-create-thread-outsider@example.com")
    if (!space || !outsider) throw new Error("Failed to create test data")

    await expect(
      createThread({ spaceId: space.id, title: "Should Not Exist" }, makeContext(outsider.id)),
    ).rejects.toMatchObject({ type: "SPACE_INVALID" })
  })

  test("rejects legacy message actions for private space thread non-participants", async () => {
    const space = await testUtils.createSpace("legacy-message-space")
    const owner = await testUtils.createUser("legacy-message-owner@example.com")
    const viewer = await testUtils.createUser("legacy-message-viewer@example.com")
    if (!space || !owner || !viewer) throw new Error("Failed to create test data")

    await db.insert(schema.members).values([
      { spaceId: space.id, userId: owner.id, role: "owner" },
      { spaceId: space.id, userId: viewer.id, role: "member" },
    ])

    const { chat, msg } = await testUtils.createThreadWithDialogAndMessage({
      spaceId: space.id,
      user: owner,
      title: "Private Space Thread",
      isPublic: false,
    })

    await expect(
      getChatHistory({ peerThreadId: chat.id, limit: 10 }, makeContext(viewer.id)),
    ).rejects.toMatchObject({ type: "PEER_INVALID" })

    await expect(
      sendMessage({ peerThreadId: chat.id, text: "not allowed" }, makeContext(viewer.id)),
    ).rejects.toMatchObject({ type: "PEER_INVALID" })

    await expect(
      addReaction({ chatId: chat.id, messageId: msg.messageId, emoji: "+1" }, makeContext(viewer.id)),
    ).rejects.toMatchObject({ type: "PEER_INVALID" })

    await expect(
      deleteMessage({ chatId: chat.id, messageId: msg.messageId, peerThreadId: chat.id }, makeContext(viewer.id)),
    ).rejects.toMatchObject({ type: "PEER_INVALID" })
  })

  test("the legacy add reaction route validates the emoji and sends the reaction update", async () => {
    const owner = await testUtils.createUser("legacy-reaction-owner@example.com")
    const chat = await testUtils.createChat(null, "Legacy reactions", "thread", false, owner.id)
    if (!chat) throw new Error("chat not created")
    await testUtils.addParticipant(chat.id, owner.id)
    const msg = await testUtils.createTestMessage({ messageId: 1, chatId: chat.id, fromId: owner.id, text: "hi" })

    await expect(
      addReaction({ chatId: chat.id, messageId: msg.messageId, emoji: "not an emoji" }, makeContext(owner.id)),
    ).rejects.toMatchObject({ type: "BAD_REQUEST" })
    expect(await db.select().from(schema.reactions).where(eq(schema.reactions.chatId, chat.id))).toHaveLength(0)

    // Like the realtime path, it pushes the reaction to the chat's other devices.
    const pushes = spyOn(Updates.shared, "pushUpdate")
    try {
      const added = await addReaction({ chatId: chat.id, messageId: msg.messageId, emoji: " 👍 " }, makeContext(owner.id))
      expect(added.reaction).toMatchObject({ emoji: "👍", userId: owner.id, messageId: msg.messageId, chatId: chat.id })
      const pushed = pushes.mock.calls.flatMap(([updates]) => updates.map((update) => update.update.oneofKind))
      expect(pushed).toContain("updateReaction")
    } finally {
      pushes.mockRestore()
    }

    // Adding it again returns the stored reaction instead of failing.
    const [stored] = await db.select().from(schema.reactions).where(eq(schema.reactions.chatId, chat.id))
    const again = await addReaction({ chatId: chat.id, messageId: msg.messageId, emoji: "👍" }, makeContext(owner.id))
    expect(again.reaction).toMatchObject({ id: stored!.id, emoji: "👍", userId: owner.id, messageId: msg.messageId })
  })

  test("the legacy add reaction route returns the row the operation stored, without reading the message's reactions", async () => {
    const owner = await testUtils.createUser("legacy-reaction-row-owner@example.com")
    const chat = await testUtils.createChat(null, "Legacy reaction rows", "thread", false, owner.id)
    if (!chat) throw new Error("chat not created")
    await testUtils.addParticipant(chat.id, owner.id)
    const msg = await testUtils.createTestMessage({ messageId: 1, chatId: chat.id, fromId: owner.id, text: "hi" })

    // A remove landing right after the write would empty a re-read; the add still succeeds.
    const reads = spyOn(ReactionModel, "getReactions").mockResolvedValue([])
    try {
      const added = await addReaction({ chatId: chat.id, messageId: msg.messageId, emoji: "🎉" }, makeContext(owner.id))
      const again = await addReaction({ chatId: chat.id, messageId: msg.messageId, emoji: "🎉" }, makeContext(owner.id))
      const [stored] = await db.select().from(schema.reactions).where(eq(schema.reactions.chatId, chat.id))
      expect(added.reaction).toMatchObject({ id: stored!.id, emoji: "🎉", userId: owner.id, chatId: chat.id })
      expect(again.reaction).toEqual(added.reaction)
      expect(reads).not.toHaveBeenCalled()
    } finally {
      reads.mockRestore()
    }
  })
})
