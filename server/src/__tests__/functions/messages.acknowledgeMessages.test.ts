import { describe, expect, spyOn, test } from "bun:test"
import {
  AcknowledgeMessagesInput, GetChatHistoryMode, GetChatHistoryResult, GetMessagesResult,
  ServerProtocolMessage, type ChatAcknowledgement, type InputPeer,
} from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { acknowledgements, chatParticipants, chats, dialogs, messageAcknowledgements, messages, reactions, updates, UpdateBucket } from "@in/server/db/schema"
import { UpdatesModel } from "@in/server/db/models/updates"
import { getChatAcknowledgements } from "@in/server/db/models/acknowledgements"
import { getChatHistory } from "@in/server/functions/messages.getChatHistory"
import { getChat } from "@in/server/functions/messages.getChat"
import { getUpdates } from "@in/server/functions/updates.getUpdates"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { Sync } from "@in/server/modules/updates/sync"
import { referenceData } from "@in/server/modules/mcpEvents/source"
import { acknowledgeMessages } from "@in/server/functions/messages.acknowledgeMessages"
import { acknowledgeMessagesHandler } from "@in/server/realtime/handlers/messages.acknowledgeMessages"
import { getChatHistory as historyHandler } from "@in/server/realtime/handlers/messages.getChatHistory"
import { getMessages as messagesHandler } from "@in/server/realtime/handlers/messages.getMessages"
import { connectionManager, ConnVersion } from "@in/server/ws/connections"
import { and, eq } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "../setup"

