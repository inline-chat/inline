/**
 * The list-level region and menu that host the shared context menu of the
 * rows. State lives in `MessageActionsController` (actions.ts).
 */

import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import { MenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"
import { MenuReactionsRow } from "../emoji/MenuReactions"
import { ActionIcon } from "./action-icons"
import type { MessageActionsController } from "./actions"
import type { SwipeReplyView } from "./swipe-reply"

/**
 * The shared context menu of a message list. Render it once, inside the
 * element the controller's `list` part is attached to or anywhere else.
 */
export function MessageActionsMenu(props: { controller: MessageActionsController }) {
  const menu = () => props.controller.contextMenu.menu
  return (
    <MenuContent
      menu={menu()}
      header={
        <Show when={props.controller.menuReactions.get()} keyed>
          {/* The pointer is on no item then. */}
          {(reactions) => <MenuReactionsRow reactions={reactions} onPointerEnter={() => menu().highlight(null)} />}
        </Show>
      }
    />
  )
}

/**
 * Convenience wrapper: a block element with the controller's `list` part
 * attached (hover, focus and secondary click for every row inside) and the
 * shared menu. Wrap the timeline's scroll container with it, not its content
 * element, so the content's children stay rows only.
 */
export function MessageActionsRegion(props: {
  controller: MessageActionsController
  children: JSX.Element
  style?: stylex.StyleXStyles
}) {
  return (
    <div ref={attach(props.controller.list)} {...stylex.attrs(styles.region, props.style)}>
      {props.children}
      <Show when={props.controller.swipe?.view.get()}>{(swipe) => <SwipeReplyArrow swipe={swipe()} />}</Show>
      <MessageActionsMenu controller={props.controller} />
    </div>
  )
}

/** Where a message moved by a finger was (iPhone `ReplyIndicatorView`): it fills when letting go replies. */
function SwipeReplyArrow(props: { swipe: SwipeReplyView }) {
  return (
    <div
      aria-hidden="true"
      data-swipe-reply={props.swipe.ready ? "ready" : ""}
      {...sx(
        styles.arrow,
        props.swipe.side === "left" ? styles.arrowLeft : styles.arrowRight,
        props.swipe.ready && styles.arrowReady,
        dynamic.arrow(props.swipe.y, Math.min(1, props.swipe.progress * 1.2), 0.8 + props.swipe.progress * 0.4),
      )}
    >
      <ActionIcon icon="reply" size={18} />
    </div>
  )
}

const ARROW = 28

const dynamic = stylex.create({
  arrow: (y: number, opacity: number, scale: number) => ({ top: `${y - ARROW / 2}px`, opacity, scale }),
})

const styles = stylex.create({
  // The arrow's place is measured from it.
  region: { position: "relative" },
  arrow: {
    position: "absolute",
    display: "grid",
    placeItems: "center",
    inlineSize: `${ARROW}px`,
    blockSize: `${ARROW}px`,
    borderRadius: "50%",
    backgroundColor: `color-mix(in srgb, ${color.accent} 20%, transparent)`,
    color: color.accent,
    pointerEvents: "none",
  },
  arrowLeft: { left: "23px" },
  arrowRight: { right: "23px" },
  arrowReady: { backgroundColor: color.accent, color: color.onAccent },
})
