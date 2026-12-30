/**
 * One recycled row (a slot). It is created once per slot and swaps which
 * chat it shows (`controller.keyAt(i)`), so scrolling reuses the DOM: text
 * and attributes change, nothing mounts. The component runs once; each DOM
 * binding reads the slot's signals (its view, its item, whether it is the
 * context menu's target, its compose activity) directly, so a change to one
 * chat updates that row's text and attributes and runs no component, and a
 * reorder touches no row binding: the controller positions rows from
 * outside.
 *
 * The row element itself never changes for a slot (empty, loading and
 * full are attributes and children of the same element), so the controller's
 * part keeps it and focus stays on it.
 *
 * Layout from the Mac row (`SidebarNativeRowView`, `Theme`): painted box
 * inset 8 px, radius 10, content inset 11 px, icon then 8 px, title 13 px,
 * preview 11 px, unread dot 5 px centered in the leading inset, where a row
 * with others under it has the arrow that hides them. Each level is 16 px in; a
 * reply thread under its chat has no picture, and its title lines up with the chat's.
 */

import { attach } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { activityBadge, type AvatarInput, type SidebarFolder, type SidebarItem, type SidebarNode, type SidebarPreview } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { AvatarPhoto, CloseIcon, keepFocus, shownPhoto, sx, ThreadAvatar } from "@inline/ui/solid"
import { Match, Show, Switch } from "solid-js"
import type { SidebarActivityStatus } from "./activity"
import { avatarFace } from "./avatar"
import { DisclosureIcon, FolderIcon, HeartIcon, NewThreadIcon, PinIcon } from "./icons"
import { badgeText, DRAFT_LABEL, folderLabel, folderText, NEW_THREAD_LABEL, rowLabel } from "./labels"
import type { SidebarController } from "./sidebar-controller"

/** Mac `UnreadBadgeStyle`: a trailing count, or a leading dot. */
export type UnreadStyle = "count" | "dot"

/** The leading inset, and how much further in each level is. */
const INSET = 11
const INDENT = 16
/** Deeper ones stand no further in. */
const MAX_LEVEL = 3

export type SidebarRowProps = {
  controller: SidebarController
  slot: number
  unreadStyle: UnreadStyle
}

