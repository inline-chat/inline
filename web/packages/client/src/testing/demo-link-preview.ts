/** The answer to taking the link preview off a message of one's own. */
import {
  RpcError_Code,
  Update,
  type DeleteMessageAttachmentInput,
} from "@inline-chat/protocol/core"
import type { DemoModelMessage } from "./demo-content"
import { chatPeer } from "./server-model/protocol"
import type { RpcOutcome } from "./server-model"

export const removeLinkPreview = (
  message: DemoModelMessage | undefined,
  input: DeleteMessageAttachmentInput,
  selfUserId: bigint,
): RpcOutcome => {
  if (message?.extras?.attachments?.attachments[0]?.id !== input.attachmentId || message.fromId !== selfUserId) {
    return { error: { code: RpcError_Code.BAD_REQUEST, message: "attachment" } }
  }
  const { attachments: _preview, ...rest } = message.extras
  message.extras = rest
  const update = Update.create({
    update: {
      oneofKind: "messageAttachment",
      messageAttachment: {
        chatId: message.chatId,
        messageId: message.id,
        peerId: chatPeer(message.chatId),
        attachment: { id: input.attachmentId, attachment: { oneofKind: undefined } },
      },
    },
  })
  return { result: { oneofKind: "deleteMessageAttachment", deleteMessageAttachment: { updates: [update] } } }
}
