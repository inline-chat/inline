import * as stylex from "@stylexjs/stylex"

/** For a finger, what is pressed is larger. */
const TOUCH = "@media (pointer: coarse)"

/** Component sizes from apple/InlineMacUI MacTheme/Theme.swift and AppKit control sizes. */
export const size = stylex.defineVars({
  controlSmall: { default: "22px", [TOUCH]: "40px" },
  control: { default: "28px", [TOUCH]: "40px" },
  controlLarge: { default: "34px", [TOUCH]: "44px" },
  menuItem: { default: "24px", [TOUCH]: "40px" },
  menuMinWidth: "180px",
  sidebarItem: { default: "34px", [TOUCH]: "44px" },
  toolbar: "46px",
  icon: "16px",
  avatarTiny: "12px",
  avatarMini: "16px",
  avatarSmall: "20px",
  avatarMedium: "24px",
  avatar: "28px",
  avatarMinimal: "30px",
  avatarLarge: "40px",
  avatarHero: "88px",
  focusRingWidth: "3px",
})
