/** Views for Listbox, Combobox and Tabs. */

import * as stylex from "@stylexjs/stylex"
import { attach, createModel } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import type { ComboboxController } from "../combobox/controller"
import type { ListboxController, ListboxOption } from "../listbox/controller"
import { KeyboardRing } from "../listbox/keyboard-ring"
import type { TabsController } from "../tabs/controller"
import { revealSelectedTab } from "../tabs/reveal-selected"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { radius } from "../tokens/radius.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"
import { CheckIcon } from "./icons"
import { shared, sx } from "./styles"

/**
 * Option rows keyed by id: each row is created once per id and reads its
 * option (which may be replaced by an equal-id object) from the map.
 */
const OptionRows = (props: {
  controller: ListboxController
  options: readonly ListboxOption[]
  render?: (option: ListboxOption) => JSX.Element
  inPopup?: boolean
  /** The list has keyboard focus: the active row draws the ring. */
  ring?: boolean
}) => {
  const byId = createMemo(() => new Map(props.options.map((option) => [option.id, option])))
  return (
    <For each={props.options.map((option) => option.id)}>
      {(id) => (
        <Show when={byId().get(id)}>
          {(option) => <OptionRow controller={props.controller} id={id} option={option()} render={props.render} inPopup={props.inPopup} ring={props.ring} />}
        </Show>
      )}
    </For>
  )
}

/**
 * A focusable listbox. With keyboard focus the active row draws the one
 * focus ring, inside its edge (an empty list draws its own). Rows read their own state, so a
 * selection change updates only the rows it touches.
 */
export function Listbox(props: { controller: ListboxController; style?: stylex.StyleXStyles; renderOption?: (option: ListboxOption) => JSX.Element }) {
  const ring = createModel(() => new KeyboardRing())
  return (
    <div
      ref={both(attach(props.controller.root), attach(ring.part))}
      {...sx(styles.listbox, ring.visible.get() && props.controller.activeId.get() === null && styles.ringInside, props.style)}
    >
      <OptionRows controller={props.controller} options={props.controller.items.get()} render={props.renderOption} ring={ring.visible.get()} />
    </div>
  )
}

/** One ref for two controllers. */
const both =
  (first: (element: HTMLElement) => void, second: (element: HTMLElement) => void) =>
  (element: HTMLElement): void => {
    first(element)
    second(element)
  }

function OptionRow(props: {
  controller: ListboxController
  /** Fixed for the row's life (rows are keyed by it). */
  id: string
  option: ListboxOption
  render?: (option: ListboxOption) => JSX.Element
  inPopup?: boolean
  ring?: boolean
}) {
  const active = () => props.controller.isActive(props.id).get()
  const selected = () => props.controller.isSelected(props.id).get()
  return (
    <div
      ref={attach(props.controller.option(props.id))}
      {...sx(
        styles.option,
        selected() && !props.inPopup && styles.selected,
        active() && (props.inPopup ? styles.popupActive : !!props.ring && styles.ringInside),
        !!props.option.disabled && styles.disabled,
      )}
    >
      <Show when={props.controller.selection.mode === "multiple" || props.inPopup}>
        <span aria-hidden="true" {...stylex.attrs(styles.check)}>
          <Show when={selected()}>
            <CheckIcon size={14} />
          </Show>
        </span>
      </Show>
      <span {...stylex.attrs(styles.optionText)}>{props.render ? props.render(props.option) : props.option.label}</span>
    </div>
  )
}

/** A text field with a filtered listbox popup. */
export function Combobox(props: { controller: ComboboxController; label: string; placeholder?: string; emptyText?: string }) {
  return (
    <div {...stylex.attrs(styles.combobox)}>
      <input
        ref={attach(props.controller.input)}
        aria-label={props.label}
        placeholder={props.placeholder}
        dir="auto"
        {...stylex.attrs(styles.input)}
      />
      <ComboboxPopup controller={props.controller} emptyText={props.emptyText ?? "No results"} />
    </div>
  )
}

function ComboboxPopup(props: { controller: ComboboxController; emptyText: string }) {
  const results = () => props.controller.results.get()
  const status = () => props.controller.status.get()
  return (
    <div ref={attach(props.controller.popup)} popover="manual" {...stylex.attrs(shared.layerReset, shared.menuSurface, styles.popup)}>
      <div ref={attach(props.controller.listbox.passiveRoot)}>
        <OptionRows controller={props.controller.listbox} options={results()} inPopup />
      </div>
      <Show when={results().length === 0 && status() !== "loading"}>
        <div {...stylex.attrs(styles.status)}>{props.emptyText}</div>
      </Show>
      <Show when={status() === "loading"}>
        <div {...stylex.attrs(styles.status)}>Searching…</div>
      </Show>
      <Show when={status() === "error"}>
        <div {...stylex.attrs(styles.status, styles.error)}>Could not load results</div>
      </Show>
    </div>
  )
}

/**
 * Tabs with their panels. `renderPanel` is called for the selected tab only.
 * `wide`: the strip is as wide as the panels, its tabs share that width, and
 * it stays at the top of the page while a long panel scrolls under it.
 */
