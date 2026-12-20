/**
 * Find in chat: the bar over the top of a chat pane, as on the Mac
 * (`InChatSearchBar.swift`): a 36 px capsule with the field, the count
 * ("3 of 128"), next and previous, a toggle between the previews and the
 * chat, and close; under it, the previews of every match (sender, time and
 * a snippet with the matched ranges highlighted), newest first.
 *
 * It overlays the message list (absolutely positioned in the pane's
 * message area, which must be `position: relative`) and never changes the
 * timeline's insets, so opening and closing it move nothing in the chat.
 *
 * Render it inside the chat pane's message area; it renders nothing while
 * the model is closed. Rows read only whether they are current, so moving
 * through matches updates two rows.
 */

import type { MessageID } from "@inline/ids"
import { attach, createModel } from "@inline/reactive/solid"
import { countRender } from "@inline/reactive/solid/testing"
import { Avatar, Button, IconButton, Progress, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { layer } from "@inline/ui/tokens/layer.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { Platform } from "@inline/view"
import * as stylex from "@stylexjs/stylex"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { findShortcuts } from "./commands"
import { FindBarController, type FindBarControllerOptions } from "./find-bar-controller"
import type { FindHit, FindInChatModel } from "./find-model"
import { ariaShortcut, listHeight, shortcutHint } from "./present"

export type FindBarProps = {
  /** The chat pane's `FindInChatModel`. */
  readonly model: FindInChatModel
  readonly platform: Platform
  /** The sender of a match, for its preview (see `FindBarControllerOptions.sender`). */
  readonly sender?: FindBarControllerOptions["sender"]
  /** Wall clock in milliseconds. */
  readonly now?: () => number
  readonly placeholder?: string
}

export function FindBar(props: FindBarProps) {
  countRender("find:bar")
  // Keyed on the model: the bar's controller is built for one model.
  return (
    <Show when={props.model.isOpen.get() ? props.model : undefined} keyed>
      {(model) => <OpenFindBar {...props} model={model} />}
    </Show>
  )
}

function OpenFindBar(props: FindBarProps) {
  // Built once per open: `FindBar` keys this on the model; the other options are read once, as before.
  const controller = createModel(
    () =>
      new FindBarController({
        model: props.model,
        platform: props.platform,
        ...(props.sender ? { sender: props.sender } : {}),
        ...(props.now ? { now: props.now } : {}),
      }),
  )
  const model = controller.model
  return (
    <div {...stylex.attrs(styles.overlay)} data-find-bar="">
      <div
        role="search"
        aria-label="Find in chat"
        onKeyDown={(event) =>
          // The controller reads composition through `nativeEvent` (its React-era shape); a Solid event is the native one.
          controller.barKeyDown({
            key: event.key,
            defaultPrevented: event.defaultPrevented,
            nativeEvent: event,
            preventDefault: () => event.preventDefault(),
          })
        }
        {...stylex.attrs(styles.bar)}
      >
        <Field controller={controller} placeholder={props.placeholder ?? "Search in Chat"} />
        <Show when={model.showsResults.get() && model.state.get() !== "idle"}>
          <Panel controller={controller} />
        </Show>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// The field row

function Field(props: { controller: FindBarController; placeholder: string }) {
  countRender("find:field")
  const model = () => props.controller.model
  const showsResults = () => model().showsResults.get()
  const nextHint = () => shortcutHint(findShortcuts.findNext, props.controller.platform)
  const previousHint = () => shortcutHint(findShortcuts.findPrevious, props.controller.platform)
  return (
    <div {...stylex.attrs(styles.field)}>
      <SearchGlyph />
      {/* Not controlled: the controller's `input` part listens to input events and owns the value. */}
      <input
        ref={attach(props.controller.input)}
        type="text"
        dir="auto"
        aria-label="Search in chat"
        placeholder={props.placeholder}
        enterkeyhint="search"
        {...stylex.attrs(styles.input)}
      />
      <Show when={model().state.get() === "searching"}>
        <Progress variant="spinner" label="Searching" />
      </Show>
      <span role="status" aria-live="polite" {...stylex.attrs(styles.counter)}>
        {model().counterText.get() ?? ""}
      </span>
      <span {...stylex.attrs(styles.buttons)}>
        <IconButton
          size="small"
          label={nextHint() ? `Next Match (${nextHint()})` : "Next Match"}
          aria-keyshortcuts={ariaShortcut(findShortcuts.findNext, props.controller.platform)}
          icon={<ChevronUpGlyph />}
          disabled={!model().canGoOlder.get()}
          onPointerDown={keepFocus}
          onClick={() => model().next()}
        />
        <IconButton
          size="small"
          label={previousHint() ? `Previous Match (${previousHint()})` : "Previous Match"}
          aria-keyshortcuts={ariaShortcut(findShortcuts.findPrevious, props.controller.platform)}
          icon={<ChevronDownGlyph />}
          disabled={!model().canGoNewer.get()}
          onPointerDown={keepFocus}
          onClick={() => model().previous()}
        />
        <IconButton
          size="small"
          label={showsResults() ? "Show in Chat" : "Show as List"}
          icon={showsResults() ? <BubbleGlyph /> : <ListGlyph />}
          disabled={model().query.get().length === 0}
          onPointerDown={keepFocus}
          onClick={() => model().toggleResults()}
        />
        <IconButton size="small" label="Close Search (Esc)" icon={<CloseGlyph />} onClick={() => model().close()} />
      </span>
    </div>
  )
}

/** Pressing a bar button keeps focus in the field, as on the Mac. */
const keepFocus = (event: { preventDefault(): void; button: number }) => {
  if (event.button === 0) event.preventDefault()
}

// ---------------------------------------------------------------------------
// The previews panel

function Panel(props: { controller: FindBarController }) {
  countRender("find:panel")
  const model = () => props.controller.model
  const hits = () => model().hits.get()
  const footer = () => model().loadingMore.get() || model().pagingFailed.get() || !model().indexComplete.get()
  return (
    <Show
      when={hits().length > 0}
      fallback={
        <div {...stylex.attrs(styles.panel, styles.panelEmpty)}>
          <EmptyState state={model().state.get()} onRetry={() => model().retry()} />
        </div>
      }
    >
      <div {...stylex.attrs(styles.panel)}>
        <Rows controller={props.controller} hits={hits()} stale={model().stale.get()} height={listHeight(hits().length, footer())} />
        <Show when={footer()}>
          <div {...stylex.attrs(styles.footer)}>
            <Switch fallback={<span>Still indexing messages on this device; older matches may be missing.</span>}>
              <Match when={model().loadingMore.get()}>
                <Progress variant="spinner" label="Searching older messages" />
                <span>Searching older messages…</span>
              </Match>
              <Match when={model().pagingFailed.get()}>
                <span>Couldn’t load older matches.</span>
                <Button size="small" variant="plain" onPointerDown={keepFocus} onClick={() => model().retry()}>
                  Retry
                </Button>
              </Match>
            </Switch>
          </div>
        </Show>
      </div>
    </Show>
  )
}

function EmptyState(props: { state: string; onRetry: () => void }) {
  return (
    <Switch fallback={<span>No messages found</span>}>
      <Match when={props.state === "searching"}>
        <Progress variant="spinner" label="Searching" />
      </Match>
      <Match when={props.state === "error"}>
        <span>Couldn’t search messages.</span>
        <Button size="small" variant="plain" onPointerDown={keepFocus} onClick={() => props.onRetry()}>
          Retry
        </Button>
      </Match>
      <Match when={props.state === "indexIncomplete"}>
        <span>No messages found yet. Still indexing messages on this device…</span>
      </Match>
    </Switch>
  )
}

function Rows(props: { controller: FindBarController; hits: readonly FindHit[]; stale: boolean; height: number }) {
  countRender("find:rows")
  const range = () => props.controller.window.get()
  const setSize = () => (props.controller.model.hasOlder.get() ? -1 : props.hits.length)
  // The hits in the window, with their places in the whole list.
  const visible = createMemo(() => {
    const { start, end } = range()
    const rows: { readonly hit: FindHit; readonly index: number }[] = []
    for (let index = start; index < end; index++) {
      const hit = props.hits[index]
      if (hit) rows.push({ hit, index })
    }
    return rows
  })
  return (
    <div ref={attach(props.controller.list)} {...sx(styles.list, dynamic.listHeight(props.height), props.stale && styles.stale)}>
      <div aria-hidden="true" {...sx(dynamic.spacer(range().before))} />
      <For each={visible()} keyed={(entry) => entry.hit.messageId}>
        {(entry) => <Row controller={props.controller} hit={entry().hit} index={entry().index} setSize={setSize()} />}
      </For>
      <div aria-hidden="true" {...sx(dynamic.spacer(range().after))} />
    </div>
  )
}

function Row(props: { controller: FindBarController; hit: FindHit; index: number; setSize: number }) {
  countRender("find:row")
  const active = () => props.controller.isActive(props.hit.messageId as MessageID).get()
  // Cached per hit object by the controller.
  const presentation = () => props.controller.present(props.hit)
  return (
    <div
      id={props.controller.optionId(props.hit.messageId)}
      role="option"
      aria-selected={active() ? "true" : "false"}
      aria-posinset={props.index + 1}
      aria-setsize={props.setSize}
      onPointerDown={(event) => props.controller.rowPointerDown(event)}
      onClick={() => props.controller.rowClick(props.hit)}
      {...sx(styles.row, active() && styles.rowActive)}
    >
      <span aria-hidden="true" {...stylex.attrs(styles.avatar)}>
        <Avatar name={presentation().sender.name} seed={presentation().sender.seed} src={presentation().sender.photoUrl} transparent={presentation().sender.photoTransparent} />
      </span>
      <span {...stylex.attrs(styles.rowText)}>
        <span {...stylex.attrs(styles.rowHeader)}>
          <span dir="auto" {...stylex.attrs(styles.sender)}>
            {presentation().sender.name}
          </span>
          <span {...stylex.attrs(styles.date)}>{presentation().date}</span>
        </span>
        <span dir="auto" {...stylex.attrs(styles.snippet)}>
          <For each={presentation().snippet} keyed={false}>
            {(run) => (
              <Show when={run().highlighted} fallback={<span>{run().text}</span>}>
                <mark {...stylex.attrs(styles.mark)}>{run().text}</mark>
              </Show>
            )}
          </For>
        </span>
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Glyphs (SF Symbols' magnifyingglass, chevron.up, chevron.down, list.bullet, bubble.left, xmark)

const Glyph = (props: { children: JSX.Element }) => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.6} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {props.children}
  </svg>
)
const SearchGlyph = () => (
  <span {...stylex.attrs(styles.searchGlyph)}>
    <Glyph>
      <circle cx="7" cy="7" r="4.25" />
      <path d="M10.2 10.2L13.5 13.5" />
    </Glyph>
  </span>
)
const ChevronUpGlyph = () => (
  <Glyph>
    <path d="M3.5 10l4.5-4.5 4.5 4.5" />
  </Glyph>
)
const ChevronDownGlyph = () => (
  <Glyph>
    <path d="M3.5 6l4.5 4.5 4.5-4.5" />
  </Glyph>
)
const ListGlyph = () => (
  <Glyph>
    <path d="M6 4.5h7M6 8h7M6 11.5h7" />
    <circle cx="3" cy="4.5" r="0.6" fill="currentColor" />
    <circle cx="3" cy="8" r="0.6" fill="currentColor" />
    <circle cx="3" cy="11.5" r="0.6" fill="currentColor" />
  </Glyph>
)
const BubbleGlyph = () => (
  <Glyph>
    <path d="M3 4.5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H7l-3 2.5v-2.6A2 2 0 0 1 3 8.5z" />
  </Glyph>
)
const CloseGlyph = () => (
  <Glyph>
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </Glyph>
)

// ---------------------------------------------------------------------------
// Styles

const appear = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
})

const FIELD_HEIGHT = "36px"
// StyleX evaluates styles at build time from this file alone: these repeat `findListMetrics` (present.ts).
const LIST_INSET = "6px"
const ROW_HEIGHT = "54px"
const FOOTER_HEIGHT = "30px"

const styles = stylex.create({
  overlay: {
    position: "absolute",
    insetBlockStart: space.md,
    insetInline: space.lg,
    zIndex: layer.sticky,
    display: "flex",
    justifyContent: "center",
    pointerEvents: "none",
  },
  bar: {
    pointerEvents: "auto",
    inlineSize: "100%",
    maxInlineSize: "560px",
    display: "flex",
    flexDirection: "column",
    gap: space.sm,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    color: color.label,
  },
  field: {
    boxSizing: "border-box",
    blockSize: FIELD_HEIGHT,
    display: "flex",
    alignItems: "center",
    gap: space.md,
    paddingInlineStart: space.lg,
    paddingInlineEnd: space.md,
    borderRadius: radius.pill,
    backgroundColor: color.popoverBackground,
    boxShadow: shadow.menu,
    borderWidth: { default: 0, "@media (prefers-contrast: more)": "1px", "@media (forced-colors: active)": "1px" },
    borderStyle: "solid",
    borderColor: { default: "transparent", "@media (prefers-contrast: more)": color.layerBorder, "@media (forced-colors: active)": "CanvasText" },
  },
  searchGlyph: {
    display: "inline-flex",
    flexShrink: 0,
    color: color.secondaryLabel,
  },
  input: {
    flexGrow: 1,
    flexShrink: 1,
    minInlineSize: 0,
    blockSize: "100%",
    borderStyle: "none",
    outline: "none",
    backgroundColor: "transparent",
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    paddingBlock: 0,
    paddingInline: 0,
    "::placeholder": { color: color.placeholderText },
  },
  counter: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
    fontVariantNumeric: "tabular-nums",
  },
  buttons: {
    display: "inline-flex",
    alignItems: "center",
    flexShrink: 0,
  },
  panel: {
    boxSizing: "border-box",
    borderRadius: radius.dialog,
    backgroundColor: color.popoverBackground,
    boxShadow: shadow.popover,
    overflow: "hidden",
    borderWidth: { default: 0, "@media (prefers-contrast: more)": "1px", "@media (forced-colors: active)": "1px" },
    borderStyle: "solid",
    borderColor: { default: "transparent", "@media (prefers-contrast: more)": color.layerBorder, "@media (forced-colors: active)": "CanvasText" },
    animationName: appear,
    animationDuration: motion.durationFast,
    animationTimingFunction: motion.easeOut,
  },
  panelEmpty: {
    minBlockSize: "52px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.md,
    paddingInline: space.lg,
    color: color.secondaryLabel,
    textAlign: "center",
  },
  list: {
    boxSizing: "border-box",
    overflowY: "auto",
    overscrollBehavior: "contain",
    paddingBlock: LIST_INSET,
    paddingInline: LIST_INSET,
  },
  stale: {
    opacity: 0.6,
  },
  row: {
    boxSizing: "border-box",
    blockSize: ROW_HEIGHT,
    display: "flex",
    alignItems: "flex-start",
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.content,
    cursor: "default",
    userSelect: "none",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    transitionProperty: "background-color",
    transitionDuration: motion.durationFast,
  },
  rowActive: {
    backgroundColor: { default: color.controlPressed, ":hover": color.controlPressed },
    outlineWidth: { default: 0, "@media (forced-colors: active)": "2px" },
    outlineStyle: "solid",
    outlineColor: { default: "transparent", "@media (forced-colors: active)": "Highlight" },
    outlineOffset: "-2px",
  },
  avatar: {
    flexShrink: 0,
    display: "inline-flex",
    inlineSize: size.avatar,
    blockSize: size.avatar,
  },
  rowText: {
    flexGrow: 1,
    minInlineSize: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.xxs,
  },
  rowHeader: {
    display: "flex",
    alignItems: "baseline",
    gap: space.md,
  },
  sender: {
    flexGrow: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    color: color.label,
    textAlign: "start",
  },
  date: {
    flexShrink: 0,
    fontSize: font.sizeCaption,
    color: color.secondaryLabel,
  },
  snippet: {
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    textAlign: "start",
  },
  mark: {
    backgroundColor: { default: "transparent", "@media (forced-colors: active)": "Mark" },
    color: { default: color.label, "@media (forced-colors: active)": "MarkText" },
    fontWeight: font.weightSemibold,
    textDecorationLine: { default: "none", "@media (forced-colors: active)": "underline" },
  },
  footer: {
    boxSizing: "border-box",
    blockSize: FOOTER_HEIGHT,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    paddingInline: space.lg,
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
})

const dynamic = stylex.create({
  listHeight: (height: number) => ({
    // Up to seven rows; never more than half the viewport, so a short window keeps the chat visible.
    maxBlockSize: `min(${height}px, 50vh)`,
  }),
  spacer: (height: number) => ({
    blockSize: `${height}px`,
  }),
})
