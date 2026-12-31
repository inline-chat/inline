/** The answers to taking link previews off a message: one of one's own, or a site's for the whole space. */
import {
  RpcError_Code,
  Update,
  type AddSpaceUrlPreviewExclusionInput,
  type DeleteMessageAttachmentInput,
} from "@inline-chat/protocol/core"
import type { DemoModelMessage } from "./demo-content"
import { chatPeer } from "./server-model/protocol"
import type { RpcOutcome } from "./server-model"

const previewOf = (message: DemoModelMessage | undefined) => message?.extras?.attachments?.attachments[0]

const takeOff = (message: DemoModelMessage, attachmentId: bigint): Update => {
  const { attachments: _preview, ...rest } = message.extras!
  message.extras = rest
  return Update.create({
    update: {
      oneofKind: "messageAttachment",
      messageAttachment: {
        chatId: message.chatId,
        messageId: message.id,
        peerId: chatPeer(message.chatId),
        attachment: { id: attachmentId, attachment: { oneofKind: undefined } },
      },
    },
  })
}

export const removeLinkPreview = (
  message: DemoModelMessage | undefined,
  input: DeleteMessageAttachmentInput,
  selfUserId: bigint,
): RpcOutcome => {
  if (!message || previewOf(message)?.id !== input.attachmentId || message.fromId !== selfUserId) {
    return { error: { code: RpcError_Code.BAD_REQUEST, message: "attachment" } }
  }
  const update = takeOff(message, input.attachmentId)
  return { result: { oneofKind: "deleteMessageAttachment", deleteMessageAttachment: { updates: [update] } } }
}

/** The demo makes no previews of its own, so all there is to do is take the message's off. */
export const excludeLinkPreviews = (
  message: DemoModelMessage | undefined,
  { spaceId, host }: AddSpaceUrlPreviewExclusionInput,
): RpcOutcome => {
  if (!message) return { error: { code: RpcError_Code.BAD_REQUEST, message: "message" } }
  const preview = previewOf(message)
  const url = preview?.attachment.oneofKind === "urlPreview" ? preview.attachment.urlPreview.url : undefined
  const updates = preview && url && new URL(url).hostname === host ? [takeOff(message, preview.id)] : []
  return { result: { oneofKind: "addSpaceUrlPreviewExclusion", addSpaceUrlPreviewExclusion: { exclusion: { id: 1n, spaceId, host, createdBy: message.fromId, date: message.date }, updates } } }
}
