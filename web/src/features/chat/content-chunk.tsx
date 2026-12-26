/**
 * The message content chunk (see `chat-content.ts` for the loading rule):
 * the content environment and the two components the message list uses from
 * `web/src/features/content/`. Nothing imports this statically; the app
 * loads it with a dynamic import (`AppViews.content`).
 */

import type { MessageRow } from "@inline/core-protocol"
import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"
import { AlbumFiles, AlbumGrid, createContentEnv, MessageContent, ServiceRow, type ContentEnv } from "../content"
import { CONTENT_SLOT_SECTIONS, type ContentSlot, type FindRanges } from "../message"
/** The buttons beside the message under the pointer. */
export { QuickActions } from "../message/QuickActions"
import { serviceRowModel } from "@inline/chat-ui"

export { createContentEnv }
/** The real media layer over the core's `media` query (`features/media`), created once per session. */
export { createCoreMediaSources } from "../media/sources"
/** What a message's and a chat's menu offer. */
export { messageRowActions, sidebarRowActions } from "@inline/view/features"
/** Saving files, one list per session. */
export { FileDownloads } from "./download"
/** What the content calls in the pane, and how it names people. */
export { contentHandlers, contentNames } from "./content-handlers"
/** What the title strip's and the pinned bar's menus offer. */
export { ChatMenuDialogs, ChatMenus, pinnedEntries } from "./chat-menus"
/** Selecting several messages, and the bar for them. */
export { attachSelection, SelectionBar } from "./SelectionBar"
/** Moving between messages with the keyboard, and saying new ones to a screen reader. */
export { attachMessageReader } from "./message-reader"
/** The unread mentions and reactions above jump-to-latest. */
export { ActivityButtons } from "./ActivityButtons"
/** Nudge and Urgent Nudge in a direct chat's title strip. */
export { NudgeButton } from "./NudgeButton"
/** A bot's suggested next message in the composer. */
export { SuggestedMessage } from "./SuggestedMessage"
/** Stopping an agent at work, beside the composer. */
export { AgentRunButton } from "./AgentRunButton"
/** The pane of a chat the account cannot reach. */
export { NoAccess } from "./NoAccess"

/** One content slot of a message row. `highlightRanges`: find matches in a rich-block message's text. */
export function ContentSlotView(props: { message: MessageRow; slot: ContentSlot; env: ContentEnv; highlightRanges?: FindRanges }) {
  return (
    <MessageContent
      message={props.message}
      env={props.env}
      sections={CONTENT_SLOT_SECTIONS[props.slot]}
      {...(props.highlightRanges ? { highlightRanges: props.highlightRanges } : {})}
    />
  )
}

/** What an album's messages hold: its photos and videos as one mosaic, or its files. */
export function AlbumSlotView(props: { rows: readonly MessageRow[]; slot: ContentSlot; env: ContentEnv }) {
  return (
    <Show when={props.slot === "picture"} fallback={<AlbumFiles rows={props.rows} env={props.env} />}>
      <AlbumGrid rows={props.rows} env={props.env} />
    </Show>
  )
}

/** Whether a message draws as a service row (a centered line) rather than a message row. */
export const isServiceRow = (message: MessageRow, env: ContentEnv): boolean => {
  if (message.service === undefined) return false
  const sender = env.names.user?.(message.fromId)?.name
  return serviceRowModel(message, sender ? { sender } : {}) !== undefined
}

/** A service message's row. */
export function ServiceRowView(props: { message: MessageRow; env: ContentEnv }): JSX.Element {
  return <ServiceRow message={props.message} env={props.env} />
}

/** What the sidebar's list menu does to every open chat. */
export { openChatsMenu } from "../sidebar/open-chats-menu"

/** Your chat with a person: what a mention opens, so nothing needs it before the content is here. */
export { openPerson } from "../../app/open-person"

export type ContentChunk = typeof import("./content-chunk")
