/** Under a paged list: loading, Load More, failed with Retry, or that it is empty. */

import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Match, Switch } from "solid-js"
import type { ListFooter as Footer } from "./paged-list"

/** The status line is one element across its states, so the live region exists before it speaks. */
export function ListFooter(props: { footer: Footer; loadingText: string; failedText: string; onMore: () => void; onRetry: () => void }) {
  const statusText = () => {
    const current = props.footer
    if (current.kind === "loading") return current.empty ? props.loadingText : "Loading…"
    if (current.kind === "empty") return current.text
    return ""
  }
  return (
    <Switch fallback={<p role="status" {...stylex.attrs(styles.footer)}>{statusText()}</p>}>
      <Match when={props.footer.kind === "more"}>
        <div {...stylex.attrs(styles.footer)}>
          <Button size="small" onClick={() => props.onMore()}>
            Load More
          </Button>
        </div>
      </Match>
      <Match when={props.footer.kind === "failed"}>
        <div role="alert" {...stylex.attrs(styles.footer)}>
          <span>{props.failedText}</span>
          <Button size="small" onClick={() => props.onRetry()}>
            Retry
          </Button>
        </div>
      </Match>
    </Switch>
  )
}

const styles = stylex.create({
  footer: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.md,
    margin: 0,
    minBlockSize: "2.5em",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
})
