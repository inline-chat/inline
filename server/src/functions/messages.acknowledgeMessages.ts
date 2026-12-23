import type { AcknowledgeMessagesInput, AcknowledgeMessagesResult, ChatAcknowledgement, Update } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { encodeMessageAck } from "@in/server/db/models/acknowledgements"
import { ChatModel } from "@in/server/db/models/chats"
import { UsersModel } from "@in/server/db/models/users"
import { UpdatesModel } from "@in/server/db/models/updates"
import { chats, acknowledgements, messageAcknowledgements, messages, UpdateBucket } from "@in/server/db/schema"
import type { FunctionContext } from "@in/server/functions/_types"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { getUpdateGroupFromInputPeer } from "@in/server/modules/updates"
import { sendMessageToRealtimeUser } from "@in/server/realtime/message"
import { encodeOutputPeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { encodeUser } from "@in/server/realtime/encoders/encodeUser"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Log } from "@in/server/utils/log"
import { and, eq } from "drizzle-orm"

const log = new Log("functions.acknowledgeMessages")
const MAX_INT32 = 2_147_483_647

type CursorState = {
  maxId: number
  revision: number
  cleared: boolean
}

const encodeCursor = (chatId: number, userId: number, state: CursorState): ChatAcknowledgement => ({
  chatId: BigInt(chatId),
  userId: BigInt(userId),
  maxId: BigInt(state.maxId),
  revision: BigInt(state.revision),
  cleared: state.cleared,
  messageAck: encodeMessageAck({ ...state, messageId: state.maxId, userId }),
})

const nextRevision = (updateSeq: number | null): number => {
  const current = updateSeq ?? 0
  if (!Number.isSafeInteger(current) || current < 0 || current >= MAX_INT32) {
    throw RealtimeRpcError.InternalError()
  }
  return current + 1
}

