/**
 * Text inside content (block paragraphs, headings, card titles, form labels):
 * the existing `MessageText` view over a `RichText` range, drawn as the
 * message's own text is. Links, mentions and styles work as there.
 */

import * as stylex from "@stylexjs/stylex"
import type { RichText } from "@inline/chat-ui"
import { MessageText } from "@inline/chat-ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { outgoingTextClasses, textClasses } from "../message/text-classes"
import type { RowContent } from "./row-content"

export function RichTextView(props: { text: RichText; ctx: RowContent }) {
  return (
    <MessageText
      document={props.text.document}
      classNames={props.ctx.tone === "outgoing" ? outgoingTextClasses : textClasses}
      onMention={props.ctx.env.handlers.onMention}
      onThreadRef={props.ctx.env.handlers.onThreadRef}
      canActivate={props.ctx.env.handlers.canActivate}
      onBotCommand={props.ctx.env.handlers.onBotCommand}
      onAppLink={props.ctx.env.handlers.onAppLink}
      onExternalLink={props.ctx.env.handlers.onExternalLink}
    />
  )
}

/** Less than the text: labels, details. */
export const quietTone = (ctx: RowContent) => (ctx.tone === "outgoing" ? contentText.secondaryOutgoing : contentText.secondary)
/** Less still: a time, a count. */
export const faintTone = (ctx: RowContent) => (ctx.tone === "outgoing" ? contentText.faintOutgoing : contentText.faint)

/** Text styles shared by content views. Sizes are what 12 and 10.66px are at 13px text, wherever they are nested. */
export const contentText = stylex.create({
  body: {
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
    overflowWrap: "anywhere",
  },
  secondary: { color: color.secondaryLabel },
  faint: { color: color.tertiaryLabel },
  // Of the color around them: white in the bubble, the label's in a card on it.
  secondaryOutgoing: { color: "color-mix(in srgb, currentColor 70%, transparent)" },
  faintOutgoing: { color: "color-mix(in srgb, currentColor 55%, transparent)" },
  caption: { fontSize: `calc(${chatText.messageFontSize} * 12 / 13)`, lineHeight: `calc(${chatText.messageLineHeight} * 15 / 17)` },
  footer: { fontSize: `calc(${chatText.messageFontSize} * 10.66 / 13)`, lineHeight: `calc(${chatText.messageLineHeight} * 14 / 17)` },
  mono: { fontFamily: font.familyMono, fontSize: `calc(${chatText.messageFontSize} * 11.5 / 13)` },
  // A card on the accent color of an own bubble: the gray of others' (`RowContent.onCard`).
  cardOnAccent: { "--card-fill": "transparent", backgroundColor: color.secondaryBubble, color: color.secondaryBubbleText },
  ellipsis: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
})
