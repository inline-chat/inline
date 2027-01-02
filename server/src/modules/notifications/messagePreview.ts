import type { Block, BlockContent } from "@inline-chat/protocol/core"
import { blockChildren, blockTextSpan, type BlockTextSpan } from "@in/server/modules/message/blockContent"
import { PUSH_TEXT, pushString, type PushLoc, type PushTextKey } from "./pushText"

export type MessageNotificationMediaType = "photo" | "video" | "document" | "voice" | "nudge" | null | undefined

type MessageNotificationBodyInput = {
  messageText?: string
  /** Where the quotes in `messageText` are. */
  blockContent?: BlockContent | null
  mediaType: MessageNotificationMediaType
  isSticker?: boolean | null
  documentFileName?: string | null
  isAnimated?: boolean | null
  voiceDuration?: number | null
  /** The first message of an album: one notification stands for all of it. */
  isAlbum?: boolean
}

const mediaPrefix = (mediaType: MessageNotificationMediaType): string => {
  switch (mediaType) {
    case "photo":
      return "🖼️ "
    case "video":
      return "🎥 "
    case "document":
      return "📄 "
    case "voice":
      return "🎤 "
    default:
      return ""
  }
}

export const maxDocumentFileNamePreviewBytes = 240
export const maxMessagePreviewBytes = 960
export const maxNotificationNameBytes = 256
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