/** Explicit ACK state only: no read, notification, dialog, or reaction mutation. */
export async function acknowledgeMessages(input: AcknowledgeMessagesInput, context: FunctionContext): Promise<AcknowledgeMessagesResult> {
  if (!input.peerId) throw RealtimeRpcError.PeerIdInvalid()
  const independent = input.messageId !== undefined
  const targetId = input.messageId ?? input.maxId
  if ((independent && input.maxId !== 0n) || targetId <= 0n || targetId > BigInt(MAX_INT32)) {
    throw RealtimeRpcError.BadRequest()
  }
  if (input.expectedRevision < 0n || input.expectedRevision > BigInt(MAX_INT32)) throw RealtimeRpcError.BadRequest()
  const messageId = Number(targetId)
  const userId = context.currentUserId
  const expectedRevision = Number(input.expectedRevision)
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peerId, context)
  await AccessGuards.ensureChatAccess(chat, context.currentUserId)

  const result = await db.transaction(async tx => {
    // One chat lock owns cursor intent order and durable sequence allocation.
    const [lockedChat] = await tx.select().from(chats).where(eq(chats.id, chat.id)).for("update").limit(1)
    if (!lockedChat) throw RealtimeRpcError.ChatIdInvalid()
    // This uncached projection observes revocation that committed while we waited.
    const access = await getEffectiveChatAccessUserIds(tx, [chat.id], { userIds: [context.currentUserId] })
    if (!access.get(chat.id)?.has(context.currentUserId)) throw RealtimeRpcError.PeerIdInvalid()

    const [previous] = await tx.select({
      maxId: acknowledgements.maxId,
      revision: acknowledgements.revision,
      cleared: acknowledgements.cleared,
    }).from(acknowledgements)
      .where(and(eq(acknowledgements.chatId, chat.id), eq(acknowledgements.userId, context.currentUserId)))
      .limit(1)

    const key = { chatId: chat.id, messageId, userId }
    const exactKey = and(
      eq(messageAcknowledgements.chatId, chat.id),
      eq(messageAcknowledgements.messageId, messageId),
      eq(messageAcknowledgements.userId, userId),
    )
    const [stored] = await tx.select().from(messageAcknowledgements).where(exactKey).limit(1)
    // An older server writes only the marker, during a deploy or a rollback.
    // When it is newer, it is this message's state.
    const exact = previous?.maxId === messageId && previous.revision > (stored?.revision ?? -1)
      ? { ...key, revision: previous.revision, cleared: previous.cleared }
      : stored

    // Old callers compare against their single visible marker. New callers
    // compare against only this message, even on a retry of the first write.
    const observed = independent ? exact : previous
    const sameTarget = independent || previous?.maxId === messageId
    const stale = expectedRevision !== (observed?.revision ?? 0)
    // Pre-revision clients can advance to an unseen target. A delayed zero
    // cannot revive a cleared ACK or move back to an already touched message.
    const legacyAdvance = !independent && previous !== undefined && expectedRevision === 0
      && messageId > previous.maxId && !exact
    const unchanged = input.clear
      ? !sameTarget || !observed || observed.cleared
      : sameTarget && observed?.cleared === false
    const ignored = unchanged || (stale && !legacyAdvance)

    if (!input.clear) {
      // Preserve deleted-target retry safety without admitting new invalid targets.
      const [target] = await tx.select({
        systemMessageEncrypted: messages.systemMessageEncrypted,
        systemMessageIv: messages.systemMessageIv,
        systemMessageTag: messages.systemMessageTag,
      }).from(messages)
        .where(and(eq(messages.chatId, chat.id), eq(messages.messageId, messageId)))
        .for("key share")
        .limit(1)
      if (!target && !ignored) throw RealtimeRpcError.BadRequest()
      if (target && (target.systemMessageEncrypted !== null
        || target.systemMessageIv !== null || target.systemMessageTag !== null)) {
        throw RealtimeRpcError.BadRequest()
      }
    }

    if (ignored) {
      const cursor = previous ? encodeCursor(chat.id, userId, previous) : undefined
      if (independent && cursor) cursor.messageAck = exact ? encodeMessageAck(exact) : undefined
      return { acknowledgement: independent && !exact ? undefined : cursor, changed: false as const }
    }

    const revision = nextRevision(lockedChat.updateSeq)
    const state = { ...key, revision, cleared: input.clear }
    // A clear on a hidden message leaves the legacy marker and its CAS
    // revision untouched. Its envelope still carries the new exact change.
    const keepMarker = input.clear && previous && previous.maxId !== messageId
    const marker = keepMarker ? previous : { maxId: messageId, revision, cleared: input.clear }
    if (!keepMarker) {
      // Older apps read this one marker per person and chat.
      await tx.insert(acknowledgements).values({ chatId: chat.id, userId, ...marker }).onConflictDoUpdate({
        target: [acknowledgements.chatId, acknowledgements.userId],
        set: marker,
      })
    }
    if (input.clear) {
      // An undo only changes a state that exists; the message may be gone.
      await tx.update(messageAcknowledgements).set({ revision, cleared: true }).where(exactKey)
    } else {
      await tx.insert(messageAcknowledgements).values(state).onConflictDoUpdate({
        target: [messageAcknowledgements.chatId, messageAcknowledgements.messageId, messageAcknowledgements.userId],
        set: { revision, cleared: false },
      })
    }
    const acknowledgement = encodeCursor(chat.id, userId, marker)
    acknowledgement.messageAck = encodeMessageAck(state)
    const change = await UpdatesModel.insertUpdate(tx, {
      bucket: UpdateBucket.Chat,
      entity: lockedChat,
      update: { oneofKind: "acknowledgement", acknowledgement },
    })
    if (change.seq !== revision) throw RealtimeRpcError.InternalError()
    await tx.update(chats).set({ updateSeq: change.seq, lastUpdateDate: change.date }).where(eq(chats.id, chat.id))
    return { acknowledgement, changed: true as const, ...change }
  })

  const acknowledgement = result.acknowledgement
  if (!acknowledgement) return { updates: [] }

  const user = await (async () => {
    try {
      const [actor] = await UsersModel.getUsersWithPhotos([context.currentUserId])
      return actor ? encodeUser({ user: actor.user, photoFile: actor.photoFile, min: true }) : undefined
    } catch (error) {
      // The cursor and durable replay already committed. A missing profile
      // sidecar must not turn a successful ACK into a false RPC failure.
      log.warn("Failed to hydrate committed acknowledgement actor", {
        chatId: chat.id,
        userId: context.currentUserId,
        revision: acknowledgement.revision,
        error,
      })
      return undefined
    }
  })()
  const forViewer = (currentUserId: number): Update => ({
    ...(result.changed ? { seq: result.seq, date: encodeDateStrict(result.date) } : {}),
    update: { oneofKind: "acknowledgement", acknowledgement: {
      ...acknowledgement,
      user,
      peerId: encodeOutputPeerFromChat(chat, { currentUserId }),
    } },
  })

  if (result.changed) {
    try {
      const updateGroup = await getUpdateGroupFromInputPeer(input.peerId, context)
      await Promise.all(updateGroup.userIds.map(userId =>
        sendMessageToRealtimeUser(userId, {
          oneofKind: "update",
          update: { updates: [forViewer(userId)] },
        }, {
          skipSessionId: userId === context.currentUserId ? context.currentSessionId : undefined,
        })
      ))
    } catch (error) {
      // State and durable replay already committed; live fanout is best effort.
      log.warn("Failed to fan out committed acknowledgement update", {
        chatId: chat.id,
        userId: context.currentUserId,
        revision: acknowledgement.revision,
        error,
      })
    }
  }
  return { updates: [forViewer(context.currentUserId)] }
}
