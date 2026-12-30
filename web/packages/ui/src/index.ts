/**
 * @inline/ui: our UI kit's framework-free half. Headless controllers and the
 * foundations they share. Views live in `@inline/ui/solid`; tokens in
 * `src/tokens/*.stylex.ts`.
 */

// Foundations
export { type Clock, createManualClock, systemClock, Timer, type TimerHandle } from "./foundations/clock"
export { directionOf, type Rect, visibleRect, withoutCovered } from "./foundations/dom"
export { dismissTopLayer, hasOpenLayer } from "./foundations/dismiss"
export { childId, createId } from "./foundations/id"
export { placeLayer, trackLayer } from "./foundations/layer"
export { ariaKeyShortcuts, ariaKeyShortcutsFromHint } from "./foundations/shortcuts"
export { hideLayer, LAYER_ATTRIBUTE, raiseLayer, showLayer } from "./foundations/top-layer"
export { usesTouch } from "./foundations/modality"
export { combineParts, type Part } from "./foundations/parts"
export { detectPlatform, type PlatformKind } from "./foundations/platform"
export type { Placement } from "./foundations/position"
export { normalizeText } from "./foundations/normalize-text"

// Controllers
export { avatarLetter, type AvatarStyle, avatarStyle } from "./avatar/avatar"
export { ContextMenuController } from "./context-menu/controller"
export { DialogController } from "./dialog/controller"
export { ListboxController, type ListboxOption } from "./listbox/controller"
export { MenuController, type MenuEntry } from "./menu/controller"
export { PopoverController } from "./popover/controller"
export { SplitViewController, type SplitViewState } from "./split-view/controller"
export { TabsController } from "./tabs/controller"
export { type ToastInput, ToastQueue, type ToastTone } from "./toast/controller"
export { ToggleController } from "./toggle/controller"
export { defaultTooltipGroup, TooltipController, TooltipGroup } from "./tooltip/controller"

// Appearance and themes (framework-free; the StyleX binding is `@inline/ui/theme/stylex`)
export * from "./theme"
