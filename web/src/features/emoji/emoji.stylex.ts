import * as stylex from "@stylexjs/stylex"

const TOUCH = "@media (pointer: coarse)"

/**
 * Emoji metrics, from the Mac picker (`EmojiPickerPopover2.swift`
 * `EmojiPicker2Layout`) and reaction overlay (`ReactionOverlayView.swift`).
 * The font stack is documented in `font.ts` (kept as one literal here
 * because StyleX token values must be static).
 */
export const emojiTokens = stylex.defineVars({
  fontFamily: '"Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", "Twemoji Mozilla", "Android Emoji", "EmojiSymbols", emoji, sans-serif',
  // As wide as a phone.
  pickerWidth: { default: "320px", [TOUCH]: "480px" },
  gridHeight: "292px",
  searchBar: { default: "44px", [TOUCH]: "56px" },
  categoryBar: { default: "36px", [TOUCH]: "44px" },
  categoryButton: { default: "26px", [TOUCH]: "36px" },
  previewBar: "30px",
  cell: { default: "34px", [TOUCH]: "42px" },
  cellRadius: "8px",
  cellFont: { default: "25px", [TOUCH]: "32px" },
  headerHeight: "28px",
  quickButton: "32px",
  quickFont: "22px",
  quickRowWidth: "280px",
  previewFont: "22px",
  toneSwatch: { default: "24px", [TOUCH]: "32px" },
})
