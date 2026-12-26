/**
 * The message list: one scroll container holding a bounded window of real
 * rows in normal document flow. All scroll logic is the timeline
 * controller's (`@inline/timeline`); `TimelineSurface` binds it to the
 * elements rendered here. This file only renders. See README.md.
 *
 * - The list reads keys; each row reads its own item, so a change to one
 *   row's content updates that row in place (no component runs), and
 *   appending or prepending creates only the new rows.
 * - Nothing here writes the scroll offset or measures layout.
 */

import { signal } from "@inline/reactive"
import { attach, Contained } from "@inline/reactive/solid"
import { countRender } from "@inline/reactive/solid/testing"
import type { ItemKey, TimelineItem } from "@inline/timeline"
import { Badge, Button, ChevronDownIcon, IconButton, Progress, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { Dynamic, type JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { children, For, Match, Show, Switch, type Accessor } from "solid-js"
import type { NewerEdge as NewerEdgeState, OlderEdge as OlderEdgeState } from "./chrome"
import { formatLatestCount, latestButtonLabel } from "./format"
import type { TimelineSurface } from "./surface"

/**
 * Renders one row, once, when the row is created. `item` is the row's
 * current item: read it inside JSX (or pass `item()` down as a prop there),
 * so a new item for the same key (an edit, a reaction, a group edge) updates
 * the row in place. An item's kind never changes for its key.
 */
export type RenderTimelineItem = (item: Accessor<TimelineItem>) => JSX.Element

export type TimelineViewProps = {
  surface: TimelineSurface
  /**
   * Renders one item (message, day separator, unread line). Keep its
   * identity (module level, or one per chat): a new function creates every
   * row's content again. A message row should read its own data by ID and must have no
   * vertical margins (spacing goes inside the row).
   */
  renderItem: RenderTimelineItem
  /** Accessible name of the list. */
  label?: string
  /** Shown when the chat has no messages. */
  empty?: JSX.Element
  /** Ask again for a page that never came ("Try Again"): the first one (`latest`), or the one at an end. */
  onRetry?: (range: "latest" | "older" | "newer") => void
  /** Floating buttons stacked above jump-to-latest (the chat's unread mentions and reactions). */
  floating?: JSX.Element
  /**
   * The floating day header (`sticky.tsx`): renders the day of `section`, a
   * day row or the top message. Without it no header floats; avatars marked
   * as pins stay in sight either way.
   */
  stickyHeader?: (section: Accessor<TimelineItem>) => JSX.Element
  /** Keep the messages in a centered column (`CHAT_COLUMN_WIDTH`) when the list is wider (Mac "Centered Chats"). */
  centered?: boolean
  style?: stylex.StyleXStyles
}

export function TimelineView(props: TimelineViewProps) {
  countRender("timeline:view")
  loadSticky()
  // Resolved once: reading `props.floating` again would create its elements again.
  const floating = children(() => props.floating)
  return (
    <div ref={attach(props.surface.root)} {...stylex.attrs(styles.root, props.centered ? styles.centered : null, props.style)}>
      <TimelineScroller surface={props.surface} renderItem={props.renderItem} label={props.label ?? "Messages"} onRetry={props.onRetry} />
      <Show when={stickyModule.get()}>
        {(sticky) => <Dynamic component={sticky().StickyLayer} surface={props.surface} render={props.stickyHeader} />}
      </Show>
      <TimelineStatus surface={props.surface} empty={props.empty} onRetry={props.onRetry} />
      <LatestButton surface={props.surface} />
      <Show when={floating()}>
        <div {...stylex.attrs(styles.floating)}>{floating()}</div>
      </Show>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Scroll container and rows

function TimelineScroller(props: {
  surface: TimelineSurface
  renderItem: RenderTimelineItem
  label: string
  onRetry: TimelineViewProps["onRetry"]
}) {
  countRender("timeline:scroller")
  const hidden = () => props.surface.controller.hidden.get()
  return (
    <div
      ref={attach(props.surface.container)}
      // Focusable, so the browser's own keyboard scrolling (Page Up/Down, Home/End, arrows, Space)
      // applies to it and its keydown reaches the DOM host, which reports it to the controller as user input.
      tabindex={0}
      role="region"
      aria-label={props.label}
      aria-busy={hidden() ? "true" : undefined}
      data-timeline-scroller=""
      {...sx(styles.scroller, hidden() ? styles.hidden : styles.revealed)}
    >
      {/* data-timeline-content is CONTENT_ATTRIBUTE: the DOM host's rows are this element's keyed children. */}
      <div data-timeline-content="" {...stylex.attrs(styles.content)}>
        <OlderEdge surface={props.surface} onRetry={props.onRetry} />
        <TimelineRows surface={props.surface} renderItem={props.renderItem} />
        <NewerEdge surface={props.surface} onRetry={props.onRetry} />
      </div>
    </div>
  )
}

/**
 * The sticky chrome (`sticky.tsx`) loads with the first list, after the
 * first paint: nothing in the first frame needs it, and the entry bundle has
 * no room for it. One load for the page; a failed load leaves lists without it.
 */
const stickyModule = signal<typeof import("./sticky") | null>(null)
let stickyRequested = false
const loadSticky = () => {
  if (stickyRequested) return
  stickyRequested = true
  void import("./sticky").then(
    (module) => stickyModule.set(module),
    () => {},
  )
}

function TimelineRows(props: { surface: TimelineSurface; renderItem: RenderTimelineItem }) {
  countRender("timeline:list")
  return <For each={props.surface.keys.get()}>{(key) => <TimelineRow surface={props.surface} itemKey={key} renderItem={props.renderItem} />}</For>
}

function TimelineRow(props: { surface: TimelineSurface; itemKey: ItemKey; renderItem: RenderTimelineItem }) {
  countRender("timeline:row")
  const item = () => props.surface.item(props.itemKey).get()
  const flash = () => props.surface.flash(props.itemKey).get()
  return (
    <div data-timeline-key={props.itemKey} {...stylex.attrs(styles.row)}>
      {/* Keyed by the flash number, so each flash restarts the animation. Behind the content, outside layout. */}
      <Show when={flash() || undefined} keyed>
        {(_flash) => <span aria-hidden="true" data-timeline-flash="" {...stylex.attrs(styles.flash)} />}
      </Show>
      {/* One message that cannot be drawn keeps its place and says so; the rest of the app goes on. An edit tries it again. */}
      <Contained retryOn={item()} fallback={<p {...stylex.attrs(styles.broken)}>This message can't be shown.</p>}>
        {/* Keyed by the function: a new `renderItem` creates the row's content again (the row's element stays). */}
        <Show when={props.renderItem} keyed>
          {(renderItem) => <Show when={item()}>{(current) => renderItem(current)}</Show>}
        </Show>
      </Contained>
    </div>
  )
}

type EdgeProps = { surface: TimelineSurface; onRetry: TimelineViewProps["onRetry"] }

/** Fixed-height reserve above the first row; its height never changes (see chrome.ts). */
function OlderEdge(props: EdgeProps) {
  const state = () => props.surface.olderEdge.get()
  return <EdgeReserve state={state()} range="older" onRetry={props.onRetry} />
}

/** Fixed-height placeholder below the last row while the rendered rows stop short of the live end. */
function NewerEdge(props: EdgeProps) {
  const state = () => props.surface.newerEdge.get()
  return (
    <Show when={state() !== "none"}>
      <EdgeReserve state={state()} range="newer" onRetry={props.onRetry} />
    </Show>
  )
}

/** One end's reserve: empty, a spinner while its page is on the way, or the way to ask again when it never came. */
function EdgeReserve(props: { state: OlderEdgeState | NewerEdgeState; range: "older" | "newer"; onRetry: TimelineViewProps["onRetry"] }) {
  const says = () => props.state === "loading" || props.state === "failed"
  return (
    <div aria-hidden={says() ? "false" : "true"} {...stylex.attrs(styles.edge)}>
      <Switch>
        <Match when={props.state === "loading"}>
          <Progress variant="spinner" label={`Loading ${props.range} messages`} />
        </Match>
        <Match when={props.state === "failed"}>
          <span role="status" {...stylex.attrs(styles.emptyText)}>{`Couldn't load ${props.range} messages`}</span>
          <Button size="small" variant="plain" onMouseDown={keepFocus} onClick={() => props.onRetry?.(props.range)}>
            Try Again
          </Button>
        </Match>
      </Switch>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Chrome

/**
 * What shows instead of rows: a spinner over a hidden list (after the
 * controller's delay) or an empty one (after the style's), a refused first
 * page, or the empty state. Overlays: no layout.
 */
function TimelineStatus(props: { surface: TimelineSurface; empty: JSX.Element | undefined; onRetry: TimelineViewProps["onRetry"] }) {
  return (
    <Switch>
      <Match when={props.surface.controller.spinner.get()}>
        <div {...stylex.attrs(styles.overlay)}>
          <Progress variant="spinner" label="Loading messages" />
        </div>
      </Match>
      <Match when={props.surface.loadingFirst.get()}>
        <div {...stylex.attrs(styles.overlay, styles.late)}>
          <Progress variant="spinner" label="Loading messages" />
        </div>
      </Match>
      <Match when={props.surface.failed.get()}>
        <div role="status" {...stylex.attrs(styles.overlay, styles.failed)}>
          <p {...stylex.attrs(styles.emptyText)}>Couldn't load messages</p>
          <Show when={props.onRetry}>
            <span {...stylex.attrs(styles.retry)}>
              <Button onClick={() => props.onRetry?.("latest")}>Try Again</Button>
            </span>
          </Show>
        </div>
      </Match>
      <Match when={props.surface.empty.get()}>
        <div {...stylex.attrs(styles.overlay)}>{props.empty ?? <p {...stylex.attrs(styles.emptyText)}>No messages yet</p>}</div>
      </Match>
    </Switch>
  )
}

/** Clicking the button leaves keyboard focus where it was (the composer, usually), as on the Mac. */
const keepFocus = (event: MouseEvent) => event.preventDefault()

/**
 * "Jump to latest" (first back to a reply the reader jumped from), placed like the Mac's: a 34 px circle centered 32 px from
 * the trailing edge, 10 px above the bottom inset. Always mounted and
 * absolutely positioned, so showing it shifts nothing.
 */
function LatestButton(props: { surface: TimelineSurface }) {
  const state = () => props.surface.controller.latestButton.get()
  return (
    <div inert={!state().visible} {...sx(styles.latest, state().visible ? styles.latestShown : styles.latestHidden)}>
      <IconButton
        label={latestButtonLabel(state().count)}
        icon={<ChevronDownIcon size={15} />}
        size="large"
        onMouseDown={keepFocus}
        onClick={(event) => {
          // Reached by keyboard: it hides on the way down, so the list takes the focus it has.
          if (event.currentTarget.matches(":focus")) props.surface.focus()
          props.surface.controller.jumpDown()
        }}
        style={styles.latestButton}
      />
      <Show when={state().count > 0}>
        <span aria-hidden="true" {...stylex.attrs(styles.latestBadge)}>
          <Badge tone="accent">{formatLatestCount(state().count)}</Badge>
        </span>
      </Show>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Styles

/**
 * Mac `MessageTableRow.highlight`: 0.2 s to a 20% gray, held 0.4 s, 0.25 s
 * back (850 ms, `FLASH_MS` in surface.ts).
 */
const flashIn = stylex.keyframes({
  "0%": { opacity: 0 },
  "23.5%": { opacity: 1 },
  "70.6%": { opacity: 1 },
  "100%": { opacity: 0 },
})

/** Reduced motion: the same tint for the same time, appearing and leaving without a fade. */
const flashStatic = stylex.keyframes({
  "0%": { opacity: 1 },
  "99.9%": { opacity: 1 },
  "100%": { opacity: 0 },
})

const appear = stylex.keyframes({ from: { opacity: 0 }, to: { opacity: 1 } })

/** Mac `ChatLayoutMetrics.maximumWidth`: the messages' column, which the composer under them shares. */
const CHAT_COLUMN_WIDTH = "850px"

const styles = stylex.create({
  // The space beside the column. Each use resolves the percentage against its own containing block, all as wide as the list.
  centered: { "--timeline-column-inset": `max(0px, (100% - ${CHAT_COLUMN_WIDTH}) / 2)` },
  root: {
    position: "relative",
    isolation: "isolate",
    overflow: "hidden",
    // What a row shows beside its bubble goes by the list's width (`message/RowActions.tsx`).
    containerType: "inline-size",
    minWidth: 0,
    minHeight: 0,
    blockSize: "100%",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  scroller: {
    position: "absolute",
    inset: 0,
    overflowX: "hidden",
    overflowY: "auto",
    // The controller is the one owner of scroll correction; the browser's anchoring would fight it.
    overflowAnchor: "none",
    overscrollBehavior: "contain",
    scrollbarWidth: "thin",
    scrollbarColor: `${color.tertiaryLabel} transparent`,
    // The message area is the window's main region: a ring around all of it reads as an error. Rows and buttons keep theirs.
    outline: { default: "none", "@media (forced-colors: active)": { default: "none", ":focus-visible": "2px solid Highlight" } },
    outlineOffset: "-2px",
  },
  hidden: {
    // Laid out (the controller places rows while hidden), not painted.
    visibility: "hidden",
    opacity: 0,
  },
  revealed: {
    visibility: "visible",
    opacity: 1,
  },
  content: {
    display: "flex",
    flexDirection: "column",
    // A short chat sits at the bottom, by the composer.
    justifyContent: "flex-end",
    boxSizing: "border-box",
    minBlockSize: "100%",
    // Mac `messageListBottomInset` (10) plus whatever overlays the bottom (the composer).
    paddingBlockEnd: `calc(10px + var(--timeline-inset-bottom, 0px))`,
    paddingInline: "var(--timeline-column-inset, 0px)",
  },
  row: {
    position: "relative",
    // Contains the row's own margins, so the row's box is its full height (the host contract: no vertical margins).
    display: "flow-root",
    flexShrink: 0,
    isolation: "isolate",
  },
  // Quiet, and in line with the text of a message beside an avatar.
  broken: {
    margin: 0,
    paddingBlock: space.xs,
    paddingInlineStart: 64,
    color: color.secondaryLabel,
  },
  flash: {
    position: "absolute",
    inset: 0,
    zIndex: -1,
    pointerEvents: "none",
    backgroundColor: `color-mix(in srgb, ${color.gray} 20%, transparent)`,
    opacity: 0,
    animationName: { default: flashIn, "@media (prefers-reduced-motion: reduce)": flashStatic },
    animationDuration: "850ms",
    animationTimingFunction: { default: "ease-in-out", "@media (prefers-reduced-motion: reduce)": "step-end" },
    animationFillMode: "both",
  },
  edge: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    flexShrink: 0,
    blockSize: "40px",
    overflow: "hidden",
    contain: "strict",
  },
  overlay: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingBlockStart: "var(--timeline-inset-top, 0px)",
    paddingBlockEnd: "var(--timeline-inset-bottom, 0px)",
    pointerEvents: "none",
  },
  // A page that arrives quickly shows no spinner at all (the controller's own wait is `UNREAD_SPINNER_DELAY_MS`).
  late: {
    animationName: appear,
    animationDuration: "150ms",
    animationDelay: "250ms",
    animationFillMode: "backwards",
  },
  failed: { flexDirection: "column", gap: space.md },
  retry: { pointerEvents: "auto" },
  emptyText: {
    margin: 0,
    color: color.secondaryLabel,
    fontSize: font.sizeBody,
  },
  latest: {
    position: "absolute",
    zIndex: 1,
    // Mac: centered `leadingControlCenterX` (32) from the trailing edge, `messageListBottomInset` (10) above compose.
    insetInlineEnd: `calc(32px - ${size.controlLarge} / 2 + var(--timeline-column-inset, 0px))`,
    insetBlockEnd: "calc(10px + var(--timeline-inset-bottom, 0px))",
    transformOrigin: "bottom center",
    transitionProperty: "opacity, transform",
    transitionDuration: motion.durationSlow,
    transitionTimingFunction: motion.easeSpring,
  },
  // Above jump-to-latest, on its axis (Mac `ActivityJumpButton`).
  floating: {
    position: "absolute",
    zIndex: 1,
    insetInlineEnd: `calc(32px - ${size.controlLarge} / 2 + var(--timeline-column-inset, 0px))`,
    insetBlockEnd: `calc(10px + var(--timeline-inset-bottom, 0px) + ${size.controlLarge} + ${space.md})`,
    display: "flex",
    flexDirection: "column-reverse",
    gap: space.md,
  },
  latestShown: {
    opacity: 1,
    transform: "none",
  },
  latestHidden: {
    opacity: 0,
    // Mac `hiddenScale` 0.8 and `hiddenOffset` 6; plain fade under reduced motion (durations are 0 there).
    transform: { default: "translateY(6px) scale(0.8)", "@media (prefers-reduced-motion: reduce)": "none" },
    pointerEvents: "none",
  },
  latestButton: {
    borderRadius: radius.pill,
    backgroundColor: { default: color.popoverBackground, ":hover": color.popoverBackground },
    boxShadow: shadow.control,
    backdropFilter: "blur(20px) saturate(1.6)",
    color: color.label,
  },
  latestBadge: {
    position: "absolute",
    insetBlockStart: `calc(-1 * ${space.sm})`,
    insetInlineEnd: `calc(-1 * ${space.xs})`,
    pointerEvents: "none",
  },
})
