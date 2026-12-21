import type { AgentThreadContext, InputPeer, MessageAttachment, Update } from "@inline-chat/protocol/core"
import { MessageModel } from "@in/server/db/models/messages"
import type { UpdateSeqAndDate } from "@in/server/db/models/updates"
import type { UpdateGroup } from "@in/server/modules/updates"
import { encodeMessageAttachment, encodeMessageAttachmentUpdate } from "@in/server/realtime/encoders/encodeMessageAttachment"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeUpdates } from "@in/server/realtime/message"
import type { DeliverySteps } from "./steps"

export type MessageInfo = Omit<Parameters<typeof Encoders.message>[0], "encodingForUserId" | "encodingForPeer">

/** Who is being told, and how they address the chat. */
export type Addressing = { senderUserId: number; inputPeer: InputPeer; isPrivate: boolean }

/** The chat as `userId` addresses it: the sender's DM peer is the recipient, and the recipient's is the sender. */
const peerFor = (userId: number, { senderUserId, inputPeer, isPrivate }: Addressing): InputPeer =>
  isPrivate && userId !== senderUserId
    ? { type: { oneofKind: "user", user: { userId: BigInt(senderUserId) } } }
    : inputPeer

export const encodeMessageFor = (userId: number, messageInfo: MessageInfo, addressing: Addressing) =>
  Encoders.message({
    ...messageInfo,
    encodingForPeer: { inputPeer: peerFor(userId, addressing) },
    encodingForUserId: userId,
  })

export const newMessageUpdateFor = (
  userId: number,
  messageInfo: MessageInfo,
  update: UpdateSeqAndDate,
  addressing: Addressing,
): Update => ({
  update: { oneofKind: "newMessage", newMessage: { message: encodeMessageFor(userId, messageInfo, addressing) } },
  seq: update.seq,
  date: encodeDateStrict(update.date),
})

/** Tells the sender which message its random id became. */
export const messageIdUpdate = (messageInfo: MessageInfo): Update => ({
  update: {
    oneofKind: "updateMessageId",
    updateMessageId: {
      messageId: BigInt(messageInfo.message.messageId),
      randomId: messageInfo.message.randomId ?? 0n,
    },
  },
})

export const agentContextUpdate = (
  chatId: number,
  agentContext: { value: AgentThreadContext; update: UpdateSeqAndDate },
): Update => ({
  update: { oneofKind: "chatInfo", chatInfo: { chatId: BigInt(chatId), agentContext: agentContext.value } },
  seq: agentContext.update.seq,
  date: encodeDateStrict(agentContext.update.date),
})

export const attachmentUpdateFor = (
  userId: number,
  attachment: MessageAttachment,
  messageInfo: MessageInfo,
  addressing: Addressing,
): Update =>
  encodeMessageAttachmentUpdate({
    messageId: BigInt(messageInfo.message.messageId),
    chatId: BigInt(messageInfo.message.chatId),
    encodingForUserId: userId,
    encodingForPeer: { inputPeer: peerFor(userId, addressing) },
    attachment,
  })

/** The attachments stored with a message, as clients see them, next to their stored form. */
export async function loadSentAttachments(messageGlobalId: bigint) {
  const byMessageId = await MessageModel.getAttachmentsByMessageGlobalIds([messageGlobalId])
  const stored = MessageModel.processAttachments(byMessageId.get(messageGlobalId) ?? [])
  return { stored, encoded: stored.map(encodeMessageAttachment).filter((attachment) => attachment !== null) }
}

/** Pushes to everyone at once. One recipient's failure is theirs alone. */
export async function pushToAudience(
  steps: DeliverySteps,
  name: string,
  audience: UpdateGroup,
  updatesFor: (userId: number) => Update[],
  sender: { userId: number; skipSessionId: number | undefined },
): Promise<void> {
  await Promise.all(
    audience.userIds.map((userId) =>
      steps.run(name, () =>
        RealtimeUpdates.pushToUser(
          userId,
          updatesFor(userId),
          userId === sender.userId ? { skipSessionId: sender.skipSessionId } : undefined,
        ),
      ),
    ),
  )
}
