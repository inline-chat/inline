/**
 * A message in words, for a screen reader: when it takes focus
 * (`message-keys.ts`) and when it arrives (`message-announcer.ts`). What the
 * row draws beyond text (a photo, a file, the state, reactions) is said.
 * Framework-free.
 */

import { previewText, serviceFallbackText, type TimeFormatter } from "@inline/chat-ui"
import type { MediaContent, MessageRow, ReactionSummary } from "@inline/core-protocol"
import { shownState, statePresentation } from "../message/state"

/** A long answer is cut here; the message itself has the rest. */
const SPOKEN_GRAPHEMES = 2000
const FILE_NAME_GRAPHEMES = 80

const duration = (seconds: number): string => {
  const whole = Math.max(0, Math.round(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`
}

const mediaWords = (media: MediaContent | undefined): string | undefined => {
  switch (media?.kind) {
    case "photo":
      return media.sticker ? "Sticker" : "Photo"
    case "video":
      return media.sticker ? "Sticker" : media.video.animated ? "GIF" : "Video"
    case "document":
      return `File ${previewText(media.document.fileName, { maxGraphemes: FILE_NAME_GRAPHEMES })}`.trim()
    case "voice":
      return media.voice.duration > 0 ? `Voice message, ${duration(media.voice.duration)}` : "Voice message"
    case "nudge":
      return "Nudge"
    case undefined:
      return undefined
  }
}

/** What a message holds: its media, then its text (`text`: the translation shown for it). */
export const spokenBody = (message: MessageRow, options: { readonly text?: string; readonly album?: number } = {}): string => {
  if (message.service) return previewText(serviceFallbackText(message) ?? message.text, { maxGraphemes: SPOKEN_GRAPHEMES, fallback: "Message" })
  const media = options.album !== undefined && options.album > 1 ? `Album, ${options.album} items` : mediaWords(message.media)
  const text = previewText(options.text ?? message.text, { maxGraphemes: SPOKEN_GRAPHEMES })
  return [media, text].filter(Boolean).join(", ") || "Message"
}

export type SpokenMessageInput = {
  readonly message: MessageRow
  /** The sender's name; own messages say "You". Left out of service messages, whose text names people. */
  readonly sender: string | undefined
  readonly formatter: Pick<TimeFormatter, "time" | "dayLabel">
  readonly text?: string
  /** How many photos and videos the message's album holds. */
  readonly album?: number
  /** Who the message replies to, when that message is at hand. */
  readonly replyTo?: string
  /** An emoji's spoken name, once the emoji table is loaded. */
  readonly emojiName?: (emoji: string) => string
  readonly selected?: boolean
  /** "Ack by Ava and you". */
  readonly acks?: string
}

const spokenReactions = (reactions: readonly ReactionSummary[] | undefined, nameOf: (emoji: string) => string): string | undefined => {
  const shown = (reactions ?? []).filter((reaction) => reaction.count > 0)
  if (shown.length === 0) return undefined
  return `Reactions: ${shown.map((reaction) => `${nameOf(reaction.emoji)} ${reaction.count}${reaction.mine ? " with yours" : ""}`).join(", ")}`
}

/** "Ada, replying to Mo, Sounds good, Yesterday 3:07 PM, edited, Reactions: thumbs up 2". */
export const spokenMessage = (input: SpokenMessageInput): string => {
  const { message, formatter } = input
  const day = formatter.dayLabel(message.date)
  const time = formatter.time(message.date)
  const parts = [
    input.selected ? "Selected" : undefined,
    message.service ? undefined : message.out ? "You" : input.sender,
    message.replyToMessageId === undefined ? undefined : input.replyTo ? `replying to ${input.replyTo}` : "reply",
    spokenBody(message, input),
    day.kind === "today" ? time : `${day.text} ${time}`,
    message.editDate === undefined ? undefined : "edited",
    // "Sent" goes without saying; what is still on its way or failed does not.
    shownState(message) === "sent" ? undefined : statePresentation(shownState(message), message.out)?.label,
    spokenReactions(message.reactions, input.emojiName ?? ((emoji) => emoji)),
    input.acks,
  ]
  return parts.filter(Boolean).join(", ")
}
