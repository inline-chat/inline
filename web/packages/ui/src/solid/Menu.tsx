import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Match, omit, Show, Switch } from "solid-js"
import type { ContextMenuController } from "../context-menu/controller"
import type { MenuController, MenuEntry } from "../menu/controller"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { radius } from "../tokens/radius.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"
import { Button, type ButtonProps } from "./Button"
import { CheckIcon, ChevronDownIcon, ChevronIcon, DotIcon } from "./icons"
import { shared, sx } from "./styles"

type ItemEntry = Exclude<MenuEntry, { type: "separator" | "label" }>

/**
 * A menu's content: rendered only while open, in the top layer. Submenus
 * render as siblings of their item, inside this content (no portals).
 */
export function MenuContent(props: { menu: MenuController }) {
  return (
    <Show when={props.menu.isOpen.get()}>
      <OpenMenu menu={props.menu} />
    </Show>
  )
}

function OpenMenu(props: { menu: MenuController }) {
  const entries = () => props.menu.entries.get()
  // Entries are rebuilt at each open; rows are keyed by id so an item keeps its element (and focus).
  const byId = createMemo(() => new Map(entries().map((entry) => [entry.id, entry])))
  const hasIndicators = () => entries().some((entry) => entry.type === "checkbox" || entry.type === "radio")
  return (
    <div ref={attach(props.menu.content)} popover="manual" {...stylex.attrs(shared.layerReset, shared.menuSurface)}>
      <For each={entries().map((entry) => entry.id)}>
        {(id) => (
          <Show when={byId().get(id)}>
            {(entry) => <MenuEntryView menu={props.menu} id={id} entry={entry()} indent={hasIndicators()} />}
          </Show>
        )}
      </For>
    </div>
  )
}

/** `id` is fixed for the view's life (entries are keyed by it). */
function MenuEntryView(props: { menu: MenuController; id: string; entry: MenuEntry; indent: boolean }) {
  const item = (): ItemEntry | undefined =>
    props.entry.type === "separator" || props.entry.type === "label" ? undefined : props.entry
  return (
    <Switch>
      <Match when={props.entry.type === "separator"}>
        <Separator menu={props.menu} id={props.id} />
      </Match>
      <Match when={props.entry.type === "label" ? props.entry : undefined}>
        {(entry) => <Label menu={props.menu} id={props.id} label={entry().label} />}
      </Match>
      <Match when={item()}>
        {(entry) => (
          <>
            <MenuItemView menu={props.menu} id={props.id} entry={entry()} indent={props.indent} />
            <Show when={entry().type === "submenu"}>
              <MenuContent menu={props.menu.submenu(props.id)} />
            </Show>
          </>
        )}
      </Match>
    </Switch>
  )
}

function Separator(props: { menu: MenuController; id: string }) {
  return <div ref={attach(props.menu.item(props.id))} {...stylex.attrs(shared.separator)} />
}

function Label(props: { menu: MenuController; id: string; label: string }) {
  return (
    <div ref={attach(props.menu.item(props.id))} {...stylex.attrs(styles.label)}>
      {props.label}
    </div>
  )
}

function MenuItemView(props: { menu: MenuController; id: string; entry: ItemEntry; indent: boolean }) {
  const highlighted = () => props.menu.isHighlighted(props.id).get()
  const checked = () => (props.entry.type === "checkbox" || props.entry.type === "radio") && props.entry.checked
  const destructive = () => props.entry.type === "item" && !!props.entry.destructive
  const shortcut = () => ("shortcut" in props.entry ? props.entry.shortcut : undefined)
  return (
    <div
      ref={attach(props.menu.item(props.id))}
      {...sx(
        styles.item,
        highlighted() && styles.highlighted,
        props.entry.type === "submenu" && props.menu.openSubmenuId.get() === props.id && !highlighted() && styles.submenuOpen,
        destructive() && !highlighted() && styles.destructive,
        !!props.entry.disabled && styles.disabled,
      )}
    >
      <Show when={props.indent}>
        <span aria-hidden="true" {...stylex.attrs(styles.indicator)}>
          <Show when={checked()}>
            <Show when={props.entry.type === "radio"} fallback={<CheckIcon size={14} />}>
              <DotIcon size={14} />
            </Show>
          </Show>
        </span>
      </Show>
      <span {...stylex.attrs(styles.text)}>{props.entry.label}</span>
      <Show when={shortcut()}>
        <span aria-hidden="true" {...sx(styles.shortcut, highlighted() && styles.shortcutActive)}>
          {shortcut()}
        </span>
      </Show>
      <Show when={props.entry.type === "submenu"}>
        <ChevronIcon size={12} style={styles.chevron} />
      </Show>
    </div>
  )
}

export type MenuButtonProps = Omit<ButtonProps, "ref"> & { menu: MenuController; children: JSX.Element }

/** A button that opens a menu (APG "Menu Button"), with its content. */
export function MenuButton(props: MenuButtonProps) {
  const rest = omit(props, "menu", "children")
  return (
    <>
      <Button {...rest} ref={attach(props.menu.trigger)}>
        {props.children}
        <ChevronDownIcon size={12} />
      </Button>
      <MenuContent menu={props.menu} />
    </>
  )
}

/** A region that opens a context menu on secondary click, long press or the context menu key. */
export function ContextMenuArea(props: { controller: ContextMenuController; children: JSX.Element; style?: stylex.StyleXStyles }) {
  return (
    <div ref={attach(props.controller.target)} {...stylex.attrs(props.style)}>
      {props.children}
      <MenuContent menu={props.controller.menu} />
    </div>
  )
}

const styles = stylex.create({
  item: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    minHeight: size.menuItem,
    paddingInline: space.md,
    boxSizing: "border-box",
    borderRadius: radius.menuItem,
    color: color.label,
    fontSize: font.sizeBody,
    outline: "none",
    cursor: "default",
  },
  highlighted: {
    backgroundColor: color.selectedMenuItem,
    color: color.selectedMenuItemText,
  },
  submenuOpen: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
  },
  destructive: { color: color.destructive },
  disabled: { color: color.disabledText },
  indicator: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "14px",
    flexShrink: 0,
  },
  text: { flexGrow: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  shortcut: {
    marginInlineStart: space.xl,
    color: color.tertiaryLabel,
    fontSize: font.sizeBody,
    letterSpacing: "0.04em",
  },
  shortcutActive: { color: color.selectedMenuItemText, opacity: 0.85 },
  chevron: { marginInlineStart: space.md, opacity: 0.7 },
  label: {
    paddingInline: space.md,
    paddingBlock: space.xs,
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    color: color.secondaryLabel,
  },
})
