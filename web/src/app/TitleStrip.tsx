/**
 * The top strip of a window column: the sidebar's and each pane's. Height is
 * the Mac toolbar's (46 px).
 */

import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { children, Show } from "solid-js"

export function TitleStrip(props: {
  /** Controls at the leading edge (the sidebar toggle). */
  leading?: JSX.Element
  /** The title area: a title, or a chat header. */
  children?: JSX.Element
  /** Controls at the trailing edge. */
  trailing?: JSX.Element
  /** The sidebar's strip uses the sidebar color. */
  tone?: "sidebar" | "pane"
}) {
  // Resolved once each: the slots are tested and then placed.
  const leading = children(() => props.leading)
  const trailing = children(() => props.trailing)
  return (
    <header {...stylex.attrs(styles.strip, props.tone === "sidebar" ? styles.sidebar : styles.pane)}>
      <Show when={leading()}>
        <div {...stylex.attrs(styles.controls, styles.leading)}>{leading()}</div>
      </Show>
      <div {...stylex.attrs(styles.title)}>{props.children}</div>
      <Show when={trailing()}>
        <div {...stylex.attrs(styles.controls, styles.trailing)}>{trailing()}</div>
      </Show>
    </header>
  )
}

/** A plain one-line title in a strip. */
export function StripTitle(props: { children: JSX.Element }) {
  return (
    <h1 {...stylex.attrs(styles.text)}>
      <span dir="auto">{props.children}</span>
    </h1>
  )
}

const TOUCH = "@media (pointer: coarse)"

const styles = stylex.create({
  strip: {
    // A size container: controls in the strip adapt to its width, so the title keeps priority (`UpdateButton`).
    containerType: "inline-size",
    display: "flex",
    alignItems: "center",
    gap: space.md,
    flexShrink: 0,
    blockSize: size.toolbar,
    paddingInline: space.lg,
    backgroundColor: color.windowBackground,
    userSelect: "none",
  },
  // The small player's slim bar goes in this room, when the pane has one (`PaneArea`).
  pane: { marginBlockEnd: "var(--pane-bar, 0px)" },
  sidebar: {
    backgroundColor: color.sidebarBackground,
  },
  controls: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    flexShrink: 0,
  },
  // Buttons for a finger have room around their icon: it hangs out, so the icons keep their place and the title its width.
  leading: { marginInline: { default: null, [TOUCH]: "-8px" } },
  trailing: { marginInlineEnd: { default: null, [TOUCH]: "-8px" } },
  title: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    flexGrow: 1,
    minInlineSize: 0,
  },
  text: {
    margin: 0,
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeHeadline,
    fontWeight: font.weightSemibold,
  },
})
