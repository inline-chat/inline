import type { GetPeerPhotoInput, GetPeerPhotoResult } from "@inline-chat/protocol/core"
import { getPhotosByIds } from "@in/server/db/models/files"
import { InMemoryRateLimiter } from "@in/server/modules/oauth/rateLimiter"
import { isCurrentPeerPhoto, peerPhotoUserId } from "@in/server/modules/users/peerPhotoAccess"
import { encodePhoto } from "@in/server/realtime/encoders/encodePhoto"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import type { HandlerContext } from "@in/server/realtime/types"

const lookupLimiter = new InMemoryRateLimiter({ capacity: 10_000 })

/**
 * A peer's current photo with every size: file identities for native downloads
 * (FilePeerPhotoLocation) and signed URLs for the fallback path. Clients call it once per photo,
 * when a view needs more than the small size every user object carries.
 */
export async function getPeerPhotoHandler(input: GetPeerPhotoInput, context: HandlerContext): Promise<GetPeerPhotoResult> {
  const userId = peerPhotoUserId(input.peerId, context.userId)
  if (userId === undefined) throw RealtimeRpcError.BadRequest()
  if (!lookupLimiter.consume({
    key: `get-peer-photo:${context.userId}`,
    nowMs: Date.now(),
    rule: { max: 300, windowMs: 60_000 },
  }).allowed) {
    throw RealtimeRpcError.RateLimit()
  }

  // Replaced, removed and unknown photos fail the same way; the client refetches the peer.
  if (!await isCurrentPeerPhoto(userId, input.photoId, context.userId)) throw RealtimeRpcError.BadRequest()
  const [photo] = await getPhotosByIds([input.photoId])
  if (!photo) throw RealtimeRpcError.BadRequest()
  return { photo: encodePhoto({ photo }) }
}