export function Tabs(props: {
  controller: TabsController
  tabs: ReadonlyArray<{ id: string; label: string }>
  renderPanel: (id: string) => JSX.Element
  wide?: boolean
}) {
  const ids = () => props.tabs.map((tab) => tab.id)
  const label = (id: string) => props.tabs.find((tab) => tab.id === id)?.label ?? ""
  return (
    <div {...stylex.attrs(styles.tabs)}>
      <div {...stylex.attrs(styles.tabBar, !!props.wide && styles.tabBarWide)}>
        <div
          ref={both(attach(props.controller.list), attach(revealSelectedTab(props.controller)))}
          {...stylex.attrs(styles.tabList, !!props.wide && styles.tabListWide)}
        >
          <For each={ids()}>{(id) => <Tab controller={props.controller} id={id} label={label(id)} wide={!!props.wide} />}</For>
        </div>
      </div>
      <For each={ids()}>
        {(id) => (
          <Panel controller={props.controller} id={id}>
            <Show when={props.controller.selectedId.get() === id}>{props.renderPanel(id)}</Show>
          </Panel>
        )}
      </For>
    </div>
  )
}

/** `id` is fixed for the tab's life (tabs are keyed by it). */
function Tab(props: { controller: TabsController; id: string; label: string; wide: boolean }) {
  return (
    <button
      type="button"
      ref={attach(props.controller.tab(props.id))}
      {...sx(
        styles.tab,
        props.wide && styles.tabWide,
        shared.focusRing,
        styles.tabRing,
        props.controller.isSelected(props.id).get() && styles.tabSelected,
      )}
    >
      {props.label}
    </button>
  )
}

function Panel(props: { controller: TabsController; id: string; children: JSX.Element }) {
  return (
    <div ref={attach(props.controller.panel(props.id))} {...stylex.attrs(styles.panel, shared.focusRing)}>
      {props.children}
    </div>
  )
}

const styles = stylex.create({
  listbox: {
    display: "flex",
    flexDirection: "column",
    gap: "1px",
    padding: space.xs,
    overflowY: "auto",
    borderRadius: radius.control,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    outline: "none",
  },
  option: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    minHeight: size.menuItem,
    paddingInline: space.md,
    borderRadius: radius.menuItem,
    color: color.label,
    cursor: "default",
    userSelect: "none",
  },
  selected: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
  },
  /** A focus ring drawn inside the edge, so a scrolling container never cuts it. */
  ringInside: {
    outline: `${size.focusRingWidth} solid ${color.focusRing}`,
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  popupActive: {
    backgroundColor: color.selectedMenuItem,
    color: color.selectedMenuItemText,
  },
  disabled: { color: color.disabledText },
  check: { display: "inline-flex", width: "14px", flexShrink: 0 },
  optionText: { flexGrow: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  combobox: { display: "flex", flexDirection: "column", minWidth: 0 },
  input: {
    boxSizing: "border-box",
    height: size.control,
    paddingInline: space.md,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    color: color.label,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
  },
  popup: { width: "var(--ui-anchor-width, auto)", minWidth: "var(--ui-anchor-width, 180px)" },
  status: { paddingInline: space.md, paddingBlock: space.sm, color: color.secondaryLabel, fontSize: font.sizeCallout },
  error: { color: color.red },
  tabs: { display: "flex", flexDirection: "column", gap: space.md, minInlineSize: 0 },
  tabBar: { display: "flex", minInlineSize: 0 },
  // Its margins take back the padding, which covers what scrolls under the strip.
  tabBarWide: {
    position: "sticky",
    insetBlockStart: 0,
    zIndex: 1,
    paddingBlock: space.md,
    marginBlock: `calc(-1 * ${space.md})`,
    backgroundColor: color.windowBackground,
  },
  // Narrower than its tabs, the strip scrolls sideways (`revealSelectedTab` keeps the selected one in view).
  tabList: {
    display: "flex",
    boxSizing: "border-box",
    minInlineSize: 0,
    overflowX: "auto",
    overscrollBehaviorX: "contain",
    scrollbarWidth: "none",
    "::-webkit-scrollbar": { display: "none" },
    gap: space.xxs,
    padding: space.xxs,
    borderRadius: radius.control,
    backgroundColor: color.controlTrack,
  },
  tabListWide: { flexGrow: 1 },
  tab: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    height: size.controlSmall,
    paddingInline: space.lg,
    borderStyle: "none",
    borderRadius: radius.small,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    cursor: "default",
  },
  // One width for all while the longest fits, then each its own, close enough for chat info's six on a phone.
  tabWide: { flexGrow: 1, flexBasis: 0, minInlineSize: "max-content", paddingInline: space.xs },
  // Inside the edge: the strip scrolls, so it would cut a ring around the tab.
  tabRing: { outlineOffset: `calc(-1 * ${size.focusRingWidth})` },
  tabSelected: {
    backgroundColor: { default: color.control, ":hover": color.control },
    boxShadow: `0 0.5px 1px ${color.controlBorder}`,
    fontWeight: font.weightMedium,
  },
  panel: { minHeight: 0, borderRadius: radius.control },
})
