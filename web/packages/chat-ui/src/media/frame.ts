/**
 * A message's media as the first frame draws it: the box with its blurred
 * preview, a file's name and size, a voice message's length; and what the
 * media layer should fetch. Pure: the view and the media scheduler do the
 * loading. `mediaModel` (`model.ts`) adds what the finished rows draw.
 */

import type { DocumentInfo, MediaContent, MessageRow, PhotoInfo, VideoInfo, VoiceInfo } from "@inline/core-protocol"
import { formatDuration, formatFileSize, type FormatLocale } from "./files"
import { singleMediaBox, type Box } from "./layout"
import { strippedJpeg } from "./stripped"

export type VisualMediaModel = {
  readonly key: string
  /** `gif` is an animated video: muted, looping, no duration badge. */
  readonly kind: "photo" | "video" | "gif"
  readonly box: Box
  readonly sticker: boolean
  /** Draw without a bubble background: stickers, and see-through photos without a caption. */
  readonly noBubble: boolean
  /** A JPEG to show blurred until the real bytes arrive. Never for stickers. */
  readonly preview: Uint8Array | undefined
  /** The photo to load: the photo itself, or the video's thumbnail. */
  readonly photo: PhotoInfo | undefined
  readonly video: VideoInfo | undefined
  /** "1:15" for a video; undefined for GIFs or an unknown duration. */
  readonly durationText: string | undefined
}

export type DocumentFrame = {
  readonly kind: "document"
  readonly key: string
  /** The file name as text; "File" when empty. Render as a text node, middle-truncated. */
  readonly name: string
  readonly mimeType: string
  /** "52 KB". */
  readonly sizeText: string
  /** Show the thumbnail (70 px, radius 8) instead of the icon (36 px circle). */
  readonly hasThumbnail: boolean
  /** Row height: 36, or 70 with a thumbnail. */
  readonly height: number
  /** The row is at least this wide (Mac `DocumentFileLayout`). */
  readonly minWidth: number
}

export type VoiceFrame = {
  readonly kind: "voice"
  readonly key: string
  /** "0:12": the total; the view shows the playhead's time while playing. */
  readonly durationText: string
  readonly duration: number
  /** Samples of 0 to 255; `waveformBars` makes the bars. */
  readonly waveform: Uint8Array | undefined
  readonly sizeText: string
  /** Row size (Mac `VoiceMessageView`): wider the longer the note. */
  readonly width: number
  readonly height: number
}

/** A nudge renders as its text (an emoji) without a bubble. */
export type NudgeModel = { readonly kind: "nudge"; readonly key: string }

export type MediaFrame = VisualMediaModel | DocumentFrame | VoiceFrame | NudgeModel

export type MediaModelOptions = {
  readonly availableWidth?: number
  readonly locale?: FormatLocale
  /** For the minimal message style (`singleMediaBox`). */
  readonly minimal?: boolean
}

const previewOf = (photo: PhotoInfo | undefined): Uint8Array | undefined => strippedJpeg(photo?.stripped)

const mediaKey = (media: MediaContent): string => {
  switch (media.kind) {
    case "photo":
      return `photo:${media.photo.id}`
    case "video":
      return `video:${media.video.id}`
    case "document":
      return `document:${media.document.id}`
    case "voice":
      return `voice:${media.voice.id}`
    case "nudge":
      return "nudge"
  }
}

const documentFrame = (document: DocumentInfo, key: string, locale: FormatLocale): DocumentFrame => {
  const hasThumbnail = document.thumbnail !== undefined && document.thumbnail.sizes.length > 0
  return {
    kind: "document",
    key,
    name: document.fileName.trim().length > 0 ? document.fileName : "File",
    mimeType: document.mimeType,
    sizeText: formatFileSize(document.size, locale),
    hasThumbnail,
    height: hasThumbnail ? 70 : 36,
    minWidth: 200,
  }
}

/** A voice note's one line: the play button, the waveform's bars and the time (Mac `VoiceMessageView.Look`). */
export const voiceMetrics = { height: 28, button: 20, gap: 10, waveformHeight: 20, bar: 2, barGap: 2 } as const

const voiceFrame = (voice: VoiceInfo, key: string, locale: FormatLocale): VoiceFrame => ({
  kind: "voice",
  key,
  durationText: formatDuration(voice.duration),
  duration: voice.duration,
  waveform: voice.waveform,
  sizeText: formatFileSize(voice.size, locale),
  width: Math.round(Math.min(132 + Math.max(voice.duration, 0) * 6, 240)),
  height: voiceMetrics.height,
})

/** The media of a row for its first frame; undefined when it has none. */
export const mediaFrame = (
  row: Pick<MessageRow, "media" | "text">,
  options: MediaModelOptions = {},
): MediaFrame | undefined => {
  const media = row.media
  if (!media) return undefined
  const key = mediaKey(media)
  const hasCaption = row.text.trim().length > 0
  switch (media.kind) {
    case "photo":
    case "video": {
      const sticker = media.sticker === true
      const box = singleMediaBox(media, {
        hasCaption,
        ...(options.minimal ? { minimal: true } : {}),
        ...(options.availableWidth !== undefined ? { availableWidth: options.availableWidth } : {}),
      }) ?? { width: 40, height: 40 }
      if (media.kind === "photo") {
        return {
          key,
          kind: "photo",
          box,
          sticker,
          // A PNG the server hasn't checked is taken to be see-through (Mac `isTransparentPhotoMessage`).
          noBubble: sticker || (!hasCaption && (media.photo.transparent ?? media.photo.format === "png")),
          preview: sticker ? undefined : previewOf(media.photo),
          photo: media.photo,
          video: undefined,
          durationText: undefined,
        }
      }
      const animated = media.video.animated === true
      return {
        key,
        kind: animated ? "gif" : "video",
        box,
        sticker,
        noBubble: sticker,
        preview: sticker ? undefined : previewOf(media.video.thumbnail),
        photo: media.video.thumbnail,
        video: media.video,
        durationText: !animated && media.video.duration > 0 ? formatDuration(media.video.duration) : undefined,
      }
    }
    case "document":
      return documentFrame(media.document, key, options.locale)
    case "voice":
      return voiceFrame(media.voice, key, options.locale)
    case "nudge":
      return { kind: "nudge", key }
  }
}
