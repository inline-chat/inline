/**
 * How a find-in-chat match looks, in every kind of text a message can have:
 * its own text, an agent's blocks, a code block.
 *
 * Solid orange with dark text, so it reads the same on every bubble, theme
 * and appearance, and differs from the translucent yellow of the `highlight`
 * entity. Forced colors use the system's Mark colors.
 */

import * as stylex from "@stylexjs/stylex"
import { color } from "@inline/ui/tokens/color.stylex"

const styles = stylex.create({
  find: {
    color: { default: "#1d1d1f", "@media (forced-colors: active)": "MarkText" },
    backgroundColor: { default: color.orange, "@media (forced-colors: active)": "Mark" },
    borderRadius: "3px",
    boxShadow: `0 0 0 1px ${color.orange}`,
    outline: { default: null, "@media (forced-colors: active)": "1px solid MarkText" },
    forcedColorAdjust: "none",
    boxDecorationBreak: "clone",
    WebkitBoxDecorationBreak: "clone",
  },
})

/** For `MessageTextClassNames.find` and `CodeText`. */
export const findMarkClass: string | undefined = stylex.attrs(styles.find).class
