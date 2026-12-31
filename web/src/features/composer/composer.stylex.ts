import * as stylex from "@stylexjs/stylex"

const TOUCH = "@media (pointer: coarse)"

/**
 * Composer metrics from the Mac app's glass composer
 * (`apple/InlineMac/Views/Compose/ComposeControlMode.swift`, `GlassComposeAppKit.swift`):
 * a 34 pt field with a radius of half that between two round buttons as
 * tall, a 28 pt send button inside it, and a text area that grows to 300 pt
 * and then scrolls.
 */
export const composerSize = stylex.defineVars({
  /** The round buttons beside the field, as tall as the field at rest. */
  sideButton: "34px",
  /** Between them and the field; less in a narrow pane. */
  sideGap: "min(14px, 3%)",
  /** The text at rest: the field without its 1 px border. */
  minHeight: "32px",
  maxHeight: "300px",
  /** Center one line of small text; bigger text makes the field grow. A line's odd pixel is under its letters. */
  textPaddingAbove: "max(6px, (33px - 1lh) / 2)",
  textPaddingBelow: "max(5px, (31px - 1lh) / 2)",
  textPaddingInline: "12px",
  pillRadius: "17px",
  sendButton: "28px",
  /** (minHeight - sendButton) / 2 */
  sendInset: "2px",
  /** Room for a finger around the round buttons (half the gap beside them), and around those in the field (up to it). */
  sideReach: { default: "0px", [TOUCH]: "-6px" },
  sendReach: { default: "0px", [TOUCH]: "-8px" },
  suggestionRow: "32px",
  suggestionsWidth: "320px",
})
