import type { GetStickerPackInput, GetStickerPackResult, StickerLibrary, UpdateStickerLibraryInput } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { stickerPacks, stickers, userStickerPacks, userStickers } from "@in/server/db/schema"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { and, count, eq, isNotNull, isNull, ne } from "drizzle-orm"
import {
  MAX_FAVORITES,
  addPackToLibrary,
  encodePackForUser,
  findPack,
  findSendableSticker,
  isAvailable,
  loadLibrary,
  notifyLibraryChanged,
  orderLibrary,
  packStickers,
} from "./stickersModel"

const unavailable = (what: string) => RealtimeRpcError.BadRequestWithReason(`This ${what} isn't available.`)

export async function getStickerPack(input: GetStickerPackInput, { userId }: { userId: number }): Promise<GetStickerPackResult> {
  if (input.pack.oneofKind === undefined) throw RealtimeRpcError.BadRequest()
  const pack = await findPack(input.pack.oneofKind === "packId" ? { id: input.pack.packId } : { slug: input.pack.slug })
  if (!pack) throw unavailable("sticker pack")
  const [encoded, contents] = await Promise.all([encodePackForUser(pack, userId), packStickers(pack.id)])
  return { pack: encoded, stickers: contents }
}

/** Makes one change to a library and returns all of it. Every change can be repeated safely. */
export async function updateLibrary(
  { change }: UpdateStickerLibraryInput,
  { userId, sessionId }: { userId: number; sessionId: number },
): Promise<StickerLibrary> {
  const ofSticker = (id: bigint) => and(eq(userStickers.userId, userId), eq(userStickers.stickerId, id))
  const dropUnused = () => db.delete(userStickers)
    .where(and(eq(userStickers.userId, userId), isNull(userStickers.favoriteAt), isNull(userStickers.usedAt)))
  switch (change.oneofKind) {
    case "addPack": {
      const pack = await findPack({ id: change.addPack })
      if (!pack) throw unavailable("sticker pack")
      if (!await db.transaction((tx) => addPackToLibrary(tx, userId, pack.id))) {
        throw RealtimeRpcError.BadRequestWithReason("Your sticker library is full. Remove a pack first.")
      }
      break
    }
    case "removePack":
      await db.delete(userStickerPacks)
        .where(and(eq(userStickerPacks.userId, userId), eq(userStickerPacks.packId, change.removePack)))
      break
    case "orderPacks": {
      const { packIds } = change.orderPacks
      await db.transaction((tx) => orderLibrary(tx, userId, packIds))
      break
    }
    case "addFavorite": {
      const found = await findSendableSticker(change.addFavorite, { forwarding: false })
      if (!found) throw unavailable("sticker")
      // Only the ones that are shown, as the others can't be removed to make room.
      const [favorites] = await db.select({ count: count() }).from(userStickers)
        .innerJoin(stickers, eq(stickers.id, userStickers.stickerId))
        .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
        .where(and(
          eq(userStickers.userId, userId), isNotNull(userStickers.favoriteAt), ne(userStickers.stickerId, found.sticker.id),
          isAvailable,
        ))
      if ((favorites?.count ?? 0) >= MAX_FAVORITES) {
        throw RealtimeRpcError.BadRequestWithReason("Your favorites are full. Remove a sticker first.")
      }
      const favoriteAt = new Date()
      await db.insert(userStickers).values({ userId, stickerId: found.sticker.id, favoriteAt }).onConflictDoUpdate({
        target: [userStickers.userId, userStickers.stickerId],
        set: { favoriteAt },
      })
      break
    }
    case "removeFavorite":
      await db.update(userStickers).set({ favoriteAt: null }).where(ofSticker(change.removeFavorite))
      await dropUnused()
      break
    case "removeRecent":
      await db.update(userStickers).set({ usedAt: null }).where(ofSticker(change.removeRecent))
      await dropUnused()
      break
    case "clearRecents":
      await db.update(userStickers).set({ usedAt: null }).where(eq(userStickers.userId, userId))
      await dropUnused()
      break
    default:
      throw RealtimeRpcError.BadRequest()
  }
  notifyLibraryChanged(userId, sessionId)
  return loadLibrary(userId)
}
