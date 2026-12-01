/**
 * The view half of `LazyContextMenu`: renders the menu kit's `MenuContent`
 * once the kit has loaded and the controller exists, nothing before. Tiny,
 * so a list can render it on its first frame without the menu's code.
 */

import { Show } from "solid-js"
import { menuKit } from "../context-menu/kit"
import type { LazyContextMenu } from "../context-menu/lazy"

export function LazyMenuContent(props: { menu: LazyContextMenu }) {
  return (
    <Show when={props.menu.controller.get()} keyed>
      {(controller) => (
        <Show when={menuKit.value.get()} keyed>
          {(kit) => <kit.MenuContent menu={controller.menu} />}
        </Show>
      )}
    </Show>
  )
}
