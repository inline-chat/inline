/** A message in one line, where it is named rather than shown: the sidebar, quotes, the reply and pinned bars. */

import type { MessageRow, PhotoInfo } from "@inline/core-protocol"
import { previewText } from "../text/plain"

const FILE_NAME_GRAPHEMES = 120

/**
 * What a message says by the Mac rules (`HomeChatListItemSnapshot.preview`,
 * `Message.stringRepresentationPlain`): a document by its name; else the text
 * (a service message's text is its fallback); else the media's name; else
 * "Message". Pass it through `previewText` for one line.
 */
export const messagePreviewSource = (message: Pick<MessageRow, "media" | "text">): string => {
  const media = message.media
  if (media?.kind === "document") {
    return `\u{1F4C4} ${previewText(media.document.fileName, { maxGraphemes: FILE_NAME_GRAPHEMES }) || "Document"}`
  }
  if (message.text.trim().length > 0) return message.text
  switch (media?.kind) {
    case "photo":
      return media.sticker ? "Sticker" : "Photo"
    case "video":
      return media.sticker ? "Sticker" : media.video.animated ? "GIF" : "Video"
    case "voice":
      return "Voice message"
    case "nudge":
      return "Nudge"
    case undefined:
      return "Message"
  }
}

/** One line of a message. */
export const messagePreview = (message: Pick<MessageRow, "media" | "text">, maxGraphemes?: number): string =>
  previewText(messagePreviewSource(message), { fallback: "Message", ...(maxGraphemes !== undefined ? { maxGraphemes } : {}) })

/** The picture that stands beside a message's preview: its photo, or its video's thumbnail (Mac `EmbeddedMessageView`). */
export const messagePreviewPhoto = (message: Pick<MessageRow, "media">): PhotoInfo | undefined => {
  const media = message.media
  if (media?.kind === "photo") return media.photo
  if (media?.kind === "video") return media.video.thumbnail
  return undefined
}
