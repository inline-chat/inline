/**
 * Quick Search (Cmd/Ctrl+K): a modal palette in the top layer, near the top
 * of the window as on the Mac (`QuickSearchPopover.swift`: 510 wide, 56 below
 * the window's top, rows of the sidebar's height, 11 px section headings).
 * In the narrow layout it is a page of its own, with Cancel to leave it.
 *
 * Mount it once in the signed-in shell with the session's wiring; it renders
 * nothing visible until the model opens. Rows read only whether they are
 * active and keep their item while its content is the same, so a keystroke
 * updates only rows whose item changed and moving the highlight updates two
 * rows.
 */

import { attach, createModel } from "@inline/reactive/solid"
import { AvatarPhoto, Kbd, Progress, shownPhoto, sx, ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import type { AsyncSectionState, QuickSearchEmptyState, QuickSearchItem, QuickSearchSection } from "@inline/view/quick-search"
import * as stylex from "@stylexjs/stylex"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { QuickSearchPaletteController, type RowVisual, type Visual } from "./palette-controller"
import { sameItem, type TextSegment } from "./present"
import type { QuickSearchWiring } from "./wiring"

export type QuickSearchPaletteProps = {
  /** From `wireQuickSearch(session, options)`. */
  readonly quickSearch: QuickSearchWiring
  readonly placeholder?: string
}

export function QuickSearchPalette(props: QuickSearchPaletteProps) {
  // Keyed on the wiring: the controller and its parts belong to one.
  return (
    <Show when={props.quickSearch} keyed>
      {(quickSearch) => <Palette quickSearch={quickSearch} placeholder={props.placeholder} />}
    </Show>
  )
}

function Palette(props: QuickSearchPaletteProps) {
  const controller = createModel(() => new QuickSearchPaletteController({ quickSearch: props.quickSearch }))
  return (
    <dialog ref={attach(controller.dialog.content)} {...stylex.attrs(styles.dialog)}>
      <div ref={attach(controller.dialog.surface)} {...stylex.attrs(styles.surface)}>
        <div {...stylex.attrs(styles.header)}>
          <SearchIcon />
          {/* Not controlled: the controller's `input` part listens to input events and owns the value. */}
          <input
            ref={attach(controller.input)}
            type="text"
            dir="auto"
            aria-label="Search"
            placeholder={props.placeholder ?? (props.quickSearch.listsCommands.get() ? "Search chats, members, and messages" : "Search chats and messages")}
            enterkeyhint="go"
            {...stylex.attrs(styles.input)}
          />
          <button type="button" onClick={() => controller.model.close()} {...stylex.attrs(styles.cancel)}>
            Cancel
          </button>
        </div>
        <div aria-hidden="true" {...stylex.attrs(styles.divider)} />
        <Show when={controller.model.isOpen.get()} fallback={<div {...stylex.attrs(styles.scroller)} />}>
          <Results controller={controller} />
        </Show>
        <Footer mac={controller.quickSearch.platform === "mac"} />
      </div>
    </dialog>
  )
}

// ---------------------------------------------------------------------------
// Results

function Results(props: { controller: QuickSearchPaletteController }) {
  const model = () => props.controller.model
  const sections = () => model().sections.get()
  return (
    <div ref={attach(props.controller.scroller)} {...stylex.attrs(styles.scroller)}>
      <div ref={attach(props.controller.list)} {...stylex.attrs(styles.list)}>
        <For each={sections()} keyed={(section) => section.kind}>
          {(section) => <Section section={section()} controller={props.controller} />}
        </For>
      </div>
      <Status
        commands={props.controller.quickSearch.listsCommands.get()}
        empty={model().emptyState.get()}
        hasItems={sections().length > 0}
        messages={model().messagesState.get()}
        global={model().globalState.get()}
        allMessages={model().allMessagesState.get()}
        nothingFound={sections().every(({ items }) => items.every(({ kind }) => kind === "createThread"))}
      />
    </div>
  )
}

function Section(props: { section: QuickSearchSection; controller: QuickSearchPaletteController }) {
  const headingId = () => props.controller.sectionId(props.section.kind)
  return (
    <div role="presentation" {...stylex.attrs(styles.section)}>
      <div id={headingId()} aria-hidden="true" {...stylex.attrs(styles.heading)}>
        {props.section.title}
      </div>
      <div role="group" aria-labelledby={headingId()} {...stylex.attrs(styles.group)}>
        <For each={props.section.items} keyed={(item) => item.id}>
          {(item) => <Row item={item()} controller={props.controller} />}
        </For>
      </div>
    </div>
  )
}

type RowProps = { item: QuickSearchItem; controller: QuickSearchPaletteController }

function Row(props: RowProps) {
  // Local items are rebuilt per query: an item with the same content keeps the one the row shows.
  const item = createMemo(() => props.item, { equals: sameItem })
  const active = () => props.controller.isActive(item().id).get()
  const presentation = () => props.controller.present(item())
  return (
    <div
      id={props.controller.optionId(item().id)}
      role="option"
      aria-selected={active() ? "true" : "false"}
      aria-label={presentation().label}
      data-quick-search-id={item().id}
      {...sx(styles.row, active() && styles.rowActive)}
    >
      <RowIcon visual={presentation().visual} />
      <span {...stylex.attrs(styles.text)}>
        <span
          dir="auto"
          data-quick-search-part="title"
          {...sx(styles.title, item().kind === "message" && styles.messageTitle)}
        >
          <Segments segments={presentation().title} />
        </span>
        <Show when={presentation().secondary.length > 0}>
          <span dir="auto" data-quick-search-part="secondary" {...stylex.attrs(styles.secondary)}>
            <Segments segments={presentation().secondary} />
          </span>
        </Show>
      </span>
      <span {...stylex.attrs(styles.trailing)}>
        <Show when={presentation().shortcut}>
          {(shortcut) => (
            <span dir="ltr" {...stylex.attrs(styles.shortcut)}>
              <Kbd keys={shortcut()} />
            </span>
          )}
        </Show>
        <span {...stylex.attrs(styles.kind)}>{presentation().trailing}</span>
      </span>
    </div>
  )
}

/** Text split at the matcher's ranges, as text nodes; highlights are `<mark>`. */
function Segments(props: { segments: readonly TextSegment[] }) {
  return (
    <For each={props.segments} keyed={false}>
      {(segment) => (
        <Show when={segment().highlighted} fallback={segment().text}>
          <mark {...stylex.attrs(styles.mark)}>{segment().text}</mark>
        </Show>
      )}
    </For>
  )
}

function RowIcon(props: { visual: RowVisual }) {
  const as = <K extends RowVisual["kind"]>(kind: K) => (visual().kind === kind ? (visual() as Visual<K>) : undefined)
  const { photo, missing } = shownPhoto(() => (props.visual.kind === "photo" ? props.visual.url : undefined))
  // A photo that cannot be shown is the person's letter.
  const visual = (): RowVisual => (props.visual.kind === "photo" && !photo() ? props.visual.face : props.visual)
  return (
    <span aria-hidden="true" {...stylex.attrs(styles.icon)}>
      <Switch>
        <Match when={as("photo")}>
          {(visual) => (
            <span {...stylex.attrs(styles.avatar, styles.photo)}>
              <AvatarPhoto src={visual().url} transparent={visual().transparent} loading="lazy" onMissing={missing} />
            </span>
          )}
        </Match>
        <Match when={as("thread")}>
          {(visual) => <ThreadAvatar size={24} emoji={visual().emoji} reply={visual().reply} />}
        </Match>
        <Match when={as("letter")}>
          {(visual) => (
            <span
              {...sx(
                styles.avatar,
                styles.circle,
                styles.letter,
                dynamic.avatarColors(visual().colors.gradientTop, visual().colors.background, visual().colors.border),
              )}
            >
              {visual().letter}
            </span>
          )}
        </Match>
        <Match when={as("space")}>
          {(visual) => <span {...stylex.attrs(styles.avatar, styles.space)}>{visual().letter}</span>}
        </Match>
        <Match when={as("command")}>
          <span {...stylex.attrs(styles.avatar, styles.circle, styles.glyph)}>
            <CommandGlyph />
          </span>
        </Match>
        <Match when={as("create")}>
          <span {...stylex.attrs(styles.avatar, styles.circle, styles.glyph)}>
            <PlusGlyph />
          </span>
        </Match>
      </Switch>
    </span>
  )
}

// ---------------------------------------------------------------------------
// Empty, loading and error states

type StatusProps = {
  commands: boolean
  empty: QuickSearchEmptyState
  hasItems: boolean
  messages: AsyncSectionState
  global: AsyncSectionState
  allMessages: AsyncSectionState
  /** No rows, or only the one that makes a thread of the query. */
  nothingFound: boolean
}

function Status(props: StatusProps) {
  // Below everything shown, so it never moves a row that is already there.
  const pending = () => [props.messages, props.global, props.allMessages].some(({ status }) => status === "pending")
  const errors = createMemo(() => {
    const errors: string[] = []
    // Not under messages: the server's are there.
    if (props.messages.status === "error" && props.allMessages.status !== "done") errors.push("Messages failed to load")
    if (props.global.status === "error") errors.push("Global search failed to load")
    return errors
  })
  const emptyText = () => {
    if (props.empty === "error") return "Failed to load"
    if (props.empty === "blank") return props.commands ? "Type to search chats, people and commands" : "Type to search chats and people"
    return "No results"
  }
  // Older messages can be on the server only, and the server knows no beginnings of words.
  const noteText = () => {
    if (!props.hasItems && props.empty !== "noResults") return undefined
    if (props.allMessages.status === "done") return props.nothingFound ? "Messages not on this device are found by whole words only" : undefined
    return props.messages.status === "done" ? "Only messages on this device were searched" : undefined
  }
  const note = () => (
    <Show when={noteText()}>
      {(text) => <div {...sx(styles.statusNote, props.hasItems && styles.statusNoteUnder)}>{text()}</div>}
    </Show>
  )
  return (
    <Switch>
      <Match when={!props.hasItems && props.empty === "loading"}>
        <Searching />
      </Match>
      <Match when={!props.hasItems}>
        <div role="status">
          <div {...stylex.attrs(styles.statusRow)}>{emptyText()}</div>
          {note()}
        </div>
      </Match>
      <Match when={props.hasItems}>
        <For each={errors()}>
          {(text) => (
            <div role="status" {...stylex.attrs(styles.statusRow)}>
              {text}
            </div>
          )}
        </For>
        <Show when={pending()} fallback={note()}>
          <Searching />
        </Show>
      </Match>
    </Switch>
  )
}

function Searching() {
  return (
    <div {...stylex.attrs(styles.statusRow, styles.searching)}>
      <Progress variant="spinner" label="Searching" />
      <span>Searching…</span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Footer

function Footer(props: { mac: boolean }) {
  const mod = () => (props.mac ? "⌘" : "Ctrl")
  const enter = () => (props.mac ? "↩" : "Enter")
  return (
    <div aria-hidden="true" {...stylex.attrs(styles.footer)}>
      <Hint keys={[enter()]} label="Open" />
      <Hint keys={[mod(), enter()]} label="Other pane" />
      <Hint keys={["↑", "↓"]} label="Move" />
      <Hint keys={[props.mac ? "⇥" : "Tab"]} label="Sections" />
      <Hint keys={[props.mac ? "esc" : "Esc"]} label="Close" />
    </div>
  )
}

function Hint(props: { keys: readonly string[]; label: string }) {
  return (
    <span {...stylex.attrs(styles.hint)}>
      <span dir="ltr">
        <Kbd keys={props.keys} />
      </span>
      {props.label}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Glyphs

function SearchIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" {...stylex.attrs(styles.searchIcon)}>
      <circle cx="7" cy="7" r="4.75" fill="none" stroke="currentColor" stroke-width="1.5" />
      <path d="M10.5 10.5 14 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  )
}

function CommandGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M5.5 5.5h5v5h-5zM5.5 5.5V4a1.5 1.5 0 1 0-1.5 1.5h1.5Zm5 0V4a1.5 1.5 0 1 1 1.5 1.5h-1.5Zm0 5V12a1.5 1.5 0 1 0 1.5-1.5h-1.5Zm-5 0V12A1.5 1.5 0 1 1 4 10.5h1.5Z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linejoin="round"
      />
    </svg>
  )
}

function PlusGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// Styles

const TOP_INSET = "min(56px, 8vh)"
/** The narrow layout (`NARROW_WIDTH`). */
const NARROW = "@media (max-width: 700px)"
const TOUCH = "@media (pointer: coarse)"

const styles = stylex.create({
  dialog: {
    // Modal <dialog> is fixed and centered by the UA; pin it near the top instead.
    marginBlockStart: { default: `calc(${TOP_INSET} + ${covered.top})`, [NARROW]: 0 },
    marginBlockEnd: "auto",
    marginInline: "auto",
    // `--quick-search-viewport-width` lets the lab try window widths; unset in the app.
    inlineSize: { default: "min(510px, calc(var(--quick-search-viewport-width, 100vw) - 32px))", [NARROW]: "100%" },
    maxInlineSize: "none",
    maxHeight: "none",
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: color.label,
    overflow: "visible",
    outline: "none",
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
    "::backdrop": { backgroundColor: "transparent" },
  },
  surface: {
    display: "flex",
    flexDirection: "column",
    boxSizing: "border-box",
    height: {
      default: `min(400px, calc(100vh - ${TOP_INSET} - 16px - ${covered.keyboard} - ${covered.bottom}))`,
      [NARROW]: `calc(100dvh - ${covered.keyboard})`,
    },
    paddingBlockStart: { default: 0, [NARROW]: covered.top },
    paddingLeft: { default: 0, [NARROW]: covered.left },
    paddingRight: { default: 0, [NARROW]: covered.right },
    minHeight: "160px",
    overflow: "hidden",
    backgroundColor: { default: color.popoverBackground, [NARROW]: color.windowBackground },
    backdropFilter: { default: "blur(24px) saturate(1.6)", [NARROW]: "none" },
    borderRadius: { default: radius.dialog, [NARROW]: 0 },
    boxShadow: { default: shadow.dialog, [NARROW]: "none" },
    borderWidth: { default: 0, "@media (prefers-contrast: more)": "1px", "@media (forced-colors: active)": "1px" },
    borderStyle: "solid",
    borderColor: { default: "transparent", "@media (prefers-contrast: more)": color.layerBorder, "@media (forced-colors: active)": "CanvasText" },
    // No entrance: the palette is typed into at once, and the Mac's appears at once.
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    flexShrink: 0,
    height: "48px",
    paddingInline: space.xl,
    boxSizing: "border-box",
  },
  searchIcon: { flexShrink: 0, color: color.secondaryLabel },
  input: {
    flexGrow: 1,
    minWidth: 0,
    height: "36px",
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: color.label,
    fontFamily: "inherit",
    fontSize: font.sizeTitle3,
    fontWeight: font.weightMedium,
    outline: "none",
    "::placeholder": { color: color.secondaryLabel },
  },
  cancel: {
    display: { default: "none", [NARROW]: "inline-flex" },
    alignItems: "center",
    flexShrink: 0,
    minBlockSize: size.control,
    paddingInline: space.sm,
    marginInlineEnd: `calc(-1 * ${space.sm})`,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: "transparent",
    color: color.accent,
    fontFamily: "inherit",
    fontSize: font.sizeTitle3,
    cursor: "default",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
  },
  divider: {
    flexShrink: 0,
    height: "1px",
    backgroundColor: color.separator,
  },
  scroller: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    overscrollBehavior: "contain",
    paddingBlock: "10px",
    paddingBlockEnd: { default: "10px", [NARROW]: `calc(10px + ${covered.bottom})` },
    paddingInline: "10px",
    boxSizing: "border-box",
    scrollbarWidth: "thin",
    scrollbarColor: `${color.tertiaryLabel} transparent`,
  },
  list: { display: "flex", flexDirection: "column", gap: space.md, outline: "none" },
  section: { display: "flex", flexDirection: "column" },
  heading: {
    display: "flex",
    alignItems: "center",
    height: "22px",
    paddingInline: space.xs,
    fontSize: font.sizeSubheadline,
    fontWeight: font.weightSemibold,
    color: color.secondaryLabel,
    userSelect: "none",
  },
  group: { display: "flex", flexDirection: "column", gap: "1px" },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    height: size.sidebarItem,
    flexShrink: 0,
    paddingInline: space.xs,
    boxSizing: "border-box",
    borderRadius: radius.sidebarItem,
    cursor: "default",
    userSelect: "none",
    outlineOffset: "-2px",
  },
  rowActive: {
    backgroundColor: color.controlPressed,
    outlineWidth: { default: 0, "@media (forced-colors: active)": "2px" },
    outlineStyle: "solid",
    outlineColor: { default: "transparent", "@media (forced-colors: active)": "Highlight" },
  },
  icon: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    width: "28px",
    height: "28px",
  },
  avatar: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    overflow: "hidden",
    boxSizing: "border-box",
  },
  circle: { borderRadius: radius.pill },
  // The photo draws its own shape.
  photo: { overflow: "visible" },
  // The letter is 0.55 of the circle (Mac `InitialsCircle`).
  letter: { color: "#ffffff", fontSize: "13.2px", lineHeight: "24px", forcedColorAdjust: "none" },
  // A space's square (Mac `SpaceAvatar`): a third of its size as the radius, never a person's colors.
  space: {
    borderRadius: "8px",
    color: color.secondaryLabel,
    backgroundColor: color.spaceIcon,
    fontSize: "13.2px",
    fontWeight: font.weightSemibold,
    lineHeight: "24px",
  },
  glyph: { color: color.secondaryLabel, backgroundColor: color.controlHover },
  text: {
    display: "flex",
    alignItems: "baseline",
    gap: "6px",
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
  },
  title: {
    flexShrink: 0,
    maxInlineSize: "100%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: color.label,
  },
  // A message hit's chat title keeps its own width up to a share of the
  // column and never shrinks below it; the snippet takes the rest. Shrinking
  // both by content width let a long snippet squeeze the title to a few
  // letters. Same numbers as `messageTitleMaxWidth` in present.ts.
  messageTitle: { flexShrink: 0, maxInlineSize: "clamp(min(7em, 50%), 40%, 16em)" },
  secondary: {
    flexGrow: 1,
    flexShrink: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    // Next to the title in either script, as in the sidebar.
    textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"),
    color: color.secondaryLabel,
  },
  mark: {
    backgroundColor: "transparent",
    color: "inherit",
    fontWeight: font.weightSemibold,
    textDecorationLine: { default: "none", "@media (forced-colors: active)": "underline" },
  },
  trailing: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.md,
    flexShrink: 0,
    marginInlineStart: "auto",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
    whiteSpace: "nowrap",
  },
  shortcut: { display: { default: "inline-flex", [TOUCH]: "none" } },
  kind: { fontVariantNumeric: "tabular-nums" },
  statusRow: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    height: size.sidebarItem,
    paddingInline: space.xs,
    color: color.secondaryLabel,
    fontWeight: font.weightMedium,
    opacity: 0.8,
  },
  searching: { opacity: 0.9 },
  // Under the last row, as far as one section is from the next.
  statusNoteUnder: { paddingBlock: space.md },
  statusNote: { paddingInline: space.xs, color: color.secondaryLabel, fontSize: font.sizeSubheadline },
  footer: {
    // They are all about keys.
    display: { default: "flex", [TOUCH]: "none" },
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: space.lg,
    rowGap: space.xxs,
    flexShrink: 0,
    minHeight: "30px",
    paddingInline: space.xl,
    paddingBlock: space.xs,
    boxSizing: "border-box",
    borderBlockStartWidth: "1px",
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
    color: color.secondaryLabel,
    fontSize: font.sizeSubheadline,
    userSelect: "none",
  },
  hint: { display: "inline-flex", alignItems: "center", gap: space.xs },
})

const dynamic = stylex.create({
  avatarColors: (top: string, bottom: string, border: string) => ({
    backgroundImage: `linear-gradient(to bottom, ${top}, ${bottom})`,
    boxShadow: `inset 0 0 0 0.5px ${border}`,
  }),
})
