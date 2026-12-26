/**
 * A pane whose body is its own chunk (Settings, Chat Info): the title strip,
 * then the chunk's body once it is there. The chunk loads when the pane
 * opens (or earlier, from the warm-up); until it arrives the pane is its
 * title strip over the window background (the same box, no spinner, nothing
 * moves when the body arrives). A failed load says so, with Try Again.
 *
 * The bodies' own code (models included) is in their chunks, not the shell's.
 */

import { createModel } from "@inline/reactive/solid"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { StripTitle, TitleStrip } from "./TitleStrip"
import type { Loadable } from "./views"

export function ChunkPane<C>(props: {
  readonly title: string
  readonly leading: JSX.Element
  readonly trailing: JSX.Element
  /** Read once: a pane view passes the same chunk for its life. */
  readonly chunk: Loadable<C>
  /** "Settings couldn't load", "Chat info couldn't load". */
  readonly failedText: string
  /** The body scrolls as a whole (chat info); otherwise the body manages its own scrolling (settings). */
  readonly scrolls?: boolean
  readonly children: (chunk: C) => JSX.Element
}) {
  // Start loading when the pane opens.
  createModel(() => {
    void props.chunk.load()
    return {}
  })
  return (
    <div {...stylex.attrs(styles.pane)}>
      <TitleStrip leading={props.leading} trailing={props.trailing}>
        <StripTitle>{props.title}</StripTitle>
      </TitleStrip>
      <div {...stylex.attrs(styles.body, !!props.scrolls && styles.scrolls)}>
        <Show
          when={props.chunk.value.get()}
          keyed
          fallback={
            <Show when={props.chunk.error.get()}>
              <div role="alert" {...stylex.attrs(styles.failed)}>
                <p {...stylex.attrs(styles.text)}>{props.failedText} Check your connection and try again.</p>
                <Button variant="primary" onClick={() => void props.chunk.load()}>
                  Try Again
                </Button>
              </div>
            </Show>
          }
        >
          {(loaded) => props.children(loaded)}
        </Show>
      </div>
    </div>
  )
}

const styles = stylex.create({
  pane: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minBlockSize: 0,
    backgroundColor: color.windowBackground,
  },
  body: {
    flexGrow: 1,
    minBlockSize: 0,
  },
  scrolls: {
    overflow: "auto",
  },
  failed: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.lg,
    blockSize: "100%",
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  text: {
    margin: 0,
  },
})
