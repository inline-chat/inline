import * as stylex from "@stylexjs/stylex"
import { font } from "./font.stylex"

/**
 * Message text, which the appearance settings change (apple/InlineMacUI
 * MacTheme/ChatTypography.swift): family, size and line height, and the
 * emoji-only sizes that scale with the text size. The defaults are the system
 * font at the body size with 17px lines; the appearance controller overrides
 * them on the root element (sizes as CSS variables, the monospace family as a
 * theme class). Views that render message text read these, never `font`
 * directly, and write everything that grows with it as its size at 13px text:
 * `calc(${chatText.messageFontSize} * 11 / 13)`.
 */
export const chatText = stylex.defineVars({
  messageFontFamily: font.familySystem,
  messageFontSize: font.sizeBody,
  /** From one line to the next, in whole pixels: 1.28 times the size unless the person picked another. */
  messageLineHeight: "17px",
  /** One emoji alone (64pt at 13pt text). */
  emojiLarge: "64px",
  /** Two or three emoji alone (42pt at 13pt text). */
  emojiMedium: "42px",
  /** More emoji alone (18pt at 13pt text). */
  emojiSmall: "18px",
})
