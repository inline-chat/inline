/**
 * The list-level region and menu that host the shared context menu of the
 * rows. State lives in `MessageActionsController` (actions.ts).
 */

import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import { LazyMenuContent } from "@inline/ui/solid"
import type { JSX } from "@solidjs/web"
import type { MessageActionsController } from "./actions"

/**
 * The shared context menu of a message list. Render it once, inside the
 * element the controller's `list` part is attached to or anywhere else. It
 * renders nothing until the menu's code has loaded (the first request, or
 * the app's warm-up), so the rows' first frame carries none of it.
 */
export function MessageActionsMenu(props: { controller: MessageActionsController }) {
  return <LazyMenuContent menu={props.controller.contextMenu} />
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
