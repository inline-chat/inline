/**
 * For the `<code>` in a `<pre>`: browsers give `<code>` a font of its own
 * (Courier on a Mac), which would replace the block's monospaced font.
 */
import * as stylex from "@stylexjs/stylex"

const styles = stylex.create({
  blockFont: { fontFamily: "inherit" },
})

/** For `MessageTextClassNames.codeBlockText` and the content's own code. */
export const codeBlockTextClass: string | undefined = stylex.attrs(styles.blockFont).class
