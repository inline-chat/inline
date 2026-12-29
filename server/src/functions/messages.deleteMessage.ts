import type { InputPeer, Update } from "@inline-chat/protocol/core"
import { ChatModel } from "@in/server/db/models/chats"
import { MessageModel } from "@in/server/db/models/messages"
import type { FunctionContext } from "@in/server/functions/_types"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import type { UpdateGroup } from "../modules/updates"
import { getUpdateGroupFromInputPeer } from "../modules/updates"
import { RealtimeUpdates } from "../realtime/message"
import type { UpdateSeqAndDate } from "@in/server/db/models/updates"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { Notifications } from "@in/server/modules/notifications/notifications"
import { getUsersCounting } from "@in/server/modules/notifications/appBadge"
import {
  emitMessageSubthreadUpdateIfNeeded,
  getSubthreadParentMessageRef,
  isLinkedSubthread,
  isReplyThread,
  queueSubthreadParentUpdate,
} from "@in/server/modules/subthreads"
import { pushChatMetadataUpdates } from "@in/server/modules/chatMetadataUpdatePush"
import { deleteBacklinkMessages, getBacklinkMessagesForSourceMessages } from "@in/server/modules/threadGraph"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { registerPostCommitHook } from "@in/server/db/commitHooks"
import { chats, members, messages, translations, type DbChat } from "@in/server/db/schema"
import { and, eq, inArray } from "drizzle-orm"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { BotUpdateProjector } from "@in/server/modules/botUpdates/projector"
import { hasImportedAgentMessages } from "@in/server/modules/agentSessions/service"
import { decryptSystemMessagePayload } from "@in/server/modules/systemMessages/payload"
import { DeliverySteps } from "@in/server/modules/message/delivery/steps"

type Input = {
  messageIds: bigint[]
  peer: InputPeer
}

type Output = {
  updates: Update[]
}

export const deleteMessage = async (input: Input, context: FunctionContext): Promise<Output> => {
  return deleteMessageWithOptions(input, context)
}

/** The caller owns the parent chat before the child, and publishes only after commit. */
export async function deleteSubthreadParentPlacement(
  childChatId: number,
  context: FunctionContext,
  tx: Transaction,
): Promise<void> {
  const parentMessage = await getSubthreadParentMessageRef(childChatId, tx)
  if (!parentMessage) return

  const inputPeer: InputPeer = {
    type: { oneofKind: "chat", chat: { chatId: BigInt(parentMessage.parentChatId) } },
  }
  const messageIds = [BigInt(parentMessage.parentMessageId)]
  const [parentChat] = await tx.select().from(chats).where(eq(chats.id, parentMessage.parentChatId)).limit(1)
  if (!parentChat) throw RealtimeRpcError.ChatIdInvalid()
  if (await hasImportedAgentMessages(parentChat.id, [parentMessage.parentMessageId], tx)) {
    throw RealtimeRpcError.AgentSessionMessageImmutable()
  }
  await tx.delete(translations).where(and(eq(translations.chatId, parentMessage.parentChatId), eq(translations.messageId, parentMessage.parentMessageId)))
  const counting = await getUsersCounting([parentChat.id], { messageIds: [parentMessage.parentMessageId], query: tx })
  const { update, metadataChatUpdates } = await MessageModel.deleteMessages(messageIds, parentMessage.parentChatId, tx)
  registerPostCommitHook(tx, Symbol("deleted-subthread-placement"), {
    run: async () => {
      await pushUpdates({ inputPeer, messageIds, currentUserId: context.currentUserId, update })
      await pushChatMetadataUpdates({ currentUserId: context.currentUserId, chatUpdates: metadataChatUpdates })
      if (isReplyThread(parentChat)) {
        await emitMessageSubthreadUpdateIfNeeded({ chatId: parentChat.id, currentUserId: context.currentUserId })
      } else if (isLinkedSubthread(parentChat)) {
        queueSubthreadParentUpdate({ chatId: parentChat.id, currentUserId: context.currentUserId, reason: "message deletion" })
      }
      Notifications.refreshBadge(counting, parentChat.id)
    },
  })
}

