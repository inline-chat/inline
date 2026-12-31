/** "1w" on the edge of a chat's picture while its messages auto-delete (Mac `chatAutoDeleteBadge`). Nothing when they do not. */

import { autoDeletePeriodLabel } from "@inline/chat-ui"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { autoDeleteShortLabel } from "./auto-delete"

/** For a 30 px picture; the element around it is positioned. */
export function AutoDeleteBadge(props: { period: number | undefined }) {
  return (
    <Show when={props.period}>
      {(period) => (
        <span role="img" aria-label={`Auto-delete after ${autoDeletePeriodLabel(period())}`} {...stylex.attrs(styles.badge)}>
          {autoDeleteShortLabel(period())}
        </span>
      )}
    </Show>
  )
}

const styles = stylex.create({
  badge: {
    position: "absolute",
    insetInlineEnd: "-3px",
    insetBlockEnd: "-3px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    minInlineSize: "14px",
    blockSize: "14px",
    paddingInline: "3px",
    borderRadius: radius.pill,
    // The Mac's gray, the same in both appearances, cut out of the picture.
    backgroundColor: "rgb(107 107 107)",
    boxShadow: `0 0 0 2px ${color.windowBackground}`,
    color: "white",
    fontFamily: font.familySystem,
    fontSize: "8px",
    fontWeight: font.weightBold,
    lineHeight: 1,
    pointerEvents: "none",
  },
})
