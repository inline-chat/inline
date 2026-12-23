// Sticker packs for scenarios, through the same calls the apps make.
import { Method, type RpcCall, type Sticker, type StickerPack } from "../../../packages/protocol/src/core.ts"
import { waitFor, type Actor } from "./actors.ts"
import { sampleStickers } from "./sampleStickers.ts"

type Kind = Exclude<RpcCall["input"]["oneofKind"], undefined>
export type PackContents = { pack: StickerPack; stickers: Sticker[] }

export const call = async (actor: Actor, method: Method, kind: Kind, input: unknown): Promise<any> => {
  const result = await actor.client.invokeUncheckedRaw(method, { oneofKind: kind, [kind]: input } as never)
  return (result as unknown as Record<string, unknown>)[kind]
}

/** The pack once the server has prepared all of it. */
export const packReady = (actor: Actor, packId: bigint) =>
  waitFor("every sticker to be prepared", async () => {
    const result: PackContents = await call(actor, Method.GET_STICKER_PACK, "getStickerPack", { pack: { oneofKind: "packId", packId } })
    return result.pack.pending === 0 ? result : undefined
  }, 240_000)

/** Uploads the sample stickers and makes a pack of them. */
export const makeSamplePack = async (actor: Actor, title = "Inline Faces") => {
  const samples = sampleStickers()
  const files = await Promise.all(samples.map((s) => actor.client.uploadFile({
    type: "document", file: s.file, fileName: s.fileName, contentType: "application/x-tgsticker",
  })))
  const { pack } = await call(actor, Method.SAVE_STICKER_PACK, "saveStickerPack", {
    title, randomId: BigInt(Date.now()), rightsConfirmed: true,
    stickers: samples.map((s, i) => ({
      source: { oneofKind: "documentId", documentId: files[i]!.documentId! }, emojis: [s.emoji], keywords: s.keywords,
    })),
  })
  return packReady(actor, pack.id)
}

export const sendSticker = (actor: Actor, userId: number, stickerId: bigint) =>
  call(actor, Method.SEND_MESSAGE, "sendMessage", {
    peerId: { type: { oneofKind: "user", user: { userId: BigInt(userId) } } },
    randomId: BigInt(Date.now()), media: { media: { oneofKind: "sticker", sticker: { stickerId } } },
  })
