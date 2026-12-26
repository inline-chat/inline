/**
 * What takes the place of the app, a pane or a screen that cannot be shown:
 * one line and the button that helps. In the first bundle, so it is there
 * when anything else is not.
 */

import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"

export function Problem(props: { text: string; action: string; onAction: () => void }) {
  return (
    <div role="alert" {...stylex.attrs(styles.problem)}>
      <p {...stylex.attrs(styles.text)}>{props.text}</p>
      <Button variant="primary" onClick={() => props.onAction()}>
        {props.action}
      </Button>
    </div>
  )
}

const styles = stylex.create({
  problem: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.lg,
    blockSize: "100%",
    backgroundColor: color.windowBackground,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  text: { margin: 0, textAlign: "center" },
})
