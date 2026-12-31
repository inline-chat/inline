import * as stylex from "@stylexjs/stylex"

/**
 * What covers the edges of the window: a phone's notch and home bar, and the
 * on-screen keyboard where the browser lays it over the page (Safari). All 0
 * elsewhere. Backgrounds go to the edge and contents keep these off it. The
 * page names them (`global.css`); `watchKeyboard` sets the keyboard's, and no
 * home bar is under the contents while it is up.
 */
export const covered = stylex.defineVars({
  top: "var(--safe-top, 0px)",
  right: "var(--safe-right, 0px)",
  bottom: "var(--safe-bottom, 0px)",
  left: "var(--safe-left, 0px)",
  keyboard: "var(--keyboard-height, 0px)",
})
