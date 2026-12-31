/**
 * The chat's title area: its picture, the title and one subtitle line. The
 * subtitle is `chatSubtitle` from the session: an agent that waits for you, typing, then "bot"
 * for a direct message with a bot. While the sidebar is hidden the connection
 * state comes first (the sidebar's status line has it otherwise). Typing and other compose activity
 * draws as `TypingLine`: the accent color with the Mac's dots. With
 * none of them a thread says where it lives: "Space / Parent chat", or only
 * the chat in a strip as narrow as a phone.
 */

import type { ChatID, MessageID, SpaceID } from "@inline/ids"
import type { ReadSignal } from "@inline/reactive"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { ChatPlace, ChatSubtitle } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { Show } from "solid-js"
import { connectionText } from "../../app/status"
import { SidebarAvatar } from "../sidebar/SidebarRow"
import { TypingLine } from "../typing/TypingLine"
import { AutoDeleteBadge } from "./AutoDeleteBadge"
import type { OpenChat } from "./chat-pane-model"

export const subtitleText = (subtitle: ChatSubtitle): string | undefined => {
  switch (subtitle.kind) {
    case "connection":
      return connectionText[subtitle.state]
    case "waiting":
    case "typing":
      return subtitle.text
    case "bot":
      return "bot"
    case "none":
      return undefined
  }
}

/**
 * `onOpenInfo`: the title opens chat info (the Mac opens it from the title
 * in the toolbar), and for a finger all of the area does: its lines are too
 * thin to tell apart, and Chat Info has the space and the parent chat.
 * Without it the title is plain text.
 */
export function ChatHeader(props: {
  chat: OpenChat
  onOpenInfo?: () => void
  localTime?: ReadSignal<string | undefined>
  onOpenSpace: (spaceId: SpaceID) => void
  /** To the message the thread answers. */
  onOpenParent: (chatId: ChatID, messageId: MessageID) => void
  /** To a message of this chat (what an agent waits for an answer to). */
  onOpenMessage: (messageId: MessageID) => void
}) {
  const header = () => props.chat.header.get()
  const subtitle = () => props.chat.subtitle.get()
  // A direct chat's quiet line: the peer's local time when it differs (Mac toolbar title).
  const text = () =>
    subtitleText(subtitle()) ?? (header().isDirect && !header().peerIsBot ? (props.localTime ?? noTime).get() : undefined)
  const waiting = () => {
    const now = subtitle()
    return now.kind === "waiting" ? now.messageId : undefined
  }
  const title = () => <span dir="auto">{header().title}</span>
  return (
    <div {...stylex.attrs(styles.row)}>
      {/* A second way to what the title opens: pointer only, the title is its control. */}
      <span {...stylex.attrs(styles.picture)} onClick={() => props.onOpenInfo?.()}>
        <SidebarAvatar avatar={header().avatar} title={header().title} compact={false} />
        <AutoDeleteBadge period={header().autoDeletePeriod} />
      </span>
      <div {...stylex.attrs(styles.header)}>
        {/* The lines follow the interface's direction (start-aligned); only the title's own text picks its direction. */}
        <h1 {...stylex.attrs(styles.title)}>
          <Show when={props.onOpenInfo} fallback={title()}>
            <button type="button" aria-label={`${header().title}, Chat Info`} onClick={() => props.onOpenInfo?.()} {...stylex.attrs(styles.titleButton)}>
              {title()}
            </button>
          </Show>
        </h1>
        <Show
          when={text()}
          fallback={
            <Show when={header().place}>
              {(place) => <PlaceLine place={place()} onOpenSpace={props.onOpenSpace} onOpenParent={props.onOpenParent} />}
            </Show>
          }
        >
          <p role="status" {...sx(styles.subtitle, subtitle().kind === "connection" && styles.connection, waiting() !== undefined && styles.waitingLine)}>
            <Show
              when={subtitle().kind === "typing"}
              fallback={
                <Show when={waiting()} fallback={<span dir="auto">{text()}</span>}>
                  {(messageId) => (
                    <button type="button" onClick={() => props.onOpenMessage(messageId())} {...stylex.attrs(styles.placePart, styles.waiting)}>
                      <span dir="auto">{text()}</span>
                    </button>
                  )}
                </Show>
              }
            >
              <ActivityLine chat={props.chat} />
            </Show>
          </p>
        </Show>
      </div>
      <Show when={props.onOpenInfo}>
        <span aria-hidden="true" {...stylex.attrs(styles.press)} onClick={() => props.onOpenInfo?.()} />
      </Show>
      {/* Over its lower half, where the line about the waiting agent is. */}
      <Show when={waiting()}>
        {(messageId) => <span aria-hidden="true" {...stylex.attrs(styles.press, styles.pressLine)} onClick={() => props.onOpenMessage(messageId())} />}
      </Show>
    </div>
  )
}

