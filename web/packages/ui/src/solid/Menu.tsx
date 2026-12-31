import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import type { ContextMenuController } from "../context-menu/controller"
import type { MenuController, MenuEntry } from "../menu/controller"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { radius } from "../tokens/radius.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"
import { CheckIcon, ChevronIcon, DotIcon } from "./icons"
import { shared, sx } from "./styles"

type ItemEntry = Exclude<MenuEntry, { type: "separator" | "label" | "note" }>

/**
 * A menu's content: rendered only while open, in the top layer. Submenus
 * render as siblings of their item, inside this content (no portals).
 * `header` is drawn above the first item (`MenuOptions.header`).
 */
export function MenuContent(props: { menu: MenuController; header?: JSX.Element }) {
  return (
    <Show when={props.menu.isOpen.get()}>
      <OpenMenu menu={props.menu} header={props.header} />
    </Show>
  )
}

function OpenMenu(props: { menu: MenuController; header?: JSX.Element }) {
  const entries = () => props.menu.entries.get()
  // Entries are rebuilt at each open; rows are keyed by id so an item keeps its element (and focus).
  const byId = createMemo(() => new Map(entries().map((entry) => [entry.id, entry])))
  const hasIndicators = () => entries().some((entry) => entry.type === "checkbox" || entry.type === "radio")
  return (
    <div ref={attach(props.menu.content)} popover="manual" {...stylex.attrs(shared.layerReset, shared.menuSurface)}>
      {props.header}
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
    props.entry.type === "separator" || props.entry.type === "label" || props.entry.type === "note" ? undefined : props.entry
  return (
    <Switch>
      <Match when={props.entry.type === "separator"}>
        <Separator menu={props.menu} id={props.id} />
      </Match>
      <Match when={props.entry.type === "label" || props.entry.type === "note" ? props.entry : undefined}>
        {(entry) => <Label menu={props.menu} id={props.id} label={entry().label} note={entry().type === "note"} />}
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

function Label(props: { menu: MenuController; id: string; label: string; note: boolean }) {
  return (
    <div ref={attach(props.menu.item(props.id))} {...sx(styles.label, props.note && styles.note)}>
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
      <Show when={props.entry.detail}>
        <span {...sx(styles.detail, highlighted() && styles.shortcutActive)}>{props.entry.detail}</span>
      </Show>
      <Show when={props.entry.type === "submenu"}>
        <ChevronIcon size={12} style={styles.chevron} />
      </Show>
    </div>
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
    // A phone has no such keys.
    display: { default: null, "@media (pointer: coarse)": "none" },
    marginInlineStart: space.xl,
    color: color.tertiaryLabel,
    fontSize: font.sizeBody,
    letterSpacing: "0.04em",
  },
  detail: { marginInlineStart: space.xl, color: color.secondaryLabel, whiteSpace: "nowrap" },
  shortcutActive: { color: color.selectedMenuItemText, opacity: 0.85 },
  chevron: { marginInlineStart: space.md, opacity: 0.7 },
  label: {
    paddingInline: space.md,
    paddingBlock: space.xs,
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    color: color.secondaryLabel,
  },
  note: { fontSize: font.sizeSubheadline, fontWeight: font.weightRegular, whiteSpace: "nowrap" },
})
