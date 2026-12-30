/**
 * The sidebar region: header slot, the chat list, footer slot.
 * The list is windowed; its controller owns
 * keyboard, focus, positioning and the "unread below" state, and this file
 * only renders.
 */

import type { ReadSignal } from "@inline/reactive"
import { attach, createDerivedModel } from "@inline/reactive/solid"
import { Button, MenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import type { OS } from "@inline/view"
import type { SidebarModel } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { children, createMemo, For, Repeat, Show, untrack } from "solid-js"
import type { SidebarActions } from "./actions"
import type { SidebarTypingSource } from "./activity"
import { touchFirst } from "../../app/touch"
import type { SidebarDensity } from "./geometry"
import type { SidebarHandle } from "./handle"
import { ArrowDownIcon } from "./icons"
import type { OpenIntentMap } from "./keyboard"
import { badgeText, emptyText, LOADING_LABEL, unreadBelowLabel, unreadBelowValue } from "./labels"
import { SidebarController, type SidebarCallbacks, type SidebarOpenEvent } from "./sidebar-controller"
import { NewThreadRow, SidebarRow, type UnreadStyle } from "./SidebarRow"

export type SidebarViewProps = {
  /** The session's sidebar model (`session.sidebar`). */
  model: SidebarModel
  /** Row size, as the Mac's "Item size" view option. Default "standard". Changing it rebuilds the list's controller. */
  density?: SidebarDensity
  /** Unread as a trailing count or a leading dot (Mac `UnreadBadgeStyle`). Default "count". */
  unreadStyle?: UnreadStyle
  /**
   * True once the core answered the current mode's list. Keep it stable (one
   * signal for the session). Without it an empty list shows the empty state at once.
   */
  ready?: ReadSignal<boolean>
  /** True when the chats could not be loaded and there are none to show; `onRetry` asks again. Keep it stable. */
  failed?: ReadSignal<boolean>
  onRetry?: () => void
  /** Row actions for the context menu. Without it, secondary click shows the browser's menu. */
  actions?: SidebarActions
  /** The same for a folder's row. */
  folderActions?: SidebarCallbacks["folderActions"]
  /**
   * Who is composing in each row's chat: a signal per item, or undefined.
   * `(item) => activityIndex.forChat(item.chatId)` with the typing feature's
   * `createComposeActivityIndex`. A change updates that row alone.
   */
  typingFor?: SidebarTypingSource
  /** Start a thread: the "New thread" row above the open chats, or above all chats. Without it there is none. */
  onNewThread?: () => void
  /** After a row opened its chat. Focus stays in the list unless this moves it. */
  onOpened?: (event: SidebarOpenEvent) => void
  /** Put a chat or a folder somewhere else: its row was dragged there. False when refused. Without it rows cannot be dragged. */
  onMove?: SidebarCallbacks["onMove"]
  /** Files were dropped on a chat, which was opened for them. Without it no row takes files. */
  onFiles?: SidebarCallbacks["onFiles"]
  /** Replace the modifier-to-intent map (`openIntentFor`). */
  openIntent?: OpenIntentMap
  /** For "focus sidebar" and similar commands. Keep it stable. */
  handle?: SidebarHandle
  /** Defaults to the detected OS. */
  os?: OS
  header?: JSX.Element
  footer?: JSX.Element
  /** The list's accessible name. Default "Chats". */
  label?: string
}

export function SidebarView(props: SidebarViewProps) {
  // The latest callbacks, read from props when they fire, so inline functions are fine. Untracked: the
  // controller may read one inside a computation (`typingFor` in a row's activity), which must not
  // subscribe to these props.
  const callbacks: SidebarCallbacks = {
    get actions() {
      return untrack(() => props.actions)
    },
    get folderActions() {
      return untrack(() => props.folderActions)
    },
    get typingFor() {
      return untrack(() => props.typingFor)
    },
    get onOpened() {
      return untrack(() => props.onOpened)
    },
    get openIntent() {
      return untrack(() => props.openIntent)
    },
    get onMove() {
      return untrack(() => props.onMove)
    },
    get onFiles() {
      return untrack(() => props.onFiles)
    },
  }
  // A memo: the app reads it from one of our signals, which the factory below does not track.
  const density = createMemo(() => props.density ?? "standard")
  const newThread = createMemo(() => props.onNewThread !== undefined)
  // Rebuilt when the model, density, pointer, ready, handle, os or label change (read here, tracked).
  const controller = createDerivedModel(() => {
    const built = new SidebarController({
      model: props.model,
      density: density(),
      touch: touchFirst.get(),
      newThread: newThread(),
      ...(props.ready ? { ready: props.ready } : {}),
      ...(props.failed ? { failed: props.failed } : {}),
      ...(props.handle ? { handle: props.handle } : {}),
      ...(props.os ? { os: props.os } : {}),
      ...(props.label ? { label: props.label } : {}),
    })
    built.setCallbacks(callbacks)
    return built
  })
  const header = children(() => props.header)
  const footer = children(() => props.footer)
  return (
    <div {...stylex.attrs(styles.root)}>
      <Show when={header()}>
        <div {...stylex.attrs(styles.slot)}>{header()}</div>
      </Show>
      {/* Keyed: a new controller is a new list (its parts hold the old one's elements). */}
      <Show when={controller()} keyed>
        {(current) => (
          <SidebarBody
            controller={current}
            unreadStyle={props.unreadStyle ?? "count"}
            onNewThread={props.onNewThread}
            onRetry={props.onRetry}
          />
        )}
      </Show>
      <Show when={footer()}>
        <div {...stylex.attrs(styles.slot, styles.footer)}>{footer()}</div>
      </Show>
    </div>
  )
}

function SidebarBody(props: {
  controller: SidebarController
  unreadStyle: UnreadStyle
  onNewThread: (() => void) | undefined
  onRetry: (() => void) | undefined
}) {
  const status = () => props.controller.status.get()
  const gap = () => props.controller.gap.get()
  return (
    <div {...stylex.attrs(styles.body)}>
      <div ref={attach(props.controller.scroller)} {...stylex.attrs(styles.scroller)}>
        <Show when={gap().line > 0}>
          <div ref={attach(props.controller.line)} aria-hidden="true" {...stylex.attrs(styles.separator)} />
        </Show>
        <Show when={gap().size > gap().line}>
          <NewThreadRow controller={props.controller} onPress={() => props.onNewThread?.()} />
        </Show>
        <SidebarList controller={props.controller} unreadStyle={props.unreadStyle} />
        <Show when={status() === "loading"}>
          <FirstLoad controller={props.controller} />
        </Show>
        <Show when={status() === "empty"}>
          <EmptyState controller={props.controller} />
        </Show>
        <Show when={status() === "failed"}>
          <div role="status" {...stylex.attrs(styles.empty)}>
            <p {...stylex.attrs(styles.emptyTitle)}>Couldn't load your chats</p>
            <Button onClick={() => props.onRetry?.()}>Try Again</Button>
          </div>
        </Show>
      </div>
      <UnreadBelowButton controller={props.controller} />
      <MenuContent menu={props.controller.contextMenu.menu} />
    </div>
  )
}

/**
 * The listbox and its recycled rows, one per slot (`Repeat`: a slot's row is
 * created when the slot count grows past it and kept until it shrinks below
 * it). Scrolling changes what a slot shows, never which slots exist; neither
 * this component nor a row runs again after it is created.
 */
function SidebarList(props: { controller: SidebarController; unreadStyle: UnreadStyle }) {
  return (
    <div
      ref={attach(props.controller.listbox)}
      aria-busy={props.controller.busy.get() ? "true" : undefined}
      {...stylex.attrs(styles.listbox)}
    >
      <Repeat count={props.controller.slotCount.get()}>
        {(slot) => <SidebarRow controller={props.controller} slot={slot} unreadStyle={props.unreadStyle} />}
      </Repeat>
    </div>
  )
}

const GHOST_ROWS = Array.from({ length: 10 }, (_, index) => index)

/** Shown only while the core has not answered and nothing local is on screen. Static: no shimmer. */
function FirstLoad(props: { controller: SidebarController }) {
  const compact = () => !props.controller.metrics.showsPreview
  return (
    <div {...stylex.attrs(styles.placeholder)}>
      <span {...stylex.attrs(styles.visuallyHidden)} role="status">
        {LOADING_LABEL}
      </span>
      <For each={GHOST_ROWS}>
        {(index) => (
          <div aria-hidden="true" {...sx(styles.ghostRow, dynamic.height(`${props.controller.metrics.rowHeight}px`))}>
            <span {...sx(styles.ghostAvatar, compact() ? styles.ghostAvatarCompact : styles.ghostAvatarStandard)} />
            <span {...stylex.attrs(styles.ghostLines)}>
              <span {...sx(styles.ghostBar, dynamic.width(`${55 + ((index * 37) % 35)}%`))} />
              <Show when={!compact()}>
                <span {...sx(styles.ghostBar, styles.ghostBarThin, dynamic.width(`${35 + ((index * 53) % 45)}%`))} />
              </Show>
            </span>
          </div>
        )}
      </For>
    </div>
  )
}

function EmptyState(props: { controller: SidebarController }) {
  const text = () => emptyText(props.controller.mode.get())
  return (
    <div role="status" {...sx(styles.empty, dynamic.below(`${40 + props.controller.gap.get().size}px`))}>
      <p {...stylex.attrs(styles.emptyTitle)}>{text().title}</p>
      <p {...stylex.attrs(styles.emptyBody)}>{text().body}</p>
    </div>
  )
}

/** Mac `SidebarUnreadBelowButton`: shown while prominent unread chats are below the viewport. */
function UnreadBelowButton(props: { controller: SidebarController }) {
  const count = () => props.controller.unreadBelow.get().count
  return (
    <Show when={count() > 0}>
      <div {...stylex.attrs(styles.unreadBelowLane)}>
        <button
          type="button"
          tabindex={-1}
          title={unreadBelowLabel}
          aria-label={unreadBelowLabel}
          aria-description={unreadBelowValue(count())}
          onClick={() => props.controller.revealUnreadBelow()}
          {...stylex.attrs(styles.unreadBelow)}
        >
          <ArrowDownIcon />
          <span aria-hidden="true" {...stylex.attrs(styles.unreadBelowBadge)}>
            {badgeText(count())}
          </span>
        </button>
      </div>
    </Show>
  )
}

const appear = stylex.keyframes({
  from: { opacity: 0, transform: "translateY(12px) scale(0.96)" },
  to: { opacity: 1, transform: "none" },
})

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minBlockSize: 0,
    backgroundColor: color.sidebarBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  slot: { flexShrink: 0 },
  footer: {
    borderBlockStartWidth: "1px",
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  body: {
    position: "relative",
    flexGrow: 1,
    flexShrink: 1,
    minBlockSize: 0,
    display: "flex",
    flexDirection: "column",
  },
  scroller: {
    position: "relative",
    flexGrow: 1,
    minBlockSize: 0,
    overflowX: "hidden",
    overflowY: "auto",
    overscrollBehavior: "contain",
    scrollbarWidth: "thin",
    scrollbarColor: `${color.tertiaryLabel} transparent`,
    contain: "strict",
  },
  listbox: {
    position: "relative",
    outline: {
      default: "none",
      ":focus-visible": `2px solid ${color.focusRing}`,
    },
    outlineOffset: "-2px",
  },
  // Mac `SidebarCollectionOpenSeparatorView`: the system's separator, a little lighter, across the rows' content.
  separator: {
    position: "absolute",
    insetBlockStart: "7px",
    insetInlineStart: "19px",
    insetInlineEnd: "7px",
    borderBlockStartWidth: "1px",
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
    opacity: 0.7,
    pointerEvents: "none",
  },
  placeholder: {
    position: "absolute",
    insetBlockStart: "6px",
    insetInline: 0,
  },
  ghostRow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    paddingInlineStart: "19px",
    paddingInlineEnd: "14px",
  },
  ghostAvatar: { flexShrink: 0, borderRadius: radius.pill, backgroundColor: color.quaternaryLabel },
  ghostAvatarStandard: { width: "30px", height: "30px" },
  ghostAvatarCompact: { width: "22px", height: "22px" },
  ghostLines: { display: "flex", flexDirection: "column", gap: "5px", flexGrow: 1, minWidth: 0 },
  ghostBar: { display: "block", height: "9px", borderRadius: radius.small, backgroundColor: color.quaternaryLabel },
  ghostBarThin: { height: "7px" },
  empty: {
    position: "absolute",
    insetBlockStart: "40px",
    insetInline: "16px",
    textAlign: "center",
  },
  emptyTitle: {
    margin: 0,
    fontSize: font.sizeBody,
    fontWeight: font.weightSemibold,
    color: color.secondaryLabel,
  },
  emptyBody: {
    marginBlock: "4px 0",
    marginInline: 0,
    fontSize: font.sizeCallout,
    color: color.tertiaryLabel,
  },
  unreadBelowLane: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: "8px",
    display: "flex",
    justifyContent: "center",
    pointerEvents: "none",
  },
  unreadBelow: {
    pointerEvents: "auto",
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "28px",
    height: "28px",
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: {
      default: color.popoverBackground,
      ":hover": color.menuBackground,
    },
    boxShadow: shadow.control,
    color: color.secondaryLabel,
    cursor: "default",
    transform: { default: "none", ":active": "scale(0.96)" },
    transitionProperty: "transform",
    transitionDuration: motion.durationFast,
    animationName: appear,
    animationDuration: motion.durationNormal,
    animationTimingFunction: motion.easeOut,
  },
  unreadBelowBadge: {
    position: "absolute",
    insetBlockStart: "-8px",
    // Centered in both directions without a physical translate.
    insetInline: 0,
    marginInline: "auto",
    width: "fit-content",
    minWidth: "15px",
    height: "15px",
    paddingInline: "4px",
    boxSizing: "border-box",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.pill,
    backgroundColor: color.prominent,
    color: color.onAccent,
    fontSize: "10px",
    fontWeight: font.weightBold,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
    forcedColorAdjust: "none",
  },
  visuallyHidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    margin: "-1px",
    padding: 0,
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
    borderWidth: 0,
  },
})

const dynamic = stylex.create({
  below: (value: string) => ({ insetBlockStart: value }),
  height: (value: string) => ({ height: value }),
  width: (value: string) => ({ width: value }),
})
