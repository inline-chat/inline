/**
 * The menu kit chunk: `MenuController`, `ContextMenuController`, the Solid
 * `MenuContent` and a tooltip's `showTooltip`, in one code-split chunk
 * (`@inline/ui/menu-kit`, source `src/solid/menu-kit.tsx`). Nothing on the
 * first frame imports it statically; `LazyContextMenu`, `LazyMenuContent` and
 * `TooltipController` load it through `menuKit` on the first request, and the
 * app warms it on the idle lane.
 *
 * The app's chunk table should name it with the same specifier, so both
 * resolve to one chunk: `menus: () => import("@inline/ui/menu-kit")`.
 */

import { Lazy } from "../foundations/lazy"
import type { ContextMenuController } from "./controller"

/** What `LazyContextMenu` needs from the chunk. */
export type MenuKitCore = { readonly ContextMenuController: typeof ContextMenuController }

/** The whole chunk's exports (the view's `MenuContent` included). */
export type MenuKit = typeof import("../solid/menu-kit")

/** The shared holder: one load for every lazy menu and tooltip in the page. */
export const menuKit: Lazy<MenuKit> = new Lazy(() => import("../solid/menu-kit"))

/** Load the menu kit (idempotent). For the idle lane. */
export const loadMenuKit = (): Promise<MenuKit> => menuKit.load()
