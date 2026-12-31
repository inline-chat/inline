import * as stylex from "@stylexjs/stylex"

/** For a finger, held closer to the eye than a desk and typed in: near the iPhone's own sizes. Safari zooms into a field under 16. */
const TOUCH = "@media (pointer: coarse)"

/**
 * Type: the macOS text styles at their AppKit point sizes (body is 13).
 * Families fall back to each platform's UI font.
 */
export const font = stylex.defineVars({
  familySystem: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif',
  familyMono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',

  sizeTitle1: { default: "22px", [TOUCH]: "26px" },
  sizeTitle2: { default: "17px", [TOUCH]: "20px" },
  sizeTitle3: { default: "15px", [TOUCH]: "17px" },
  sizeHeadline: { default: "13px", [TOUCH]: "16px" },
  sizeBody: { default: "13px", [TOUCH]: "16px" },
  sizeCallout: { default: "12px", [TOUCH]: "14px" },
  sizeSubheadline: { default: "11px", [TOUCH]: "13px" },
  sizeFootnote: { default: "10px", [TOUCH]: "12px" },
  sizeCaption: { default: "10px", [TOUCH]: "12px" },

  lineHeightTight: "1.2",
  lineHeightBody: "1.38",

  weightRegular: "400",
  weightMedium: "500",
  weightSemibold: "600",
  weightBold: "700",
})