// Keep this explicit and aligned with MessageNotificationPreview.swift. JavaScript's
// `\s` and Foundation's whitespace sets do not agree on every Unicode scalar.
// oxlint-disable-next-line no-control-regex -- contract includes tab, vertical tab, and form feed
const inlineWhitespace = /[\u0009\u000B\u000C\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+/gu
const trailingPreviewWhitespace =
  // oxlint-disable-next-line no-control-regex -- truncate with the same explicit whitespace contract
  /[\u0009\u000A\u000B\u000C\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$/gu

const truncatePreview = (value: string, maxBytes: number, maxCharacters = 240): string => {
  const ellipsis = "…"
  if (maxBytes < Buffer.byteLength(ellipsis, "utf8")) return ""
  const contentBudget = maxBytes - Buffer.byteLength(ellipsis, "utf8")
  let result = ""
  let byteLength = 0
  let count = 0

  for (const { segment: character } of graphemes.segment(value)) {
    const characterByteLength = Buffer.byteLength(character, "utf8")
    if (count == maxCharacters || byteLength + characterByteLength > maxBytes) {
      while (Buffer.byteLength(result, "utf8") > contentBudget) {
        const segments = Array.from(graphemes.segment(result))
        result = result.slice(0, segments.at(-1)!.index)
      }
      return result.replace(trailingPreviewWhitespace, "") + ellipsis
    }
    result += character
    byteLength += characterByteLength
    count += 1
  }

  return result
}

const normalizedText = (text: string | null | undefined): string => {
  return normalizedBodyText(text)
    .split("\n")
    .filter((line) => line !== "")
    .join(" ")
}

const normalizedBodyText = (text: string | null | undefined): string => {
  const lines = (text ?? "")
    .replace(/\r\n|\r|\u0085|\u2028|\u2029/gu, "\n")
    .split("\n")
    .map((line) => line.replace(inlineWhitespace, " ").replace(/^ | $/gu, ""))

  const firstContent = lines.findIndex((line) => line !== "")
  if (firstContent === -1) return ""
  let lastContent = lines.length - 1
  while (lines[lastContent] === "") lastContent -= 1

  const normalizedLines: string[] = []
  for (const line of lines.slice(firstContent, lastContent + 1)) {
    if (line === "" && normalizedLines.at(-1) === "") continue
    normalizedLines.push(line)
  }
  return normalizedLines.join("\n")
}

/** About one line of a phone's notification. */
const maxQuoteCharacters = 40

const quoteSpans = (blocks: readonly Block[]): BlockTextSpan[] =>
  blocks.flatMap((block) =>
    block.kind.oneofKind === "quote" ? (blockTextSpan(block) ?? []) : quoteSpans(blockChildren(block)),
  )

/**
 * Every quote becomes one short line that starts with "> ", so it is not taken for the
 * sender's words and leaves room for the answer. Text sent as Markdown has its "> " already.
 */
const shortenQuotes = (text: string, blockContent: BlockContent | null | undefined): string => {
  const parts: string[] = []
  let cursor = 0
  for (const { start, end } of quoteSpans(blockContent?.blocks ?? [])) {
    // In Markdown the quote's own marker, and that of a list in it, stand before its first word.
    const line = text.slice(cursor, start).lastIndexOf("\n") + 1 + cursor
    const markers = /^[\s\d.)*+-]*(?=>)/u.exec(text.slice(line, start))
    const from = markers ? line + markers[0].length : start
    const quote = normalizedText(text.slice(from, end).replace(/^[ \t]*(?:>[ \t]?)+/gmu, ""))
    parts.push(text.slice(cursor, from).trim())
    if (quote) parts.push(`> ${truncatePreview(quote, maxMessagePreviewBytes, maxQuoteCharacters)}`)
    cursor = end
  }
  if (cursor === 0) return text
  return [...parts, text.slice(cursor).trim()].filter(Boolean).join("\n")
}

export const notificationText = (text: string | null | undefined, maxBytes = maxMessagePreviewBytes): string =>
  truncatePreview(normalizedText(text), maxBytes)

export const notificationBodyText = (
  text: string | null | undefined,
  maxBytes = maxMessagePreviewBytes,
): string => truncatePreview(normalizedBodyText(text), maxBytes)

/** The English preview text, plus its localization when the preview is one of the fixed push strings. */
export type MessageNotificationPreview = { text: string; loc?: PushLoc }

export const messageNotificationBody = (input: MessageNotificationBodyInput): string =>
  messageNotificationPreview(input).text

export const messageNotificationPreview = ({
  messageText,
  blockContent,
  mediaType,
  isSticker,
  documentFileName,
  isAnimated,
  voiceDuration,
  isAlbum,
}: MessageNotificationBodyInput): MessageNotificationPreview => {
  const fixed = (key: PushTextKey, ...args: string[]): MessageNotificationPreview => {
    const string = pushString(key, ...args)
    return { text: notificationBodyText(string.text), loc: string.loc }
  }
  const text = normalizedBodyText(messageText && shortenQuotes(messageText, blockContent))
  if (mediaType === "nudge") {
    return text === "🚨" ? fixed(PUSH_TEXT.urgentNudge) : fixed(PUSH_TEXT.nudge)
  }
  if (text) {
    const prefix = isSticker ? "🖼️ " : mediaType === "video" && isAnimated ? "🎞️ " : mediaPrefix(mediaType)
    return { text: notificationBodyText(prefix + text) }
  }
  if (isSticker) {
    return fixed(PUSH_TEXT.sticker)
  }
  if (isAlbum && (mediaType === "photo" || mediaType === "video")) {
    return fixed(PUSH_TEXT.album)
  }
  if (isAlbum && mediaType === "document") {
    return fixed(PUSH_TEXT.files)
  }

  switch (mediaType) {
    case "photo":
      return fixed(PUSH_TEXT.photo)
    case "video":
      return fixed(isAnimated ? PUSH_TEXT.gif : PUSH_TEXT.video)
    case "document": {
      const fileName = truncatePreview(normalizedText(documentFileName), maxDocumentFileNamePreviewBytes)
      return fileName ? { text: notificationBodyText(`📄 ${fileName}`) } : fixed(PUSH_TEXT.document)
    }
    case "voice":
      if (voiceDuration != null && Number.isFinite(voiceDuration) && voiceDuration > 0) {
        const seconds = Math.floor(voiceDuration)
        return fixed(
          PUSH_TEXT.voiceMessageWithDuration,
          `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
        )
      }
      return fixed(PUSH_TEXT.voiceMessage)
    default:
      return fixed(PUSH_TEXT.newMessage)
  }
}
