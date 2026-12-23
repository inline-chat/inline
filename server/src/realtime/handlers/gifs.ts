import type {
  GetGifSearchConfigInput,
  GetGifSearchConfigResult,
  GetSavedGifsInput,
  GetSavedGifsResult,
  SearchGifsInput,
  SearchGifsResult,
  UpdateGifLibraryInput,
  UpdateGifLibraryResult,
  UpdateSavedGifsInput,
  UpdateSavedGifsResult,
} from "@inline-chat/protocol/core"
import { loadSavedGifs } from "@in/server/modules/gifs/gifsModel"
import { canEditLibrary, searchLibrary, updateLibrary } from "@in/server/modules/gifs/library"
import { updateSavedGifs } from "@in/server/modules/gifs/saved"
import { isKlipyOn } from "@in/server/modules/remoteVideo"
import type { HandlerContext } from "@in/server/realtime/types"

export async function getSavedGifsHandler(input: GetSavedGifsInput, context: HandlerContext): Promise<GetSavedGifsResult> {
  return { saved: await loadSavedGifs(context.userId, input.hash) }
}

export async function updateSavedGifsHandler(input: UpdateSavedGifsInput, context: HandlerContext): Promise<UpdateSavedGifsResult> {
  return { saved: await updateSavedGifs(input, context) }
}

export function searchGifsHandler(input: SearchGifsInput): Promise<SearchGifsResult> {
  return searchLibrary(input)
}

export async function getGifSearchConfigHandler(_: GetGifSearchConfigInput, context: HandlerContext): Promise<GetGifSearchConfigResult> {
  const key = process.env["KLIPY_APP_KEY"]?.trim()
  const [isOn, canEdit] = await Promise.all([isKlipyOn(), canEditLibrary(context.userId)])
  return { klipyAppKey: key && isOn ? key : undefined, canEditLibrary: canEdit }
}

export async function updateGifLibraryHandler(input: UpdateGifLibraryInput, context: HandlerContext): Promise<UpdateGifLibraryResult> {
  await updateLibrary(input, context.userId)
  return {}
}
