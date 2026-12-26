/** The Mac settings' icons: a white symbol on a colored tile. Decorative, the title names the page. */

import { sx } from "@inline/ui/solid"
import * as stylex from "@stylexjs/stylex"
import type { SettingsPageId } from "./catalog"
import sessions from "./icons/activesessions.webp"
import appearance from "./icons/appearance.webp"
import bots from "./icons/bots.webp"
import data from "./icons/datastorage.webp"
import general from "./icons/general.webp"
import hotkeys from "./icons/hotkeys.webp"
import notifications from "./icons/notifications.webp"
import privacy from "./icons/privacy.webp"
import updates from "./icons/updates.webp"

const symbols: Record<Exclude<SettingsPageId, "account">, string> = {
  general,
  appearance,
  notifications,
  privacy,
  data,
  sessions,
  bots,
  hotkeys,
  updates,
}

/** Account has the person's photo instead. */
export function PageIcon(props: { page: Exclude<SettingsPageId, "account"> }) {
  return (
    <span aria-hidden="true" {...sx(styles.tile, tiles[props.page])}>
      <img src={symbols[props.page]} alt="" width="16" height="16" draggable="false" {...stylex.attrs(styles.symbol)} />
    </span>
  )
}

export function BackIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      {...stylex.attrs(styles.directional)}
    >
      <path d="M10 3.5 5.5 8l4.5 4.5" />
    </svg>
  )
}

export function ForwardIcon() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      {...stylex.attrs(styles.directional)}
    >
      <path d="M4.5 2.5 8 6l-3.5 3.5" />
    </svg>
  )
}

// `SettingsCategory` on the Mac.
const styles = stylex.create({
  tile: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "22px",
    blockSize: "22px",
    borderRadius: "23.5%",
    boxShadow: "inset 0 0 0 0.5px rgb(0 0 0 / 0.08)",
  },
  symbol: { display: "block", inlineSize: "16px", blockSize: "16px" },
  // They point back and forward in either direction.
  directional: { transform: { default: null, ":dir(rtl)": "scaleX(-1)" } },
})

const tiles = stylex.create({
  general: { backgroundColor: "#a2a2a6" },
  appearance: { backgroundColor: "#7a79ea" },
  notifications: { backgroundColor: "#ff665d" },
  privacy: { backgroundColor: "#369aff" },
  data: { backgroundColor: "#51d1c1" },
  sessions: { backgroundColor: "#a2a2a6" },
  bots: { backgroundColor: "#867fff" },
  hotkeys: { backgroundColor: "#ededf0" },
  updates: { backgroundColor: "#55d976" },
})