describe("per-message ACKs and legacy cursors", () => {
  setupTestLifecycle()

  const fixture = async () => {
    const user = await testUtils.createUser(`ack-${crypto.randomUUID()}@example.com`)
    const other = await testUtils.createUser(`ack-peer-${crypto.randomUUID()}@example.com`)
    const { chat } = await testUtils.createPrivateChatWithOptionalDialog({
      userA: user,
      userB: other,
      createDialogForUserA: false,
      createDialogForUserB: false,
    })
    for (const messageId of [10, 12, 16, 18, 20]) {
      await testUtils.createTestMessage({ messageId, chatId: chat.id, fromId: other.id, text: "Acknowledgement target" })
    }
    await testUtils.createTestMessage({ messageId: 14, chatId: chat.id, fromId: user.id, text: "Own message" })
    await db.update(messages).set({ systemMessageEncrypted: Buffer.from([1]) })
      .where(and(eq(messages.chatId, chat.id), eq(messages.messageId, 16)))
    await db.update(messages).set({ systemMessageIv: Buffer.from([1]) })
      .where(and(eq(messages.chatId, chat.id), eq(messages.messageId, 18)))
    await db.update(messages).set({ systemMessageTag: Buffer.from([1]) })
      .where(and(eq(messages.chatId, chat.id), eq(messages.messageId, 20)))
    const peerId: InputPeer = { type: { oneofKind: "user", user: { userId: BigInt(other.id) } } }
    const context = testUtils.functionContext({ userId: user.id, sessionId: 1 })
    const call = (maxId: bigint, clear = false, expectedRevision = 0n) =>
      acknowledgeMessages({ peerId, maxId, clear, expectedRevision }, context)
    const handler = { userId: user.id, sessionId: 1, connectionId: "ack-test", sendRaw() {}, sendRpcReply() {} }
    const exact = (messageId: bigint, clear = false, expectedRevision = 0n) => {
      const request = AcknowledgeMessagesInput.toBinary({ peerId, messageId, maxId: 0n, clear, expectedRevision })
      return acknowledgeMessagesHandler(AcknowledgeMessagesInput.fromBinary(request), handler)
    }
    return { user, other, chat, peerId, context, call, handler, exact }
  }

  test("ten consecutive ACKs survive reload and undo affects only one person on one message", async () => {
    const { user, other, chat, peerId, context, exact } = await fixture()
    const ids = Array.from({ length: 10 }, (_, i) => 31 + i)
    const recipient = testUtils.functionContext({ userId: other.id, sessionId: 3 })
    const sibling = testUtils.functionContext({ userId: user.id, sessionId: 2 })
    const back: InputPeer = { type: { oneofKind: "user", user: { userId: BigInt(user.id) } } }
    for (const id of ids) {
      await testUtils.createTestMessage({
        messageId: id, chatId: chat.id, fromId: id % 2 ? user.id : other.id, text: "Consecutive ACK",
      })
    }
    const results = await Promise.all(ids.map(id => exact(BigInt(id))))
    const history = async (viewer: typeof context, peer: InputPeer) => {
      const page = await getChatHistory({ peerId: peer, mode: "older", beforeId: 41n, limit: 10 }, viewer)
      return page.messageAcks.acks
    }
    const active = (entries: Awaited<ReturnType<typeof history>>, actor: number) => entries
      .filter(entry => !entry.cleared && entry.userId === BigInt(actor)).map(entry => Number(entry.messageId)).sort((a, b) => a - b)
    expect(active(await history(sibling, peerId), user.id)).toEqual(ids)
    await acknowledgeMessages({ peerId: back, messageId: 35n, maxId: 0n, clear: false, expectedRevision: 0n }, recipient)
    const revision = BigInt(results[4]?.updates[0]?.seq ?? 0)
    expect(revision).toBeGreaterThan(0n)
    await exact(35n, true, revision)
    for (const state of [await history(sibling, peerId), await history(recipient, back)]) {
      expect(active(state, user.id)).toEqual(ids.filter(id => id !== 35))
      expect(active(state, other.id)).toEqual([35])
    }
  })

  test("connected apps hear about the message whose Ack changed, not the legacy marker", async () => {
    const { chat, exact } = await fixture()
    const a = (await exact(12n)).updates[0]!
    await exact(10n)
    await exact(12n, true, BigInt(a.seq!))
    const page = await Sync.getUpdates({ bucket: { type: UpdateBucket.Chat, chatId: chat.id }, seqStart: 0, limit: 100 })
    const named = page.updates
      .map(row => UpdatesModel.decrypt(row).payload.update)
      .filter(update => update.oneofKind === "acknowledgement")
      .map(update => referenceData(update, { chatId: String(chat.id) })?.messageId)
    // Undoing 12 leaves the legacy marker on 10; the event still names 12.
    expect(named).toEqual(["12", "10", "12"])
  })

  test("an Ack or undo written by an older server can still be reversed per message", async () => {
    const { chat, user, exact } = await fixture()
    // An older server moves only the marker and the chat sequence.
    const olderServer = async (revision: number, cleared: boolean) => {
      const marker = { maxId: 12, revision, cleared }
      await db.insert(acknowledgements).values({ chatId: chat.id, userId: user.id, ...marker }).onConflictDoUpdate({
        target: [acknowledgements.chatId, acknowledgements.userId], set: marker,
      })
      await db.update(chats).set({ updateSeq: revision }).where(eq(chats.id, chat.id))
    }
    const change = async (clear: boolean, revision: bigint) => {
      const update = (await exact(12n, clear, revision)).updates[0]?.update
      return update?.oneofKind === "acknowledgement" ? update.acknowledgement.messageAck : undefined
    }
    await olderServer(5, false)
    expect(await change(true, 5n)).toMatchObject({ messageId: 12n, revision: 6n, cleared: true })
    expect(await change(false, 6n)).toMatchObject({ messageId: 12n, revision: 7n, cleared: false })
    await olderServer(8, true)
    expect(await change(false, 8n)).toMatchObject({ messageId: 12n, revision: 9n, cleared: false })
  })

  test("a hidden undo keeps the old visible marker, including its revision, through replay", async () => {
    const { chat, user, other, peerId, context, call, exact } = await fixture()
    const a = (await exact(12n)).updates[0]!
    const b = (await exact(10n)).updates[0]!
    const undo = (await exact(12n, true, BigInt(a.seq!))).updates[0]!
    if (undo.update.oneofKind !== "acknowledgement") throw new Error("Missing hidden undo")
    const state = {
      maxId: 10n, revision: BigInt(b.seq!), cleared: false,
      messageAck: { messageId: 12n, revision: BigInt(undo.seq!), cleared: true },
    }
    expect(undo.update.acknowledgement).toMatchObject(state)
    // Older apps keep reading the marker; the same page carries each message's state.
    const legacy = await getChatHistory({ peerId, mode: "latest" }, context)
    expect(legacy.messageAcks.acks.find(entry => entry.messageId === 12n)).toMatchObject({ cleared: true })
    expect(legacy.acknowledgements.cursors).toHaveLength(1)
    expect(legacy.acknowledgements.cursors[0]).toMatchObject({ maxId: 10n, revision: BigInt(b.seq!), cleared: false })
    expect((await exact(12n)).updates[0]?.seq).toBeUndefined()
    expect((await call(12n)).updates[0]?.seq).toBeUndefined()
    expect((await call(12n, true, BigInt(b.seq!))).updates[0]?.seq).toBeUndefined()
    const page = await Sync.getUpdates({ bucket: { type: UpdateBucket.Chat, chatId: chat.id }, seqStart: 0, limit: 100 })
    const replay = await Sync.processChatUpdates({
      chatId: chat.id, userId: user.id,
      peerId: { type: { oneofKind: "user", user: { userId: BigInt(other.id) } } },
      updates: page.updates,
    })
    const changes = replay.updates.filter(update => update.update.oneofKind === "acknowledgement")
    expect(changes.map(update => update.seq)).toEqual([a.seq, b.seq, undo.seq])
    expect(changes[2]?.update).toMatchObject({ oneofKind: "acknowledgement", acknowledgement: state })

    // The old client can still clear the marker it actually saw.
    const oldClear = (await call(10n, true, BigInt(b.seq!))).updates[0]!
    expect(oldClear.update).toMatchObject({ acknowledgement: { messageAck: { messageId: 10n, cleared: true } } })
    const retry = (await exact(12n, false, BigInt(undo.seq!))).updates[0]!
    expect(retry.seq).toBeGreaterThan(oldClear.seq!)
    expect((await exact(12n, true, BigInt(a.seq!))).updates[0]?.seq).toBeUndefined()
    const active = await db.select().from(messageAcknowledgements).where(and(
      eq(messageAcknowledgements.chatId, chat.id), eq(messageAcknowledgements.cleared, false),
    ))
    expect(active.map(row => row.messageId)).toEqual([12])
  })

  test("history and exact-ID RPCs scope states to returned messages and hydrate actors once", async () => {
    const { peerId, handler, call, exact, user } = await fixture()
    const first = (await call(10n)).updates[0]!
    await call(12n, false, BigInt(first.seq!))
    const own = (await exact(14n)).updates[0]!
    const history = GetChatHistoryResult.fromBinary(GetChatHistoryResult.toBinary(
      await historyHandler({ peerId, mode: GetChatHistoryMode.HISTORY_MODE_OLDER, beforeId: 14n }, handler)
    ))
    // Older apps still get their one marker per person.
    expect(history.acknowledgements?.cursors.map(x => x.maxId)).toEqual([14n])
    expect(history.seq).toBe(BigInt(own.seq!))
    expect(history.messageAcks?.acks.map(x => x.messageId)).toEqual([10n, 12n])
    expect(history.messageAcks?.users.map(x => x.id)).toEqual([BigInt(user.id)])
    const ids = async (messageIds: bigint[]) => GetMessagesResult.fromBinary(GetMessagesResult.toBinary(
      await messagesHandler({ peerId, messageIds }, handler)
    ))
    expect((await ids([14n, 14n, 12345n])).messageAcks?.acks.map(x => x.messageId)).toEqual([14n])
    expect((await ids([10n, 12n, 10n, 999n])).messageAcks).toEqual(history.messageAcks)
    expect((await ids([])).messageAcks?.acks).toEqual([])
    expect((await ids([16n])).messageAcks?.acks).toEqual([])
    await exact(14n, true, BigInt(own.seq!))
    const tombstones = (await ids([14n])).messageAcks
    expect(tombstones?.acks[0]).toMatchObject({ messageId: 14n, cleared: true })
    expect(tombstones?.users).toEqual([])
  })

  test("two devices racing the same key commit once, and a retry cannot resurrect it", async () => {
    const { chat, user, peerId, exact } = await fixture()
    const sibling = testUtils.functionContext({ userId: user.id, sessionId: 2 })
    const otherDevice = (clear = false, expectedRevision = 0n) => acknowledgeMessages(
      { peerId, messageId: 10n, maxId: 0n, expectedRevision, clear }, sibling,
    )
    expect((await exact(10n, false, 777n)).updates).toEqual([])
    const sets = (await Promise.all([exact(10n), otherDevice()])).map(result => result.updates[0]!)
    const committed = sets.filter(row => row.seq !== undefined)
    expect(committed).toHaveLength(1)
    const revision = BigInt(committed[0]!.seq!)
    const clears = (await Promise.all([exact(10n, true, revision), otherDevice(true, revision)]))
      .map(result => result.updates[0]!)
    expect(clears.filter(row => row.seq !== undefined)).toHaveLength(1)
    const stale = (await otherDevice()).updates[0]!
    expect(stale.seq).toBeUndefined()
    expect(stale.update).toMatchObject({ acknowledgement: { messageAck: { cleared: true, revision: revision + 1n } } })
    const [state] = await db.select().from(chats).where(eq(chats.id, chat.id))
    expect(state?.updateSeq).toBe(Number(revision) + 1)
  })

  test("a failed delivery-log transaction rolls back both ACK views and the chat sequence", async () => {
    const { chat, exact } = await fixture()
    const first = (await exact(10n)).updates[0]?.seq
    const second = (await exact(12n)).updates[0]?.seq
    if (!first || !second) throw new Error("Missing ACK revisions")
    const insert = UpdatesModel.insertUpdate
    const interrupted = spyOn(UpdatesModel, "insertUpdate").mockImplementation(async (tx, input) => {
      const result = await insert(tx, input)
      if (input.entity.id === chat.id && input.update.oneofKind === "acknowledgement") {
        throw new Error("interrupted ACK write")
      }
      return result
    })
    try {
      await expect(exact(14n)).rejects.toThrow("interrupted ACK write")
      await expect(exact(10n, true, BigInt(first))).rejects.toThrow("interrupted ACK write")
    } finally {
      interrupted.mockRestore()
    }

    const states = await db.select().from(messageAcknowledgements)
      .where(eq(messageAcknowledgements.chatId, chat.id)).orderBy(messageAcknowledgements.messageId)
    expect(states.map(row => [row.messageId, row.revision, row.cleared])).toEqual([
      [10, first, false], [12, second, false],
    ])
    const [marker] = await db.select().from(acknowledgements).where(eq(acknowledgements.chatId, chat.id))
    expect(marker).toMatchObject({ maxId: 12, revision: second, cleared: false })
    const [state] = await db.select().from(chats).where(eq(chats.id, chat.id))
    expect(state?.updateSeq).toBe(second)
    const page = await Sync.getUpdates({ bucket: { type: UpdateBucket.Chat, chatId: chat.id }, seqStart: 0, limit: 100 })
    expect(page.updates.map(update => update.seq)).toEqual([first, second])
  })

  test("rejects ambiguous, invalid and service ACKs and removes states when messages are deleted", async () => {
    const { context, peerId, chat, exact } = await fixture()
    await expect(acknowledgeMessages({ peerId, maxId: 10n, messageId: 12n, clear: false, expectedRevision: 0n }, context)).rejects.toThrow()
    for (const id of [-1n, 0n, 11n, 16n, 18n, 20n, 2147483648n]) await expect(exact(id)).rejects.toThrow()
    expect((await exact(10n, true)).updates).toHaveLength(0)
    await exact(10n)
    await exact(12n)
    await db.delete(messages).where(and(eq(messages.chatId, chat.id), eq(messages.messageId, 10)))
    await expect(exact(10n)).rejects.toThrow()
    const left = await db.select().from(messageAcknowledgements).where(eq(messageAcknowledgements.chatId, chat.id))
    expect(left.map(row => row.messageId)).toEqual([12])
  })

  test("moves forward and backward, survives retries/deletion, and never creates dialog state", async () => {
    const { user, chat, call } = await fixture()
    const first = await call(10n)
    const retry = await call(10n)
    const forward = await call(12n, false, BigInt(first.updates[0]?.seq ?? 0))
    const backward = await call(10n, false, BigInt(forward.updates[0]?.seq ?? 0))

    expect(first.updates[0]?.update.oneofKind).toBe("acknowledgement")
    if (first.updates[0]?.update.oneofKind === "acknowledgement") {
      expect(first.updates[0].update.acknowledgement.peerId?.type.oneofKind).toBe("user")
      expect(first.updates[0].update.acknowledgement.revision).toBe(BigInt(first.updates[0].seq ?? 0))
      expect(first.updates[0].update.acknowledgement.cleared).toBe(false)
    }
    expect(retry.updates[0]?.seq).toBeUndefined()
    expect(forward.updates[0]?.seq).toBe((first.updates[0]?.seq ?? 0) + 1)
    expect(backward.updates[0]?.seq).toBe((forward.updates[0]?.seq ?? 0) + 1)

    await db.delete(messages).where(and(eq(messages.chatId, chat.id), eq(messages.messageId, 10)))
    const deletedTargetRetry = (await call(10n, false, BigInt(backward.updates[0]?.seq ?? 0))).updates[0]
    expect(deletedTargetRetry?.seq).toBeUndefined()
    if (deletedTargetRetry?.update.oneofKind === "acknowledgement") {
      expect(deletedTargetRetry.update.acknowledgement.maxId).toBe(10n)
      expect(deletedTargetRetry.update.acknowledgement.cleared).toBe(false)
    }

    const [row] = await db.select().from(acknowledgements).where(eq(acknowledgements.chatId, chat.id))
    expect(row).toMatchObject({ chatId: chat.id, userId: user.id, maxId: 10, revision: backward.updates[0]?.seq, cleared: false })
    expect(await db.select().from(dialogs).where(eq(dialogs.chatId, chat.id))).toHaveLength(0)
    expect(await db.select().from(reactions).where(eq(reactions.chatId, chat.id))).toHaveLength(0)
    const durable = await db.select().from(updates)
      .where(and(eq(updates.bucket, UpdateBucket.Chat), eq(updates.entityId, chat.id)))
    expect(durable.filter(row => UpdatesModel.decrypt(row).payload.update.oneofKind === "acknowledgement")).toHaveLength(3)
  })

  test("clears only the exact active target and fences stale movement", async () => {
    const { chat, call } = await fixture()
    const first = await call(10n)
    const advanced = await call(12n, false, BigInt(first.updates[0]?.seq ?? 0))

    const staleMove = await call(10n, false, BigInt(first.updates[0]?.seq ?? 0))
    expect(staleMove.updates[0]?.seq).toBeUndefined()
    if (staleMove.updates[0]?.update.oneofKind === "acknowledgement") {
      expect(staleMove.updates[0].update.acknowledgement.maxId).toBe(12n)
    }

    const stale = await call(10n, true, BigInt(advanced.updates[0]?.seq ?? 0))
    expect(stale.updates[0]?.seq).toBeUndefined()
    if (stale.updates[0]?.update.oneofKind === "acknowledgement") {
      expect(stale.updates[0].update.acknowledgement.maxId).toBe(12n)
      expect(stale.updates[0].update.acknowledgement.cleared).toBe(false)
    }

    const cleared = await call(12n, true, BigInt(advanced.updates[0]?.seq ?? 0))
    expect(cleared.updates[0]?.seq).toBe((advanced.updates[0]?.seq ?? 0) + 1)
    if (cleared.updates[0]?.update.oneofKind === "acknowledgement") {
      expect(cleared.updates[0].update.acknowledgement).toMatchObject({ maxId: 12n, cleared: true })
      expect(cleared.updates[0].update.acknowledgement.revision).toBe(BigInt(cleared.updates[0].seq ?? 0))
    }

    const repeated = await call(12n, true, BigInt(advanced.updates[0]?.seq ?? 0))
    expect(repeated.updates[0]?.seq).toBeUndefined()
    const reactivated = await call(12n, false, BigInt(cleared.updates[0]?.seq ?? 0))
    expect(reactivated.updates[0]?.seq).toBe((cleared.updates[0]?.seq ?? 0) + 1)
    const olderSet = await call(10n, false, BigInt(reactivated.updates[0]?.seq ?? 0))
    expect(olderSet.updates[0]?.seq).toBe((reactivated.updates[0]?.seq ?? 0) + 1)
    const delayedClear = await call(12n, true, BigInt(advanced.updates[0]?.seq ?? 0))
    expect(delayedClear.updates[0]?.seq).toBeUndefined()
    if (delayedClear.updates[0]?.update.oneofKind === "acknowledgement") {
      expect(delayedClear.updates[0].update.acknowledgement.maxId).toBe(10n)
      expect(delayedClear.updates[0].update.acknowledgement.cleared).toBe(false)
    }
    const [row] = await db.select().from(acknowledgements).where(eq(acknowledgements.chatId, chat.id))
    expect(row).toMatchObject({ maxId: 10, revision: olderSet.updates[0]?.seq, cleared: false })
  })

  test("keeps revision-zero clients forward-only during rollout", async () => {
    const { call } = await fixture()
    await call(10n)
    const legacyForward = await call(12n)
    expect(legacyForward.updates[0]?.seq).toBeGreaterThan(0)

    const legacyBackward = await call(10n)
    expect(legacyBackward.updates[0]?.seq).toBeUndefined()
    if (legacyBackward.updates[0]?.update.oneofKind === "acknowledgement") {
      expect(legacyBackward.updates[0].update.acknowledgement.maxId).toBe(12n)
    }
  })

  test("clear remains durable after target deletion and replays as a tombstone", async () => {
    const { user, other, chat, peerId, context, call } = await fixture()
    const active = await call(12n)
    await db.delete(messages).where(and(eq(messages.chatId, chat.id), eq(messages.messageId, 12)))
    const cleared = await call(12n, true, BigInt(active.updates[0]?.seq ?? 0))
    expect(cleared.updates[0]?.seq).toBeGreaterThan(0)

    const snapshot = (await getChatAcknowledgements([chat.id])).get(chat.id)?.[0]
    expect(snapshot).toMatchObject({ maxId: 12n, cleared: true })
    expect(snapshot?.user).toBeUndefined()

    const page = await Sync.getUpdates({ bucket: { type: UpdateBucket.Chat, chatId: chat.id }, seqStart: 0, limit: 100 })
    const inflated = await Sync.processChatUpdates({
      chatId: chat.id,
      userId: user.id,
      peerId: { type: { oneofKind: "user", user: { userId: BigInt(other.id) } } },
      updates: page.updates,
    })
    const tombstone = inflated.updates.find(update =>
      update.update.oneofKind === "acknowledgement" && update.update.acknowledgement.cleared
    )
    expect(tombstone?.seq).toBe(cleared.updates[0]?.seq)
    if (tombstone?.update.oneofKind === "acknowledgement") {
      expect(tombstone.update.acknowledgement.peerId).toEqual(peerId.type.oneofKind === "user"
        ? { type: { oneofKind: "user", user: { userId: BigInt(other.id) } } }
        : undefined)
    }

    const history = await getChatHistory({ peerId, mode: "older", beforeId: 16n, limit: 10 }, context)
    expect(history.acknowledgements.cursors[0]).toMatchObject({ maxId: 12n, cleared: true })
  })

  test("DM catch-up canonicalizes a chat-addressed bucket to the other user peer", async () => {
    const { user, other, chat, context, call } = await fixture()
    await call(12n)

    const result = await getUpdates({
      bucket: {
        type: {
          oneofKind: "chat",
          chat: {
            peerId: {
              type: {
                oneofKind: "chat",
                chat: { chatId: BigInt(chat.id) },
              },
            },
          },
        },
      },
      startSeq: 0n,
      seqEnd: 0n,
      totalLimit: 100,
      limit: 100,
    }, context)
    const acknowledgement = result.updates.find(update => update.update.oneofKind === "acknowledgement")
    if (acknowledgement?.update.oneofKind !== "acknowledgement") {
      throw new Error("Expected acknowledgement update")
    }
    expect(acknowledgement.update.acknowledgement.peerId).toEqual({
      type: {
        oneofKind: "user",
        user: { userId: BigInt(other.id) },
      },
    })
    expect(user.id).not.toBe(other.id)
  })

  test("concurrent requests and different actors retain independent cursors", async () => {
    const { user, other, chat, peerId, context, call } = await fixture()
    await Promise.all([12n, 10n, 12n].map(maxId => call(maxId)))
    await acknowledgeMessages(
      { peerId: { type: { oneofKind: "user", user: { userId: BigInt(user.id) } } }, maxId: 14n, clear: false, expectedRevision: 0n },
      testUtils.functionContext({ userId: other.id, sessionId: 2 }),
    )
    const rows = await db.select().from(acknowledgements).where(eq(acknowledgements.chatId, chat.id))
    expect(rows.find(row => row.userId === user.id)).toMatchObject({ maxId: 12, cleared: false })
    expect(rows.find(row => row.userId === other.id)).toMatchObject({ maxId: 14, cleared: false })
    expect(peerId.type.oneofKind).toBe("user")
    expect(context.currentUserId).toBe(user.id)
  })

  test("fresh chat/history and durable catch-up retain active cursor metadata outside the page", async () => {
    const { user, other, chat, peerId, context, call } = await fixture()
    const result = await call(12n)
    const history = await getChatHistory({ peerId, mode: "older", beforeId: 12n, limit: 10 }, context)
    expect(history.messages.some(message => message.id === 12n)).toBe(false)
    expect(history.acknowledgements.cursors[0]).toMatchObject({
      maxId: 12n,
      revision: BigInt(result.updates[0]?.seq ?? 0),
      cleared: false,
    })
    expect((await getChat({ peerId }, context)).chat.acknowledgements?.cursors[0]?.maxId).toBe(12n)

    const page = await Sync.getUpdates({ bucket: { type: UpdateBucket.Chat, chatId: chat.id }, seqStart: 0, limit: 100 })
    const inflated = await Sync.processChatUpdates({
      chatId: chat.id,
      userId: user.id,
      peerId: { type: { oneofKind: "user", user: { userId: BigInt(other.id) } } },
      updates: page.updates,
    })
    const ack = inflated.updates.find(update => update.update.oneofKind === "acknowledgement")
    expect(ack?.seq).toBeGreaterThan(0)
    if (ack?.update.oneofKind === "acknowledgement") {
      expect(ack.update.acknowledgement.maxId).toBe(12n)
      expect(ack.update.acknowledgement.revision).toBe(BigInt(ack.seq ?? 0))
    }
    const sidecars = await Sync.buildChatSidecarsForUpdates({ chatId: chat.id, userId: user.id, updates: inflated.updates })
    expect(sidecars.users.some(actor => actor.id === BigInt(user.id))).toBe(true)
  })

  test("rechecks revoked access despite a warm cache and retains historical ACK", async () => {
    const actor = await testUtils.createUser(`ack-revoked-${crypto.randomUUID()}@example.com`)
    const sender = await testUtils.createUser(`ack-revoked-sender-${crypto.randomUUID()}@example.com`)
    const chat = await testUtils.createChat(null, "Private", "thread", false, actor.id)
    if (!chat) throw new Error("Missing fixture")
    await testUtils.addParticipant(chat.id, actor.id)
    await testUtils.addParticipant(chat.id, sender.id)
    for (const messageId of [1, 2]) {
      await testUtils.createTestMessage({ messageId, chatId: chat.id, fromId: sender.id, text: "Target" })
    }
    const peerId: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } }
    const context = testUtils.functionContext({ userId: actor.id, sessionId: 4 })
    await acknowledgeMessages({ peerId, maxId: 1n, clear: false, expectedRevision: 0n }, context)
    await AccessGuards.ensureChatAccess(chat, actor.id)
    await db.delete(chatParticipants).where(and(eq(chatParticipants.chatId, chat.id), eq(chatParticipants.userId, actor.id)))
    await expect(acknowledgeMessages({ peerId, maxId: 2n, clear: false, expectedRevision: 0n }, context)).rejects.toThrow()
    const historical = (await getChatAcknowledgements([chat.id])).get(chat.id)?.[0]
    expect(historical?.maxId).toBe(1n)
    expect(historical?.user?.id).toBe(BigInt(actor.id))
  })

  test("the sender can join and remove their own Ack without clearing another person's", async () => {
    const { user, other, chat, call } = await fixture()
    await acknowledgeMessages(
      { peerId: { type: { oneofKind: "user", user: { userId: BigInt(user.id) } } }, maxId: 14n, clear: false, expectedRevision: 0n },
      testUtils.functionContext({ userId: other.id, sessionId: 2 }),
    )
    const added = (await call(14n)).updates[0]
    if (added?.update.oneofKind !== "acknowledgement") throw new Error("Missing sender Ack")
    const ack = added.update.acknowledgement
    expect(ack).toMatchObject({ userId: BigInt(user.id), maxId: 14n, cleared: false })
    expect(ack.revision).toBeGreaterThan(0n)
    expect((await call(14n)).updates[0]?.seq).toBeUndefined()
    const cleared = await call(14n, true, ack.revision)
    expect(cleared.updates[0]?.seq).toBeGreaterThan(Number(ack.revision))

    const snapshot = (await getChatAcknowledgements([chat.id])).get(chat.id)
    expect(snapshot?.find(row => row.userId === BigInt(user.id))).toMatchObject({ maxId: 14n, cleared: true })
    expect(snapshot?.find(row => row.userId === BigInt(other.id))).toMatchObject({ maxId: 14n, cleared: false })
  })

  test("self-Ack and undo reach the other sessions once with each viewer's DM peer", async () => {
    const { user, other, chat, peerId, exact } = await fixture()
    const sockets: string[] = []
    const listen = (userId: number, sessionId: number, version: ConnVersion) => {
      const id = crypto.randomUUID()
      const seen: ChatAcknowledgement[] = []
      sockets.push(id)
      connectionManager.addConnection({
        id, close() {}, subscribe() {},
        raw: {
          sendBinary(bytes: Uint8Array) {
            const { body } = ServerProtocolMessage.fromBinary(bytes)
            if (body.oneofKind === "message" && body.message.payload.oneofKind === "update") {
              for (const { update } of body.message.payload.update.updates) {
                if (update.oneofKind === "acknowledgement") seen.push(update.acknowledgement)
              }
            }
            return bytes.length
          },
        },
      } as never, version)
      expect(connectionManager.authenticateConnection(id, userId, sessionId)).toBe(true)
      return seen
    }

    try {
      const sender = listen(user.id, 1, ConnVersion.REALTIME_V3)
      const sibling = listen(user.id, 2, ConnVersion.REALTIME_V1)
      const recipient = listen(other.id, 3, ConnVersion.REALTIME_V3)
      const set = (await exact(14n)).updates[0]
      if (set?.update.oneofKind !== "acknowledgement") throw new Error("Missing self-Ack result")
      const revision = set.update.acknowledgement.revision
      await exact(14n) // A retry is answered directly and must not bounce on the other devices.
      const clear = (await exact(14n, true, revision)).updates[0]
      if (clear?.update.oneofKind !== "acknowledgement") throw new Error("Missing clear result")

      expect(sender).toHaveLength(0)
      const events = [set, clear].map(update => ({
        chatId: BigInt(chat.id), userId: BigInt(user.id), maxId: 14n,
        revision: BigInt(update.seq!), cleared: update === clear,
        messageAck: { messageId: 14n, userId: BigInt(user.id), revision: BigInt(update.seq!), cleared: update === clear },
      }))
      expect(sibling).toHaveLength(2)
      expect(recipient).toHaveLength(2)
      for (const [index, event] of events.entries()) {
        expect(sibling[index]).toMatchObject({ ...event, peerId })
        expect(recipient[index]).toMatchObject({
          ...event, peerId: { type: { oneofKind: "user", user: { userId: BigInt(user.id) } } },
        })
      }
      expect(recipient[0]?.user?.id).toBe(BigInt(user.id))
    } finally {
      for (const id of sockets) connectionManager.removeConnection(id)
    }
  })

  test("rejects service, invalid, and unauthorized targets without changing state", async () => {
    const { chat, call } = await fixture()
    for (const maxId of [0n, -1n, 11n, 16n, 18n, 20n, 2147483648n]) {
      await expect(call(maxId)).rejects.toThrow()
    }

    const owner = await testUtils.createUser(`ack-owner-${crypto.randomUUID()}@example.com`)
    const outsider = await testUtils.createUser(`ack-outsider-${crypto.randomUUID()}@example.com`)
    const privateChat = await testUtils.createChat(null, "Private", "thread", false, owner.id)
    if (!privateChat) throw new Error("Missing fixture")
    await testUtils.addParticipant(privateChat.id, owner.id)
    await testUtils.createTestMessage({ messageId: 1, chatId: privateChat.id, fromId: owner.id, text: "private" })
    await expect(acknowledgeMessages(
      { peerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(privateChat.id) } } }, maxId: 1n, clear: false, expectedRevision: 0n },
      testUtils.functionContext({ userId: outsider.id, sessionId: 3 }),
    )).rejects.toThrow()
    expect(await db.select().from(acknowledgements).where(eq(acknowledgements.chatId, chat.id))).toHaveLength(0)
  })

  test("fails cleanly before the chat update sequence overflows", async () => {
    const { chat, call } = await fixture()
    await db.update(chats).set({ updateSeq: 2_147_483_647 }).where(eq(chats.id, chat.id))

    await expect(call(10n)).rejects.toThrow()
    expect(await db.select().from(acknowledgements).where(eq(acknowledgements.chatId, chat.id))).toEqual([])
  })

  test("clear with no existing cursor is an idempotent empty result", async () => {
    const { call } = await fixture()
    expect((await call(10n, true)).updates).toEqual([])
  })
})
