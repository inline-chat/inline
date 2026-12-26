/**
 * @inline/ui/solid: thin Solid views over the controllers in `@inline/ui`.
 * Styled with StyleX and the kit's tokens. See README.md.
 */

export {
  AppearanceScope,
  AppearanceSwitch,
  LineSpacingControl,
  MessageFontControl,
  SegmentedControl,
  type SegmentOption,
  SidebarItemSizeControl,
  TextSizeStepper,
  ThemeScope,
  ThemeSwatchGrid,
} from "./Appearance"
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant, IconButton, type IconButtonProps, keepFocus } from "./Button"
export { holdWhileBusy } from "./busy"
export { Combobox, Listbox, Tabs } from "./Collections"
export { type PaneSpec, SplitView, ToastRegion, ToggleButton } from "./Controls"
export { AvatarPhoto, shownPhoto } from "./AvatarPhoto"
export { Avatar, type AvatarSize, Badge, type BadgeTone, Progress, ScrollArea, Separator } from "./Display"
export { CheckIcon, ChevronDownIcon, ChevronIcon, CloseIcon, DotIcon, ReplyThreadIcon, ThreadIcon } from "./icons"
export { Kbd } from "./Kbd"
export { LazyMenuContent } from "./LazyMenu"
export { ContextMenuArea, MenuButton, type MenuButtonProps, MenuContent } from "./Menu"
export { Dialog, type DialogProps, PopoverContent } from "./Overlays"
export { Switch } from "./Switch"
export { TextField, type TextFieldProps } from "./TextField"
export { ThreadAvatar } from "./ThreadAvatar"
export { TooltipContent } from "./Tooltip"
export { shared, sx } from "./styles"
