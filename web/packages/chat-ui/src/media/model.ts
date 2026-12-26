/**
 * The render model for a message's media: its first frame (`mediaFrame`) and
 * what the finished rows draw besides, a file's icon and a voice message's bars.
 */

import type { MessageRow } from "@inline/core-protocol"
import { fileIcon, voiceBarCount, waveformBars, type FileIcon } from "./file-details"
import { mediaFrame, type DocumentFrame, type MediaModelOptions, type NudgeModel, type VisualMediaModel, type VoiceFrame } from "./frame"

export type DocumentRowModel = DocumentFrame & { readonly icon: FileIcon }
export type VoiceRowModel = VoiceFrame & { readonly bars: readonly number[] }
export type MediaModel = VisualMediaModel | DocumentRowModel | VoiceRowModel | NudgeModel

/** The media model for a row; undefined when it has no media. */
export const mediaModel = (row: Pick<MessageRow, "media" | "text">, options?: MediaModelOptions): MediaModel | undefined => {
  const frame = mediaFrame(row, options)
  if (frame?.kind === "document") return { ...frame, icon: fileIcon(frame.mimeType, frame.name) }
  if (frame?.kind === "voice") return { ...frame, bars: waveformBars(frame.waveform, voiceBarCount(frame)) }
  return frame
}
