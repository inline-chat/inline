/**
 * The list-level region and menu that host the shared context menu of the
 * rows. State lives in `MessageActionsController` (actions.ts).
 */

import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import { MenuContent } from "@inline/ui/solid"
import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"
import { MenuReactionsRow } from "../emoji/MenuReactions"
import type { MessageActionsController } from "./actions"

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
    <div ref={attach(props.controller.list)} {...stylex.attrs(props.style)}>
      {props.children}
      <MessageActionsMenu controller={props.controller} />
    </div>
  )
}
