import * as stylex from "@stylexjs/stylex"
import { font } from "./font.stylex"

const TOUCH = "@media (pointer: coarse)"

/**
 * Message text, which the appearance settings change (apple/InlineMacUI
 * MacTheme/ChatTypography.swift): family, size and line height, and the
 * emoji-only sizes that scale with the text size. The defaults are the system
 * font at the body size with 17px lines; the appearance controller overrides
 * them on the root element (sizes as CSS variables, the monospace family as a
 * theme class). Views that render message text read these, never `font`
 * directly, and write everything that grows with it as its size at 13px text:
 * `calc(${chatText.messageFontSize} * 11 / 13)`. For a finger they are the
 * iPhone app's: 17px (`TOUCH_TEXT_SIZE`), and everything else in proportion.
 */
export const chatText = stylex.defineVars({
  messageFontFamily: font.familySystem,
  messageFontSize: { default: font.sizeBody, [TOUCH]: "17px" },
  /** From one line to the next, in whole pixels: 1.28 times the size unless the person picked another. */
  messageLineHeight: { default: "17px", [TOUCH]: "22px" },
  /** One emoji alone (64pt at 13pt text). */
  emojiLarge: { default: "64px", [TOUCH]: "83.692px" },
  /** Two or three emoji alone (42pt at 13pt text). */
  emojiMedium: { default: "42px", [TOUCH]: "54.923px" },
  /** More emoji alone (18pt at 13pt text). */
  emojiSmall: { default: "18px", [TOUCH]: "23.538px" },
})
