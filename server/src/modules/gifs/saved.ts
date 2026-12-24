import type { SavedGifs, UpdateSavedGifsInput } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { chats, files, gifs, messages, savedGifs, spaces, videos } from "@in/server/db/schema"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { checkRemoteVideo } from "@in/server/modules/remoteVideo"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { INLINE_TRANSFER_MAX_LOCATOR_ID } from "@inline-chat/protocol/transfers"
import { and, eq } from "drizzle-orm"
import { gifOfVideo, isGif, loadSavedGifs, notifySavedGifsChanged, putSavedGif, requireGifsEnabled, savedCopyOf } from "./gifsModel"

const unavailable = () => RealtimeRpcError.BadRequestWithReason("This GIF isn't available.")

/** The GIF in a message, for someone who can read the message. */
async function messageVideo(chatId: bigint, messageId: bigint, userId: number): Promise<number> {
  if ([chatId, messageId].some((id) => id <= 0n || id > INLINE_TRANSFER_MAX_LOCATOR_ID)) throw unavailable()
  const [scope] = await db.select({ chat: chats, spaceDeleted: spaces.deleted }).from(chats)
    .leftJoin(spaces, eq(spaces.id, chats.spaceId))
    .where(eq(chats.id, Number(chatId)))
    .limit(1)
  if (!scope || scope.spaceDeleted !== null) throw unavailable()
  await AccessGuards.ensureChatReadAccess(scope.chat, userId)
  const [video] = await db.select({ id: videos.id, isAnimated: videos.isAnimated, hasAudio: videos.hasAudio })
    .from(messages)
    .innerJoin(videos, eq(videos.id, messages.videoId))
    .where(and(eq(messages.chatId, scope.chat.id), eq(messages.messageId, Number(messageId))))
    .limit(1)
  if (!video || !isGif(video)) throw unavailable()
  return video.id
}

/** A GIF the user uploaded. */
async function uploadedVideo(videoId: bigint, userId: number): Promise<number> {
  if (videoId <= 0n || videoId > BigInt(Number.MAX_SAFE_INTEGER)) throw unavailable()
  const [video] = await db.select({ id: videos.id, isAnimated: videos.isAnimated, hasAudio: videos.hasAudio })
    .from(videos)
    .innerJoin(files, eq(files.id, videos.fileId))
    .where(and(eq(videos.id, Number(videoId)), eq(files.userId, userId)))
    .limit(1)
  if (!video || !isGif(video)) throw unavailable()
  return video.id
}

/** Makes one change to a user's saved GIFs and returns all of them. Every change can be repeated safely. */
export async function updateSavedGifs(
  { change }: UpdateSavedGifsInput,
  { userId, sessionId }: { userId: number; sessionId: number },
): Promise<SavedGifs> {
  if (change.oneofKind !== "remove") requireGifsEnabled()
  switch (change.oneofKind) {
    case "addMessage": {
      const videoId = await messageVideo(change.addMessage.chatId, change.addMessage.messageId, userId)
      await db.transaction(async (tx) => putSavedGif(tx, userId, await gifOfVideo(tx, videoId)))
      break
    }
    case "addUpload": {
      const { videoId, copiedFrom } = change.addUpload
      const origin = copiedFrom && await checkRemoteVideo(copiedFrom)
      const upload = await uploadedVideo(videoId, userId)
      await db.transaction(async (tx) => {
        const known = origin && await savedCopyOf(tx, userId, origin)
        // Also noted when the user has one already, so that every copy of a site's videos can be found.
        const gif = await gifOfVideo(tx, upload, origin)
        await putSavedGif(tx, userId, known ?? gif)
      })
      break
    }
    case "addGif": {
      const [gif] = await db.select({ id: gifs.id }).from(gifs).where(eq(gifs.id, change.addGif)).limit(1)
      if (!gif) throw unavailable()
      await db.transaction((tx) => putSavedGif(tx, userId, gif.id))
      break
    }
    case "remove":
      await db.delete(savedGifs).where(and(eq(savedGifs.userId, userId), eq(savedGifs.gifId, change.remove)))
      break
    default:
      throw RealtimeRpcError.BadRequest()
  }
  notifySavedGifsChanged(userId, sessionId)
  return (await loadSavedGifs(userId))!
}
