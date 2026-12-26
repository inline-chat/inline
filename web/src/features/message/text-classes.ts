/**
 * How text in a message looks: the class names `MessageText` gets, one set per
 * bubble, for the message's own text and for every text an agent's blocks have.
 * After the Mac's `MessageTextTypography` and `RichContent/`.
 *
 * Gaps, insets and code are shares of the text size, so a message keeps its
 * proportions at every size from Settings › Message Text.
 */

import type { MessageTextClassNames } from "@inline/chat-ui/solid"
import * as stylex from "@stylexjs/stylex"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { themeColor } from "@inline/ui/tokens/theme-color.stylex"
import { codeBlockTextClass } from "./code-font"
import { findMarkClass } from "./find-mark"

// What a size is at 13px text, the default (`ChatTypography+Spacing`).
const PARAGRAPH_GAP = `calc(${chatText.messageFontSize} * 11 / 13)`
const BLOCK_GAP = `calc(${chatText.messageFontSize} * 7 / 13)`
const EDGE_GAP = `calc(${chatText.messageFontSize} * 5 / 13)`
const CARD_INSET = `calc(${chatText.messageFontSize} * 10 / 13)`
const QUOTE_INSET_BLOCK = `calc(${chatText.messageFontSize} * 7 / 13)`
const QUOTE_INSET_END = `calc(${chatText.messageFontSize} * 16 / 13)`
const CODE_SIZE = `calc(${chatText.messageFontSize} * 11.5 / 13)`
const CODE_LINE = `calc(${chatText.messageLineHeight} * 15 / 17)`

const LINK = themeColor.secondaryBubbleLink
/** The Mac's `quote.closing`. */
const QUOTE_MARK = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 8'%3E%3Cpath d='M2.4 .3a2.1 2.1 0 1 0 .1 4.2c-.1 1-.8 1.9-1.8 2.4-.5 .2-.3 .9 .2 .8C3 7.2 4.5 5.1 4.5 2.5A2.2 2.2 0 0 0 2.4 .3ZM7.6 .3a2.1 2.1 0 1 0 .1 4.2c-.1 1-.8 1.9-1.8 2.4-.5 .2-.3 .9 .2 .8 2.1-.5 3.6-2.6 3.6-5.2A2.2 2.2 0 0 0 7.6 .3Z'/%3E%3C/svg%3E")`

/** The cards a quote and a code block are drawn in, in a message's own text and as an agent's blocks. */
export const textCards = stylex.create({
  quote: {
    position: "relative",
    overflow: "hidden",
    boxSizing: "border-box",
    minInlineSize: 0,
    marginInline: 0,
    marginBlockEnd: 0,
    paddingBlock: QUOTE_INSET_BLOCK,
    paddingInlineStart: CARD_INSET,
    paddingInlineEnd: QUOTE_INSET_END,
    borderRadius: "8px",
    backgroundColor: `color-mix(in srgb, ${LINK} 8%, transparent)`,
    "::before": {
      content: '""',
      position: "absolute",
      insetBlock: 0,
      insetInlineStart: 0,
      inlineSize: "2.5px",
      backgroundColor: LINK,
    },
    "::after": {
      content: '""',
      position: "absolute",
      insetBlockStart: "4px",
      insetInlineEnd: "4px",
      inlineSize: "10px",
      blockSize: "8px",
      backgroundColor: LINK,
      maskImage: QUOTE_MARK,
      maskRepeat: "no-repeat",
    },
  },
  // On the accent color a fill has to be stronger to be seen.
  quoteOutgoing: {
    backgroundColor: "color-mix(in srgb, currentColor 12%, transparent)",
    "::before": { backgroundColor: "currentColor" },
    "::after": { backgroundColor: "currentColor" },
  },
  code: { borderRadius: "8px", backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)" },
  codeOutgoing: { backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)" },
  codeText: {
    fontFamily: font.familyMono,
    fontSize: CODE_SIZE,
    lineHeight: CODE_LINE,
    whiteSpace: "pre",
    overflowWrap: "normal",
    scrollbarWidth: "thin",
  },
})

