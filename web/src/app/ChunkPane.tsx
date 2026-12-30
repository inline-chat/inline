/**
 * A pane whose body is its own chunk (Settings, Chat Info): the title strip,
 * then the chunk's body once it is there. The chunk loads when the pane
 * opens (or earlier, from the warm-up); until it arrives the pane is its
 * title strip over the window background (the same box, no spinner, nothing
 * moves when the body arrives). A failed load says so, with Try Again
 * (`loadAgain`).
 *
 * The bodies' own code (models included) is in their chunks, not the shell's.
 */

import { createModel } from "@inline/reactive/solid"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { createSignal, Show } from "solid-js"
import type { AppServices } from "./services"
import { StripTitle, TitleStrip } from "./TitleStrip"
import { loadAgain, type Loadable } from "./views"

export function ChunkPane<C>(props: {
  readonly title: string
  readonly leading: JSX.Element
  readonly trailing: JSX.Element
  readonly services: AppServices
  /** Read once: a pane view passes the same chunk for its life. */
  readonly chunk: Loadable<C>
  /** "Settings couldn't load", "Chat info couldn't load". */
  readonly failedText: string
  /** The body scrolls as a whole (chat info); otherwise the body manages its own scrolling (settings). */
  readonly scrolls?: boolean
  /** The body draws its own title strip (settings): this one is only there until it comes. */
  readonly ownStrip?: boolean
  readonly children: (chunk: C) => JSX.Element
}) {
  // Start loading when the pane opens.
  createModel(() => {
    void props.chunk.load()
    return {}
  })
  const [outdated, setOutdated] = createSignal(false)
  const again = async () => {
    const { chunk, services } = props
    const { runtime } = services
    const loaded = await loadAgain(
      { failed: () => !!chunk.error.peek(), load: () => chunk.load() },
      { reload: services.reload, hasUnsavedWork: () => runtime.unsavedWork.has() },
    )
    setOutdated(!loaded)
  }
  return (
    <div {...stylex.attrs(styles.pane)}>
      <Show when={!props.ownStrip || !props.chunk.value.get()}>
        <TitleStrip leading={props.leading} trailing={props.trailing}>
          <StripTitle>{props.title}</StripTitle>
        </TitleStrip>
      </Show>
      <div {...stylex.attrs(styles.body, !!props.scrolls && styles.scrolls)}>
        <Show
          when={props.chunk.value.get()}
          keyed
          fallback={
            <Show when={props.chunk.error.get()}>
              <div role="alert" {...stylex.attrs(styles.failed)}>
                <p {...stylex.attrs(styles.text)}>
                  {outdated() ? "Inline was updated. Reload to continue." : `${props.failedText} Check your connection and try again.`}
                </p>
                <Button variant="primary" onClick={() => (outdated() ? props.services.reload() : void again())}>
                  {outdated() ? "Reload" : "Try Again"}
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
    paddingBlockEnd: covered.bottom,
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