/** Where a thread lives (the Mac's breadcrumb): its space, then the chat of the message it answers. Each part opens. */
function PlaceLine(props: {
  place: ChatPlace
  onOpenSpace: (spaceId: SpaceID) => void
  onOpenParent: (chatId: ChatID, messageId: MessageID) => void
}) {
  return (
    <div {...stylex.attrs(styles.place)}>
      <Show when={props.place.space}>
        {(owner) => (
          <button
            type="button"
            aria-label={`Open Space ${owner().name}`}
            onClick={() => props.onOpenSpace(owner().id)}
            {...sx(styles.placePart, styles.placeSpace, !!props.place.parent && styles.roomy)}
          >
            <span dir="auto">{owner().name}</span>
          </button>
        )}
      </Show>
      <Show when={props.place.space && props.place.parent}>
        <span aria-hidden="true" {...stylex.attrs(styles.placeSlash, styles.roomy)}>
          /
        </span>
      </Show>
      <Show when={props.place.parent}>
        {(parent) => (
          <button
            type="button"
            aria-label={`Open Parent Chat ${parent().title}`}
            onClick={() => props.onOpenParent(parent().chatId, parent().messageId)}
            {...stylex.attrs(styles.placePart)}
          >
            <span dir="auto">{parent().title}</span>
          </button>
        )}
      </Show>
    </div>
  )
}

const noTime = { get: () => undefined, peek: () => undefined }

/** The activity line reads its own signal, so a change of who is typing updates only this line. */
function ActivityLine(props: { chat: OpenChat }) {
  return <TypingLine status={props.chat.activity.get()} />
}

const styles = stylex.create({
  // Mac toolbar title: a 30 pt picture, 8 pt, then the text.
  row: { position: "relative", display: "flex", alignItems: "center", gap: "8px", minInlineSize: 0 },
  picture: { position: "relative", display: "inline-flex", flexShrink: 0 },
  press: { display: { default: "none", "@media (pointer: coarse)": "block" }, position: "absolute", insetBlock: "-6px", insetInline: 0 },
  pressLine: { insetBlockStart: "50%", insetBlockEnd: "-6px", insetInlineStart: "36px" },
  header: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "stretch",
    minInlineSize: 0,
    textAlign: "start",
  },
  title: {
    margin: 0,
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: color.label,
    fontSize: font.sizeHeadline,
    fontWeight: font.weightSemibold,
    lineHeight: font.lineHeightTight,
  },
  // Reads as the title; the kit's focus ring shows only for keyboard focus.
  titleButton: {
    display: "block",
    maxInlineSize: "100%",
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: "inherit",
    fontWeight: "inherit",
    lineHeight: "inherit",
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "default",
    outlineOffset: 2,
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: 2,
    outlineColor: color.focusRing,
    borderRadius: radius.control,
  },
  subtitle: {
    margin: 0,
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: color.secondaryLabel,
    fontSize: font.sizeSubheadline,
    lineHeight: font.lineHeightTight,
  },
  connection: {
    color: color.titleTextGray,
  },
  // The parts' padding hangs out, so their text starts under the title's.
  place: { display: "flex", alignItems: "center", gap: space.xs, minInlineSize: 0, marginInlineStart: "-5px", overflow: "hidden" },
  placePart: {
    display: "block",
    flexShrink: 1,
    minInlineSize: "3em",
    margin: 0,
    paddingBlock: "1px",
    paddingInline: "5px",
    borderWidth: 0,
    borderRadius: "5px",
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.secondaryLabel,
    fontFamily: "inherit",
    fontSize: font.sizeSubheadline,
    lineHeight: font.lineHeightTight,
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "default",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: 2,
    outlineColor: color.focusRing,
    outlineOffset: -1,
  },
  // As wide as its line and the padding that hangs out of it.
  waiting: { maxInlineSize: "calc(100% + 10px)", marginInline: "-5px", color: color.accent },
  waitingLine: { overflow: "visible" },
  // Short of room, the space's name gives way first.
  placeSpace: { flexShrink: 1000 },
  roomy: { display: { default: "block", "@container (max-width: 480px)": "none" } },
  placeSlash: { color: color.tertiaryLabel, fontSize: font.sizeSubheadline, lineHeight: font.lineHeightTight },
})
