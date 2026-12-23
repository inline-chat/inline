import { SendMessageInput, SendMessageResult } from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Functions } from "@in/server/functions"
import { checkRemoteVideo, withoutRemoteVideoLink } from "@in/server/modules/remoteVideo"

export const sendMessage = async (
  input: SendMessageInput,
  handlerContext: HandlerContext,
): Promise<SendMessageResult> => {
  if (!input.peerId) {
    throw RealtimeRpcError.PeerIdInvalid()
  }

  let media = input.media?.media
  // Media only a later server knows: the message would be stored without it, often with nothing in it.
  if (input.media && !media?.oneofKind) throw RealtimeRpcError.BadRequest()
  const remoteVideo = media?.oneofKind === "remoteVideo" ? await checkRemoteVideo(media.remoteVideo) : undefined
  const { text, entities } = remoteVideo && input.message
    ? withoutRemoteVideoLink(input.message, input.entities, remoteVideo)
    : { text: input.message, entities: input.entities }

  const result = await Functions.messages.sendMessage(
    {
      peerId: input.peerId,
      message: text,
      replyToMessageId: input.replyToMsgId,
      replyQuote: input.replyQuote,
      randomId: input.randomId,
      photoId: media?.oneofKind === "photo" ? media.photo.photoId : undefined,
      videoId: media?.oneofKind === "video" ? media.video.videoId : undefined,
      documentId: media?.oneofKind === "document" ? media.document.documentId : undefined,
      voiceId: media?.oneofKind === "voice" ? media.voice.voiceId : undefined,
      stickerId: media?.oneofKind === "sticker" ? media.sticker.stickerId : undefined,
      gifId: media?.oneofKind === "gif" ? media.gif.gifId : undefined,
      remoteVideo,
      nudge: media?.oneofKind === "nudge",
      sendDate: input.temporarySendDate ? Number(input.temporarySendDate) : undefined,
      isSticker: input.isSticker ?? false,
      entities,
      actions: input.actions,
      // Structured content is laid over the literal text, so Markdown stays off.
      parseMarkdown: input.blockContent ? input.parseMarkdown : input.parseMarkdown ?? (handlerContext.isBot ? true : undefined),
      botBlockContent: input.blockContent,
      sendMode: input.sendMode ?? undefined,
      initialAgentContext: input.initialAgentContext,
      sourceChatId: input.sourceChatId === undefined ? undefined : Number(input.sourceChatId),
      addMentionedUsers: input.addMentionedUsers === true,
      via: input.via,
      groupedId: input.groupedId,
      // Legacy sockets know whether they belong to a bot; V3 leaves it to a cached lookup.
      paceBotSender: { isBot: handlerContext.isBot },
    },
    {
      currentSessionId: handlerContext.sessionId,
      currentUserId: handlerContext.userId,
      isBot: handlerContext.isBot,
    },
  )

  return {
    updates: result.updates,
    addedUserIds: (result.mentionAdds?.addedUserIds ?? []).map(BigInt),
    unaddedUserIds: (result.mentionAdds?.unaddedUserIds ?? []).map(BigInt),
  }
}
