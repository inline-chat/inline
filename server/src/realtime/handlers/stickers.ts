import type {
  DeleteStickerPackInput,
  DeleteStickerPackResult,
  GetStickerLibraryInput,
  GetStickerLibraryResult,
  GetStickerPackInput,
  GetStickerPackResult,
  ImportStickerPackInput,
  ImportStickerPackResult,
  ReportStickerPackInput,
  ReportStickerPackResult,
  SaveStickerPackInput,
  SaveStickerPackResult,
  UpdateStickerLibraryInput,
  UpdateStickerLibraryResult,
} from "@inline-chat/protocol/core"
import { getStickerPack, updateLibrary } from "@in/server/modules/stickers/library"
import { deletePack, importTelegramPack, reportPack, savePack } from "@in/server/modules/stickers/packs"
import { loadLibraryUnless } from "@in/server/modules/stickers/stickersModel"
import type { HandlerContext } from "@in/server/realtime/types"

export async function getStickerLibraryHandler(input: GetStickerLibraryInput, context: HandlerContext): Promise<GetStickerLibraryResult> {
  // Nothing back means nothing changed.
  return { library: await loadLibraryUnless(context.userId, input.hash) }
}

export async function updateStickerLibraryHandler(input: UpdateStickerLibraryInput, context: HandlerContext): Promise<UpdateStickerLibraryResult> {
  return { library: await updateLibrary(input, context) }
}

export function getStickerPackHandler(input: GetStickerPackInput, context: HandlerContext): Promise<GetStickerPackResult> {
  return getStickerPack(input, context)
}

export async function importStickerPackHandler(input: ImportStickerPackInput, context: HandlerContext): Promise<ImportStickerPackResult> {
  return { pack: await importTelegramPack(input, context) }
}

export async function saveStickerPackHandler(input: SaveStickerPackInput, context: HandlerContext): Promise<SaveStickerPackResult> {
  return { pack: await savePack(input, context) }
}

export async function deleteStickerPackHandler(input: DeleteStickerPackInput, context: HandlerContext): Promise<DeleteStickerPackResult> {
  await deletePack(input.packId, context)
  return {}
}

export async function reportStickerPackHandler(input: ReportStickerPackInput, context: HandlerContext): Promise<ReportStickerPackResult> {
  await reportPack(input, context)
  return {}
}