export function SidebarRow(props: SidebarRowProps) {
  // Per-slot and per-key signals, cached by the controller and the model: reading them is a map lookup.
  const key = () => props.controller.keyAt(props.slot).get()
  const item = () => props.controller.itemOf(key()).get()
  const folder = () => props.controller.folderOf(key()).get()
  const node = () => props.controller.nodeOf(key()).get()
  const activity = () => props.controller.activityOf(key()).get()
  const contextTarget = () => props.controller.contextTargetOf(key()).get()
  const compact = () => !props.controller.metrics.showsPreview
  const dot = () => props.unreadStyle === "dot"
  const pinMark = () => props.controller.pinMarks.get() && item()?.pinned === true
  const closable = () => {
    const current = item()
    return current !== undefined && props.controller.closable(current)
  }
  const label = () => {
    if (key() === undefined) return undefined
    const [chat, group] = [item(), folder()]
    if (group) return folderLabel(group, node())
    return chat ? rowLabel(chat, activity()?.text, node()) : "Chat"
  }
  const isThread = () => {
    const parent = node()?.parent
    return parent !== undefined && !props.controller.folderOf(parent).get()
  }
  /** Where its picture starts, or the title of a thread, which has none. */
  const inset = () => {
    const current = key()
    const indent = current === undefined ? 0 : INDENT * Math.min(props.controller.depthOf(current), MAX_LEVEL)
    return INSET + indent + (isThread() ? (compact() ? 22 : 30) + 8 - INDENT : 0)
  }
  /** The dot in the leading inset, unless the arrow stands there. */
  const leadingDot = () => dot() && item()?.hasUnread === true && node()?.expanded === undefined
  const selected = () => {
    const current = item()
    return current === undefined ? undefined : current.selected ? "true" : "false"
  }
  return (
    <div
      ref={attach(props.controller.slotPart(props.slot))}
      hidden={key() === undefined}
      aria-label={label()}
      aria-selected={selected()}
      {...sx(
        styles.row,
        key() === undefined && styles.empty,
        !!item()?.selected && styles.selected,
        closable() && styles.closable,
        contextTarget() && styles.contextTarget,
        props.controller.dropTarget.get() !== undefined && props.controller.dropTarget.get() === key() && styles.dropTarget,
        dynamic.inset(`${inset()}px`),
      )}
    >
      <Show when={node()?.expanded !== undefined}>
        {/* Pointer only: Left and Right do the same. */}
        <span
          aria-hidden="true"
          title={node()?.expanded ? "Collapse" : "Expand"}
          data-row-disclosure=""
          {...sx(styles.disclosure, node()?.expanded === false && styles.disclosureShown)}
        >
          <DisclosureIcon style={[styles.arrow, node()?.expanded === true && styles.arrowOpen]} />
        </span>
      </Show>
      <Show when={folder()}>{(current) => <FolderBody folder={current()} hidden={node()?.hidden} compact={compact()} pin={pinMark()} showCount={!dot()} />}</Show>
      <Show when={item()}>
        {(current) => (
          <>
            <Show when={leadingDot()}>
              <span
                aria-hidden="true"
                {...sx(styles.leadingDot, current().prominent ? styles.prominentFill : styles.mutedDot)}
              />
            </Show>
            <Show when={!isThread()}>
              <SidebarAvatar avatar={current().avatar} title={current().title} compact={compact()} />
            </Show>
            <div aria-hidden="true" {...stylex.attrs(styles.text)}>
              <div {...stylex.attrs(styles.line)}>
                <span dir="auto" {...stylex.attrs(styles.title)}>
                  {current().title}
                </span>
                <Show
                  when={compact()}
                  fallback={
                    <Show when={!current().hasUnread && pinMark()}>
                      <PinIcon style={styles.pin} />
                    </Show>
                  }
                >
                  <span {...stylex.attrs(styles.trailing)}>
                    <Show when={activity()}>{(status) => <ActivityIndicator kind={status().kind} />}</Show>
                    <Trailing unread={unreadIn(current(), node())} showCount={!dot()} dot={dot() && !leadingDot()} pin={pinMark()} />
                  </span>
                </Show>
              </div>
              <Show when={!compact()}>
                <div {...stylex.attrs(styles.line, styles.previewLine)}>
                  <Show when={activity()} fallback={<Preview preview={current().preview} />}>
                    {(status) => <ActivityPreview status={status()} />}
                  </Show>
                  <Show when={unreadIn(current(), node()).hasUnread || activityBadge(unreadIn(current(), node()))}>
                    <span {...stylex.attrs(styles.trailing)}>
                      <Trailing unread={unreadIn(current(), node())} showCount={!dot()} dot={dot() && !leadingDot()} pin={pinMark()} />
                    </span>
                  </Show>
                </div>
              </Show>
            </div>
            {/* Pointer only: an option holds no controls. Delete and the row's menu do the same. */}
            <Show when={closable()}>
              <span aria-hidden="true" title="Close from Sidebar. Find this chat again in All Chats." data-row-close="" {...stylex.attrs(styles.close)}>
                <CloseIcon size={11} />
              </span>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}

/**
 * "New thread" among the rows, drawn like one (Mac `SidebarNativeNavigationRowView`):
 * the pencil where they have a picture. A button over the list, which may hold only options.
 */
export function NewThreadRow(props: { controller: SidebarController; onPress: () => void }) {
  const compact = () => !props.controller.metrics.showsPreview
  return (
    <button
      ref={attach(props.controller.newThread)}
      type="button"
      onMouseDown={keepFocus}
      onClick={() => props.onPress()}
      {...stylex.attrs(styles.row, styles.newThread)}
    >
      <span aria-hidden="true" {...sx(styles.avatar, compact() ? styles.avatarCompact : styles.avatarStandard)}>
        <NewThreadIcon />
      </span>
      <span {...stylex.attrs(styles.title)}>{NEW_THREAD_LABEL}</span>
    </button>
  )
}

/** What a row says is unread. */
type RowUnread = Pick<SidebarItem, "unreadCount" | "hasUnread" | "prominent" | "unreadMentionCount" | "unreadReactionCount">

/** Of a chat, or when others are hidden under it with something unread, how many chats that makes. */
const unreadIn = (item: SidebarItem, node: SidebarNode | undefined): RowUnread => {
  const hidden = node?.hidden
  if (!hidden || (hidden.unread === 0 && !activityBadge(hidden))) return item
  return {
    unreadCount: hidden.unread === 0 ? item.unreadCount : hidden.unread + Number(item.hasUnread),
    hasUnread: item.hasUnread || hidden.unread > 0,
    prominent: hidden.prominent || (item.hasUnread && item.prominent),
    unreadMentionCount: (item.unreadMentionCount ?? 0) + (hidden.unreadMentionCount ?? 0),
    unreadReactionCount: (item.unreadReactionCount ?? 0) + (hidden.unreadReactionCount ?? 0),
  }
}

/** A folder: its emoji or symbol, its name, and when it is closed how many unread chats are in it. */
function FolderBody(props: { folder: SidebarFolder; hidden: SidebarNode["hidden"]; compact: boolean; pin: boolean; showCount: boolean }) {
  const unread = (): RowUnread => {
    const { hidden } = props
    return { ...(hidden ?? { prominent: false }), unreadCount: hidden?.unread ?? 0, hasUnread: (hidden?.unread ?? 0) > 0 }
  }
  const trailing = () => (
    <span {...stylex.attrs(styles.trailing)}>
      <Trailing unread={unread()} showCount={props.showCount} dot={!props.showCount} pin={props.pin && props.folder.pinned} />
    </span>
  )
  return (
    <>
      <Show
        when={props.folder.emoji}
        fallback={
          <span aria-hidden="true" {...sx(styles.avatar, props.compact ? styles.avatarCompact : styles.avatarStandard, styles.folderIcon)}>
            <FolderIcon size={props.compact ? 16 : 18} />
          </span>
        }
      >
        {(emoji) => (
          <span aria-hidden="true" {...sx(styles.avatar, props.compact ? styles.avatarCompact : styles.avatarStandard)}>
            <ThreadAvatar size={22} emoji={emoji()} bare />
          </span>
        )}
      </Show>
      <div aria-hidden="true" {...stylex.attrs(styles.text)}>
        <div {...stylex.attrs(styles.line)}>
          <span dir="auto" {...stylex.attrs(styles.title)}>
            {props.folder.title}
          </span>
          <Show when={props.compact}>
            <Show when={props.folder.count === 0}>
              <span {...stylex.attrs(styles.emptyFolder)}>{folderText(props.folder)}</span>
            </Show>
            {trailing()}
          </Show>
        </div>
        <Show when={!props.compact}>
          <div {...stylex.attrs(styles.line, styles.previewLine)}>
            <span {...stylex.attrs(styles.preview)}>{folderText(props.folder)}</span>
            {trailing()}
          </div>
        </Show>
      </div>
    </>
  )
}

/** The trailing accessory: "@" or a heart for what waits for you, then the unread count (or a dot, for a mark or as the list's style), else a pin. */
function Trailing(props: { unread: RowUnread; showCount: boolean; dot: boolean; pin: boolean }) {
  const tone = () => (props.unread.prominent ? styles.prominentFill : styles.mutedFill)
  const activity = () => activityBadge(props.unread)
  return (
    <>
      <Show when={activity()}>
        <span {...sx(styles.badge, styles.activityBadge, activity() === "mention" ? styles.accentFill : props.unread.prominent ? styles.heartFill : styles.mutedFill)}>
          <Show when={activity() === "mention"} fallback={<HeartIcon />}>
            @
          </Show>
        </span>
      </Show>
      <Switch>
        <Match when={props.unread.hasUnread && props.showCount && props.unread.unreadCount > 0}>
          <span {...sx(styles.badge, tone())}>{badgeText(props.unread.unreadCount)}</span>
        </Match>
        <Match when={props.unread.hasUnread && (props.showCount || props.dot)}>
          <span {...sx(styles.markDot, props.unread.prominent ? styles.prominentFill : styles.mutedDot)} />
        </Match>
        <Match when={!props.unread.hasUnread && props.pin}>
          <PinIcon style={styles.pin} />
        </Match>
      </Switch>
    </>
  )
}

function Preview(props: { preview: SidebarPreview }) {
  return (
    <Switch fallback={<span {...stylex.attrs(styles.preview)} />}>
      <Match when={props.preview.kind === "draft" ? props.preview : undefined}>
        {(draft) => (
          <span {...stylex.attrs(styles.preview)}>
            <span {...stylex.attrs(styles.draftLabel)}>{DRAFT_LABEL}</span>{" "}
            <bdi>{draft().text}</bdi>
          </span>
        )}
      </Match>
      <Match when={props.preview.kind === "message" ? props.preview : undefined}>
        {/* Threads name the sender first, as the Mac sidebar does ("Wendy: text"). */}
        {(message) => (
          <span dir="auto" {...stylex.attrs(styles.preview)}>
            <Show when={message().sender} fallback={message().text}>
              {(sender) => (
                <>
                  <bdi>{sender()}</bdi>
                  {": "}
                  <bdi>{message().text}</bdi>
                </>
              )}
            </Show>
          </span>
        )}
      </Match>
    </Switch>
  )
}

/**
 * The preview line while someone composes (Mac `SidebarNativeComposeActivityView`
 * in text mode): the indicator, 5 px, then the activity in the accent color.
 */
function ActivityPreview(props: { status: SidebarActivityStatus }) {
  return (
    <span {...stylex.attrs(styles.activityLine)}>
      <ActivityIndicator kind={props.status.kind} />
      <span {...stylex.attrs(styles.preview, styles.activityText)}>{props.status.text}</span>
    </span>
  )
}

/**
 * The Mac's 16 by 12 activity indicator: three dots that bob for typing and
 * sending, three bars that pulse for recording, a turning ring for agent
 * work. Still under reduced motion.
 */
function ActivityIndicator(props: { kind: SidebarActivityStatus["kind"] }) {
  const bars = () => props.kind === "recording"
  return (
    <span aria-hidden="true" {...stylex.attrs(styles.indicator)}>
      <Show
        when={props.kind !== "working"}
        fallback={<span {...stylex.attrs(styles.ring)} />}
      >
        <span {...sx(bars() ? styles.bar : styles.dot, bars() ? styles.bar1 : styles.dot1)} />
        <span {...sx(bars() ? styles.bar : styles.dot, bars() ? styles.bar2 : styles.dot2)} />
        <span {...sx(bars() ? styles.bar : styles.dot, bars() ? styles.bar3 : styles.dot3)} />
      </Show>
    </span>
  )
}

/**
 * A person's photo or letter on their color, or a thread's emoji or symbol
 * (bare in compact rows, as on the Mac). The box has its size before any
 * image loads.
 */
export function SidebarAvatar(props: { avatar: AvatarInput; title: string; compact: boolean }) {
  const sizeStyle = () => (props.compact ? styles.avatarCompact : styles.avatarStandard)
  const person = () => (props.avatar.kind === "user" ? props.avatar : undefined)
  const { photo, missing } = shownPhoto(() => person()?.photoUrl)
  const thread = () => (props.avatar.kind === "chat" ? props.avatar : undefined)
  const face = () => avatarFace(props.title, person()?.seed ?? "")
  const faceColors = () => dynamic.colors(face().colors.gradientTop, face().colors.background, face().colors.border)
  return (
    <Switch
      fallback={
        <span aria-hidden="true" {...sx(styles.avatar, sizeStyle(), styles.letter, faceColors())}>
          {face().letter}
        </span>
      }
    >
      <Match when={thread()}>
        {(picture) => <ThreadAvatar size={props.compact ? 22 : 30} emoji={picture().emoji} reply={picture().reply} bare={props.compact} />}
      </Match>
      <Match when={photo()}>
        {(url) => (
          <span aria-hidden="true" {...sx(styles.avatar, sizeStyle(), styles.avatarPhoto)}>
            <AvatarPhoto src={url()} transparent={person()?.photoTransparent} loading="lazy" onMissing={missing} />
          </span>
        )}
      </Match>
    </Switch>
  )
}

const bob = stylex.keyframes({
  from: { transform: "translateY(0)" },
  to: { transform: "translateY(-2px)" },
})
const pulse = stylex.keyframes({
  from: { transform: "scaleY(0.45)" },
  to: { transform: "scaleY(1)" },
})
const spin = stylex.keyframes({
  from: { transform: "rotate(0deg)" },
  to: { transform: "rotate(360deg)" },
})

const styles = stylex.create({
  activityLine: {
    display: "flex",
    alignItems: "center",
    gap: "5px",
    flexGrow: 1,
    flexShrink: 1,
    minInlineSize: 0,
  },
  activityText: { color: color.accent },
  indicator: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: "2px",
    inlineSize: "16px",
    blockSize: "12px",
    color: color.accent,
    forcedColorAdjust: "auto",
  },
  dot: {
    inlineSize: "3px",
    blockSize: "3px",
    borderRadius: radius.pill,
    backgroundColor: "currentColor",
    animationName: { default: bob, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "0.37s",
    animationTimingFunction: "ease-in-out",
    animationDirection: "alternate",
    animationIterationCount: "infinite",
  },
  dot1: { animationDelay: "0s" },
  dot2: { animationDelay: "0.1s" },
  dot3: { animationDelay: "0.2s" },
  bar: {
    inlineSize: "2.2px",
    borderRadius: radius.pill,
    backgroundColor: "currentColor",
    animationName: { default: pulse, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "0.37s",
    animationTimingFunction: "ease-in-out",
    animationDirection: "alternate",
    animationIterationCount: "infinite",
  },
  bar1: { blockSize: "5px", animationDelay: "0s" },
  bar2: { blockSize: "8px", animationDelay: "0.25s" },
  bar3: { blockSize: "11px", animationDelay: "0.5s" },
  ring: {
    inlineSize: "8.75px",
    blockSize: "8.75px",
    marginInline: "auto",
    boxSizing: "border-box",
    borderWidth: "1.25px",
    borderStyle: "solid",
    borderColor: "currentColor",
    borderBlockStartColor: "transparent",
    borderRadius: radius.pill,
    animationName: { default: spin, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "0.8s",
    animationTimingFunction: "linear",
    animationIterationCount: "infinite",
  },
  row: {
    "--sidebar-row-arrow": { default: "0", ":hover": "1", "@media (hover: none)": "1" },
    position: "absolute",
    top: "0.5px",
    insetInlineStart: "8px",
    insetInlineEnd: "8px",
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    gap: "8px",
    paddingInlineEnd: "6px",
    borderRadius: radius.sidebarItem,
    color: color.label,
    cursor: "default",
    userSelect: "none",
    WebkitUserSelect: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": color.controlHover,
    },
    outline: {
      default: "none",
      ":focus-visible": `2px solid ${color.focusRing}`,
    },
    outlineOffset: "-2px",
    // Hover and selection change at once, as on the Mac: a fade makes the list lag behind the pointer.
    // Rows move with `transform`; keep them on their own layer while scrolling.
    willChange: "transform",
    contain: "layout paint style",
  },
  newThread: {
    // Over the list, which covers its place; under a dragged row.
    zIndex: 1,
    paddingInlineStart: "11px",
    // A button is as wide as its text unless told.
    inlineSize: "calc(100% - 16px)",
    paddingBlock: 0,
    borderWidth: 0,
    color: color.secondaryLabel,
    fontFamily: "inherit",
    textAlign: "start",
  },
  empty: { display: "none" },
  selected: {
    backgroundColor: {
      default: color.rowSelected,
      "@media (prefers-contrast: more)": color.unemphasizedSelectedContentBackground,
    },
    outline: {
      default: "none",
      ":focus-visible": `2px solid ${color.focusRing}`,
      "@media (forced-colors: active)": "2px solid Highlight",
    },
  },
  contextTarget: {
    boxShadow: `inset 0 0 0 2px ${color.accent}`,
  },
  dropTarget: { backgroundColor: color.controlPressed },
  // Mac `SidebarChatDisclosureIcon`: in the leading inset, seen under the pointer and while something is hidden.
  disclosure: {
    position: "absolute",
    insetBlock: 0,
    insetInlineStart: 0,
    inlineSize: { default: "17.5px", "@media (pointer: coarse)": "28px" },
    // The wider one for a finger lies over the edge of the picture.
    zIndex: { default: "auto", "@media (pointer: coarse)": 1 },
    paddingInlineStart: "1.5px",
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    color: color.secondaryLabel,
    opacity: "var(--sidebar-row-arrow, 0)",
    transitionProperty: "opacity",
    transitionDuration: "0.14s",
  },
  disclosureShown: { opacity: 1 },
  arrow: {
    transform: { default: "none", ":dir(rtl)": "scaleX(-1)" },
    transitionProperty: "transform",
    transitionDuration: { default: "0.2s", "@media (prefers-reduced-motion: reduce)": "0s" },
  },
  arrowOpen: { transform: "rotate(90deg)" },
  folderIcon: { color: color.secondaryLabel },
  emptyFolder: { flexShrink: 0, fontSize: font.sizeSubheadline, color: color.tertiaryLabel },
  // Under the pointer, the close button takes the place of what trails the title.
  closable: {
    "--sidebar-row-close": { default: "none", ":hover": "inline-flex" },
    "--sidebar-row-trailing": { default: "contents", ":hover": "none" },
  },
  trailing: { display: "var(--sidebar-row-trailing, contents)" },
  // Mac `SidebarNativeCloseButton`: 16 pt, radius 5.
  close: {
    display: "var(--sidebar-row-close, none)",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "16px",
    blockSize: "16px",
    borderRadius: "5px",
    color: color.secondaryLabel,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
  },
  leadingDot: {
    position: "absolute",
    insetInlineStart: "3px",
    top: "50%",
    width: "5px",
    height: "5px",
    marginTop: "-2.5px",
    borderRadius: radius.pill,
  },
  prominentFill: { backgroundColor: color.prominent, color: color.onAccent },
  // A dot this small needs more than the count's quiet fill to be seen.
  mutedDot: { backgroundColor: color.iconGray },
  mutedFill: { backgroundColor: color.badge, color: color.secondaryLabel },
  text: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    gap: "1px",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  line: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minWidth: 0,
  },
  // The height of its text: a badge beside it does not move the title.
  previewLine: { gap: "5px", blockSize: `calc(${font.sizeSubheadline} * 14 / 11)` },
  title: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    // Titles line up in either script: their own direction decides the order and the ellipsis, not the side.
    textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"),
    fontSize: font.sizeBody,
    lineHeight: "calc(16em / 13)",
  },
  preview: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"),
    fontSize: font.sizeSubheadline,
    lineHeight: "calc(14em / 11)",
    color: color.secondaryLabel,
  },
  draftLabel: { color: color.destructive },
  badge: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "16px",
    height: "16px",
    paddingInline: "5px",
    boxSizing: "border-box",
    borderRadius: radius.pill,
    fontSize: "10.5px",
    fontWeight: font.weightSemibold,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
    forcedColorAdjust: "none",
  },
  activityBadge: { paddingInline: 0, fontSize: "11px", fontWeight: font.weightBold },
  accentFill: { backgroundColor: color.accent, color: color.onAccent },
  heartFill: { backgroundColor: color.pink, color: color.onAccent },
  markDot: {
    flexShrink: 0,
    width: "8px",
    height: "8px",
    borderRadius: radius.pill,
    forcedColorAdjust: "none",
  },
  pin: { flexShrink: 0, color: color.tertiaryLabel },
  avatar: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderRadius: radius.pill,
  },
  // The letter is 0.55 of the circle (Mac `InitialsCircle`), on a line as tall as the circle, which centers it.
  avatarStandard: { width: "30px", height: "30px", fontSize: "16.5px", lineHeight: "30px" },
  avatarCompact: { width: "22px", height: "22px", fontSize: "12.1px", lineHeight: "22px" },
  // The photo draws its own shape.
  avatarPhoto: { overflow: "visible", borderRadius: 0 },
  letter: { color: "#ffffff", forcedColorAdjust: "none" },
})

const dynamic = stylex.create({
  inset: (value: string) => ({ paddingInlineStart: value }),
  colors: (top: string, bottom: string, border: string) => ({
    backgroundImage: `linear-gradient(to bottom, ${top}, ${bottom})`,
    boxShadow: `inset 0 0 0 0.5px ${border}`,
  }),
})
