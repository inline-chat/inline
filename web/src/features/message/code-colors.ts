/** Syntax colors, after the Mac's `RichBlockCodeNodeView`: shades of what the message has already, not a theme of their own. */

import type { CodeClassNames } from "@inline/chat-ui/solid"
import * as stylex from "@stylexjs/stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { themeColor } from "@inline/ui/tokens/theme-color.stylex"

const LINK = themeColor.secondaryBubbleLink

const styles = stylex.create({
  accent: { color: { default: LINK, "@media (prefers-contrast: more)": color.link } },
  type: {
    color: {
      default: `color-mix(in srgb, ${LINK} 72%, ${color.label})`,
      "@media (prefers-contrast: more)": `color-mix(in srgb, ${color.link} 72%, ${color.label})`,
    },
  },
  quiet: { color: color.secondaryLabel },
  comment: {
    color: {
      default: `color-mix(in srgb, ${color.secondaryLabel} 72%, transparent)`,
      "@media (prefers-contrast: more)": color.secondaryLabel,
    },
  },
  quietOutgoing: { color: "color-mix(in srgb, currentColor 70%, transparent)" },
  commentOutgoing: {
    color: {
      default: "color-mix(in srgb, currentColor 50%, transparent)",
      "@media (prefers-contrast: more)": "color-mix(in srgb, currentColor 70%, transparent)",
    },
  },
})

export const codeClasses: CodeClassNames = {
  accent: stylex.attrs(styles.accent).class,
  type: stylex.attrs(styles.type).class,
  quiet: stylex.attrs(styles.quiet).class,
  comment: stylex.attrs(styles.comment).class,
}

/** On the accent color a link is white, as the text is: only what is quieter differs. */
export const outgoingCodeClasses: CodeClassNames = {
  quiet: stylex.attrs(styles.quietOutgoing).class,
  comment: stylex.attrs(styles.commentOutgoing).class,
}