const text = stylex.create({
  root: { minInlineSize: 0 },
  paragraph: {
    marginInline: 0,
    marginBlockEnd: 0,
    marginBlockStart: { default: PARAGRAPH_GAP, ":first-child": 0 },
    whiteSpace: "pre-wrap",
  },
  // A card needs a little more room at the bubble's edge than letters do.
  card: { marginBlockStart: { default: BLOCK_GAP, ":first-child": EDGE_GAP } },
  codeBlock: {
    marginInline: 0,
    marginBlockEnd: 0,
    maxInlineSize: "100%",
    overflowX: "auto",
    padding: CARD_INSET,
    boxSizing: "border-box",
  },
  mathBlock: {
    display: "block",
    marginBlockStart: { default: BLOCK_GAP, ":first-child": 0 },
    fontFamily: font.familyMono,
    fontSize: CODE_SIZE,
    whiteSpace: "pre-wrap",
  },
  link: {
    color: { default: LINK, "@media (prefers-contrast: more)": color.link },
    textDecoration: { default: "none", ":hover": "underline" },
    borderRadius: "2px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  mention: {
    color: { default: LINK, "@media (prefers-contrast: more)": color.link },
    fontWeight: font.weightMedium,
    cursor: "pointer",
    borderRadius: "2px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  threadRef: {
    color: { default: LINK, "@media (prefers-contrast: more)": color.link },
    cursor: "pointer",
    borderRadius: "2px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  botCommand: {
    color: { default: LINK, "@media (prefers-contrast: more)": color.link },
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  math: { fontFamily: font.familyMono, fontSize: "calc(12.5em / 13)" },
  code: {
    paddingInline: "3px",
    borderRadius: radius.small,
    backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)",
    fontFamily: font.familyMono,
    fontSize: "calc(12.5em / 13)",
  },
  bold: { fontWeight: font.weightSemibold },
  highlight: {
    color: "inherit",
    borderRadius: "2px",
    backgroundColor: `color-mix(in srgb, ${color.yellow} 45%, transparent)`,
  },
})

const outgoing = stylex.create({
  link: { color: "inherit", textDecoration: "underline" },
  mention: { color: "inherit", fontWeight: font.weightSemibold },
  threadRef: { color: "inherit", textDecoration: "underline" },
  botCommand: { color: "inherit", textDecoration: "underline" },
  code: { backgroundColor: "color-mix(in srgb, currentColor 18%, transparent)" },
  highlight: { backgroundColor: "color-mix(in srgb, currentColor 30%, transparent)" },
})

const className = (...parts: stylex.StyleXStyles[]): string | undefined => stylex.attrs(...parts).class

/** For text on the page and in other people's bubbles. */
export const textClasses: MessageTextClassNames = {
  root: className(text.root),
  paragraph: className(text.paragraph),
  codeBlock: className(text.codeBlock, text.card, textCards.code, textCards.codeText),
  codeBlockText: codeBlockTextClass,
  quote: className(textCards.quote, text.card),
  mathBlock: className(text.mathBlock),
  link: className(text.link),
  mention: className(text.mention),
  threadRef: className(text.threadRef),
  botCommand: className(text.botCommand),
  math: className(text.math),
  code: className(text.code),
  bold: className(text.bold),
  highlight: className(text.highlight),
  find: findMarkClass,
}

/** For text in the viewer's own, accent colored bubbles. */
export const outgoingTextClasses: MessageTextClassNames = {
  ...textClasses,
  codeBlock: className(text.codeBlock, text.card, textCards.code, textCards.codeText, textCards.codeOutgoing),
  quote: className(textCards.quote, textCards.quoteOutgoing, text.card),
  link: className(text.link, outgoing.link),
  mention: className(text.mention, outgoing.mention),
  threadRef: className(text.threadRef, outgoing.threadRef),
  botCommand: className(text.botCommand, outgoing.botCommand),
  code: className(text.code, outgoing.code),
  highlight: className(text.highlight, outgoing.highlight),
}