async function deleteMessageWithOptions(
  input: Input,
  context: FunctionContext,
  options: { trustedPlacementCleanup?: boolean } = {},
): Promise<Output> {
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peer, context)
  if (!options.trustedPlacementCleanup) {
    await AccessGuards.ensureChatAccess(chat, context.currentUserId)
  }

  const numericMessageIds = input.messageIds
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0)
  if (await hasImportedAgentMessages(chat.id, numericMessageIds)) {
    throw RealtimeRpcError.AgentSessionMessageImmutable()
  }

  if (!options.trustedPlacementCleanup) {
    await ensureDeleteAllowed({
      chat,
      messageIds: input.messageIds,
      currentUserId: context.currentUserId,
    })
  }

  const backlinkMessages = options.trustedPlacementCleanup
    ? []
    : await getBacklinkMessagesForSourceMessages({
        chatId: chat.id,
        messageIds: input.messageIds,
      })

  const selectedRows = numericMessageIds.length === 0 ? [] : await db.select({
    messageId: messages.messageId,
    countsAsUnread: messages.countsAsUnread,
    systemMessageEncrypted: messages.systemMessageEncrypted,
    systemMessageIv: messages.systemMessageIv,
    systemMessageTag: messages.systemMessageTag,
  }).from(messages).where(and(eq(messages.chatId, chat.id), inArray(messages.messageId, numericMessageIds)))
  const quietGeneratedIds = new Set(selectedRows
    .filter((row) => row.countsAsUnread === false && row.systemMessageEncrypted !== null && row.systemMessageIv !== null && row.systemMessageTag !== null && decryptSystemMessagePayload({ encrypted: row.systemMessageEncrypted, iv: row.systemMessageIv, authTag: row.systemMessageTag }).event?.oneofKind === "gridTranscript")
    .map((row) => row.messageId))
  const ordinaryMessageIds = input.messageIds.filter((id) => !quietGeneratedIds.has(Number(id)))
  const onlyQuietGenerated = selectedRows.length > 0 && ordinaryMessageIds.length === 0

  const counted = options.trustedPlacementCleanup ? [] : await getUsersCounting([chat.id], { messageIds: ordinaryMessageIds.map(Number) })
  const { update, metadataChatUpdates } = await MessageModel.deleteMessages(input.messageIds, chat.id)
  const { currentUserId } = context
  const deletion: StoredDeletion = { inputPeer: input.peer, messageIds: input.messageIds, currentUserId, update }

  // The messages are gone, so nothing after this may fail the delete: the person would see an error, and
  // asking again is refused because there is nothing left to delete.
  const steps = new DeliverySteps({ chatId: chat.id, messageId: Number(input.messageIds[0]) })
  /** Tries once while the person waits, and goes on in the background if that fails. */
  const attempt = async <T>(name: string, work: () => Promise<T>): Promise<T | undefined> => {
    const done = await steps.run(name, async () => ({ value: await work() }))
    if (!done) steps.background(name, () => steps.retry(name, work))
    return done?.value
  }

  if (!options.trustedPlacementCleanup && ordinaryMessageIds.length > 0) {
    steps.start("tell bots about the deletion", () =>
      BotUpdateProjector.messageRoutesDeleted({ chatId: chat.id, messageIds: ordinaryMessageIds }),
    )
  }
  const backlinkSelfUpdates = await attempt("delete links back to the messages", () =>
    deleteBacklinkMessages(backlinkMessages, { currentUserId }),
  )

  const audience = await attempt("push the deletion", () => pushUpdates(deletion))

  const metadata = await attempt("push the threads that lost their message", () =>
    pushChatMetadataUpdates({ currentUserId, chatUpdates: metadataChatUpdates }),
  )

  if (isReplyThread(chat) && !onlyQuietGenerated) {
    await attempt("update the reply thread's card", () =>
      emitMessageSubthreadUpdateIfNeeded({ chatId: chat.id, currentUserId }),
    )
  } else if (isLinkedSubthread(chat) && !onlyQuietGenerated) {
    queueSubthreadParentUpdate({ chatId: chat.id, currentUserId, reason: "message deletion" })
  }

  if (!options.trustedPlacementCleanup && ordinaryMessageIds.length > 0) {
    await attempt("remove the messages' notifications", async () => {
      const { userIds } = audience ?? (await getUpdateGroupFromInputPeer(input.peer, { currentUserId }))
      await Promise.all(
        userIds.map((userId) =>
          Notifications.sendMessageDeletedToUser({
            userId,
            threadId: `chat_${chat.id}`,
            messageIds: ordinaryMessageIds.map((id) => id.toString()),
          }),
        ),
      )
    })
    Notifications.refreshBadge(counted, chat.id)
  }

  return {
    updates: [
      deletionUpdateFor(currentUserId, deletion),
      ...(metadata?.selfUpdates ?? []),
      ...(backlinkSelfUpdates ?? []),
    ],
  }
}

async function ensureDeleteAllowed(input: {
  chat: DbChat
  messageIds: bigint[]
  currentUserId: number
}): Promise<void> {
  if (input.chat.spaceId === null) {
    return
  }

  const messageIds = input.messageIds
    .map((id) => Number(id))
    .filter((id) => Number.isSafeInteger(id) && id > 0)

  if (messageIds.length === 0) {
    return
  }

  const rows = await db
    .select({
      messageId: messages.messageId,
      fromId: messages.fromId,
    })
    .from(messages)
    .where(and(eq(messages.chatId, input.chat.id), inArray(messages.messageId, messageIds)))

  if (rows.every((message) => message.fromId === input.currentUserId)) {
    return
  }

  const [member] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.spaceId, input.chat.spaceId), eq(members.userId, input.currentUserId)))
    .limit(1)

  if (member?.role === "admin" || member?.role === "owner") {
    return
  }

  throw RealtimeRpcError.SpaceAdminRequired()
}

// ------------------------------------------------------------
// Updates
// ------------------------------------------------------------

type StoredDeletion = {
  inputPeer: InputPeer
  messageIds: bigint[]
  currentUserId: number
  update: UpdateSeqAndDate
}

/** In a direct chat each side knows the chat as the other person. */
function deletionUpdateFor(
  userId: number,
  { inputPeer, messageIds, currentUserId, update }: StoredDeletion,
  isPrivate = false,
): Update {
  const peerForUser: InputPeer =
    isPrivate && userId !== currentUserId
      ? { type: { oneofKind: "user", user: { userId: BigInt(currentUserId) } } }
      : inputPeer
  return {
    update: {
      oneofKind: "deleteMessages",
      deleteMessages: {
        messageIds: messageIds.map((id) => BigInt(id)),
        peerId: Encoders.peerFromInputPeer({ inputPeer: peerForUser, currentUserId }),
      },
    },
    seq: update.seq,
    date: encodeDateStrict(update.date),
  }
}

/** Tells everyone in the chat, on every device, that the messages are gone. */
const pushUpdates = async (deletion: StoredDeletion): Promise<UpdateGroup> => {
  const updateGroup = await getUpdateGroupFromInputPeer(deletion.inputPeer, { currentUserId: deletion.currentUserId })
  for (const userId of updateGroup.userIds) {
    RealtimeUpdates.pushToUser(userId, [deletionUpdateFor(userId, deletion, updateGroup.type === "dmUsers")])
  }
  return updateGroup
}
