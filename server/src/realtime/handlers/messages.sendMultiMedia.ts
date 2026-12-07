import type { SendMultiMediaInput, SendMultiMediaResult } from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Functions } from "@in/server/functions"

export const sendMultiMedia = async (
  input: SendMultiMediaInput,
  handlerContext: HandlerContext,
): Promise<SendMultiMediaResult> => {
  if (!input.peerId) throw RealtimeRpcError.PeerIdInvalid()

  const items = input.items.map((item) => {
    const media = item.media?.media
    return {
      randomId: item.randomId,
      photoId: media?.oneofKind === "photo" ? media.photo.photoId : undefined,
      videoId: media?.oneofKind === "video" ? media.video.videoId : undefined,
      documentId: media?.oneofKind === "document" ? media.document.documentId : undefined,
      message: item.message,
      entities: item.entities,
    }
  })

  const result = await Functions.messages.sendMultiMedia(
    {
      peerId: input.peerId,
      replyToMessageId: input.replyToMsgId,
      sendMode: input.sendMode ?? undefined,
      groupedId: input.groupedId,
      sendDate: input.temporarySendDate ? Number(input.temporarySendDate) : undefined,
      items,
      paceBotSender: { isBot: handlerContext.isBot },
    },
    {
      currentSessionId: handlerContext.sessionId,
      currentUserId: handlerContext.userId,
      isBot: handlerContext.isBot,
    },
  )

  return { updates: result.updates }
}
