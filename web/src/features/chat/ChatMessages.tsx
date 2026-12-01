/**
 * How the chat pane renders timeline items with the message views
 * (`web/src/features/message/`): a message row with its sender and its
 * content slots, a service row, the day separator and the unread line.
 * `createRenderItem` returns a function that is stable for one chat (the
 * timeline view re-renders every row when it changes), with the row context
 * (and its content source) created once alongside it.
 *
 * Content (`chat-content.ts`) is a chunk of its own, loaded after the
 * shell's first paint. Each slot reads the chunk itself, so its arrival
 * renders the slots and not the rows; until it is there a photo or video
 * slot keeps its final box, and other slots stay empty.
 */

import { albumGridMosaic, createTimeFormatter, mediaModel, type TimeFormatter } from "@inline/chat-ui"
import type { MessageItem, TimelineItem } from "@inline/timeline"
import { useElement, useSignal } from "@inline/reactive/react"
import type { Destination } from "@inline/view"
import type { ReadSignal, ViewStore } from "@inline/reactive"
import { receivedMessageRowId, type MessageRow, type MessageRowId, type ReactionSummary, type UserRow } from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import { color } from "@inline/ui/tokens/color.stylex"
import * as stylex from "@stylexjs/stylex"
import { memo, type ReactNode } from "react"
import {
  createMessageTimes,
  DaySeparatorRow,
  MessageRowView,
  presentReply,
  presentSender,
  slottedContent,
  UnreadLineRow,
  type ContentRenderOptions,
  type ContentSlot,
  type FindRanges,
  type MessageActionsController,
  type MessageRowContext,
} from "../message"
import type { ChatContent } from "./chat-content"
import type { ShownTranslation } from "./chat-translation"
import { opensEntity } from "./open-entity"
import { noteAlbum } from "./albums"

const formatters = new Map<string, TimeFormatter>()

/** One time formatter per time zone for the page. */
const formatterFor = (timeZone: string): TimeFormatter => {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = createTimeFormatter({ timeZone })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

export type RenderItemOptions = {
  readonly store: ViewStore
  readonly timeZone: string
  readonly isDM: boolean
  /** An in-app link in a message: where it goes, or undefined to let the browser follow it. */
  readonly parseAppLink: (href: string) => Destination | undefined
  readonly openDestination: (destination: Destination) => void
  /** The pane's message content (media, blocks, buttons, service rows). Without it rows draw text only. */
  readonly content?: ChatContent
  /** The reply line was activated: go to the replied message. */
  readonly onReplyClick?: (rowId: MessageRowId, messageId: MessageID) => void
  /** A reaction chip: add or remove the viewer's reaction. */
  readonly onReactionClick?: (rowId: MessageRowId, reaction: ReactionSummary) => void
  /** Hover quick actions and the context menu. */
  readonly actions?: MessageActionsController
  /** Find in chat: the active match's ranges per row (`FindHighlights.rangesFor`). */
  readonly highlightRangesFor?: MessageRowContext["highlightRangesFor"]
  /** The emoji table once loaded: reaction chips are named by it ("thumbs up, 3, including you"). */
  readonly emojiEngine?: MessageRowContext["emojiEngine"]
  /** The viewer, so a chip's tooltip says "You". */
  readonly viewerId?: string
  /** A message by server ID when its row is named by a client key (the viewer's own sends), for reply quotes. */
  readonly messageRow?: (messageId: MessageID) => MessageRow | undefined
  /** The chat's translations (`ChatTranslation`): a translated message shows its translation as its text. */
  readonly translation?: RowTranslation
}

/** What rows read of `ChatTranslation`. */
export type RowTranslation = {
  readonly version: ReadSignal<number>
  translationOf(row: MessageRow): ShownTranslation | undefined
}

export const createRenderItem = (options: RenderItemOptions): ((item: TimelineItem) => ReactNode) => {
  const formatter = formatterFor(options.timeZone)
  const chatContent = options.content
  const context: MessageRowContext = {
    times: createMessageTimes(formatter),
    isDM: options.isDM,
    handlers: {
      onAppLink: (link, event) => {
        const destination = options.parseAppLink(link.href)
        if (!destination) return
        event.preventDefault()
        options.openDestination(destination)
      },
      // The Mac's entity clicks: a person opens your chat with them; a thread link opens the thread.
      onMention: (target, event) => {
        if (target.kind !== "user") return
        event.preventDefault()
        options.openDestination({ kind: "user", userId: target.userId })
      },
      onThreadRef: (target, event) => {
        if (target.kind !== "chat") return
        event.preventDefault()
        options.openDestination({ kind: "chat", chatId: target.chatId })
      },
      canActivate: opensEntity,
      ...(options.onReplyClick ? { onReplyClick: options.onReplyClick } : {}),
      ...(options.onReactionClick ? { onReactionClick: options.onReactionClick } : {}),
    },
    ...(options.actions ? { actions: options.actions } : {}),
    ...(options.highlightRangesFor ? { highlightRangesFor: options.highlightRangesFor } : {}),
    ...(options.emojiEngine ? { emojiEngine: options.emojiEngine } : {}),
    ...(options.viewerId !== undefined ? { viewerId: options.viewerId } : {}),
    ...(chatContent
      ? {
          content: slottedContent((message: MessageRow, slot: ContentSlot, slotOptions: ContentRenderOptions) => (
            <ContentSlotItem
              message={message}
              slot={slot}
              content={chatContent}
              {...(slotOptions.highlightRanges ? { highlightRanges: slotOptions.highlightRanges } : {})}
            />
          )),
        }
      : {}),
  }
  const dayLabels = new Map<string, string>()
  return (item) => {
    switch (item.kind) {
      case "message":
        return (
          <ChatMessageItem
            item={item.album ? albumItem(item) : item}
            context={context}
            store={options.store}
            content={chatContent}
            messageRow={options.messageRow}
            translation={options.translation}
          />
        )
      case "day": {
        let label = dayLabels.get(item.dayKey)
        if (label === undefined) {
          label = formatter.dayLabel(item.date).text
          dayLabels.set(item.dayKey, label)
        }
        return <DaySeparatorRow label={label} />
      }
      case "unread":
        return <UnreadLineRow />
    }
  }
}

// ---------------------------------------------------------------------------
// Albums

/** The album an item's bubble row draws (the content slot reads it by the row's identity). */
const albumOfBubble = new WeakMap<MessageRow, readonly MessageRow[]>()
const bubbleItems = new WeakMap<MessageItem, MessageItem>()

/**
 * An album as one message item (Mac `MessageAlbum.bubbleMessage`): the
 * caption's message (the first with text, else the oldest) gives the text,
 * reactions and actions; the oldest gives the reply; the newest the time;
 * the state is failed or sending if any item is. The grid draws the media.
 */
const albumItem = (item: MessageItem): MessageItem => {
  const cached = bubbleItems.get(item)
  if (cached) return cached
  const album = item.album!
  const lead = album[0]!
  const newest = album[album.length - 1]!
  const primary = album.find((row) => row.text.trim().length > 0) ?? lead
  const state = album.some((row) => row.state === "failed") ? "failed" : album.some((row) => row.state === "sending") ? "sending" : newest.state
  // An album with files draws in a bubble, as a file does (Mac `MessageAlbumFilesView`); a grid alone has none.
  const file = album.find((row) => row.media?.kind === "document")
  const bubble: MessageRow = {
    ...primary,
    media: (file ?? lead).media,
    date: newest.date,
    ...(state ? { state } : {}),
  }
  if (lead.replyToMessageId !== undefined) bubble.replyToMessageId = lead.replyToMessageId
  else delete bubble.replyToMessageId
  albumOfBubble.set(bubble, album)
  noteAlbum(bubble.id, album)
  const result = { ...item, row: bubble }
  bubbleItems.set(item, result)
  return result
}

/** A message with its sender, read from the sender's own user row; a service message once content is there. */
const ChatMessageItem = memo(function ChatMessageItem(props: {
  item: MessageItem
  context: MessageRowContext
  store: ViewStore
  content: ChatContent | undefined
  messageRow: ((messageId: MessageID) => MessageRow | undefined) | undefined
  translation: RowTranslation | undefined
}) {
  const message = props.item.row
  const user = useSignal(props.store.row("user", message.fromId)) as UserRow | undefined
  if (message.service !== undefined && props.content) return <ServiceItem {...props} sender={user} />
  if (message.replyToMessageId !== undefined) return <ReplyingItemRow {...props} sender={user} replyTo={message.replyToMessageId} />
  return <MessageItemRow {...props} sender={user} />
})

/** A reply: the replied-to message and its sender are read from their own rows, so the quote fills in when they load. */
function ReplyingItemRow(props: {
  item: MessageItem
  context: MessageRowContext
  store: ViewStore
  sender: UserRow | undefined
  replyTo: MessageID
  messageRow: ((messageId: MessageID) => MessageRow | undefined) | undefined
  translation: RowTranslation | undefined
}) {
  const received = useSignal(
    props.store.row("message", receivedMessageRowId(props.item.row.chatId, props.replyTo)),
  ) as MessageRow | undefined
  const replied = received ?? props.messageRow?.(props.replyTo)
  const repliedSender = useSignal(props.store.row("user", replied?.fromId ?? "")) as UserRow | undefined
  const reply = presentReply(props.replyTo, replied, replied && repliedSender ? presentSender(repliedSender) : undefined)
  return <MessageItemRow item={props.item} context={props.context} sender={props.sender} reply={reply} translation={props.translation} />
}

function MessageItemRow(props: {
  item: MessageItem
  context: MessageRowContext
  sender: UserRow | undefined
  reply?: ReturnType<typeof presentReply>
  translation?: RowTranslation | undefined
}) {
  // Read for its changes: a translation arriving or going re-renders the row.
  useSignal(props.translation?.version ?? noVersion)
  const shown = props.translation?.translationOf(props.item.row)
  return (
    <MessageRowView
      message={shown ? translatedRow(props.item.row, shown) : props.item.row}
      firstInGroup={props.item.firstInGroup}
      lastInGroup={props.item.lastInGroup}
      context={props.context}
      {...(props.sender ? { sender: presentSender(props.sender) } : {})}
      {...(props.reply ? { reply: props.reply } : {})}
    />
  )
}

/** A service row draws as a centered line once the content chunk is there; as a message row until then. */
function ServiceItem(props: {
  item: MessageItem
  context: MessageRowContext
  content: ChatContent | undefined
  sender: UserRow | undefined
}) {
  const content = props.content
  const chunk = useSignal(content ? content.chunk : noChunk)
  const env = useSignal(content ? content.env : noEnv)
  if (chunk && env && chunk.isServiceRow(props.item.row, env)) return <chunk.ServiceRowView message={props.item.row} env={env} />
  return <MessageItemRow item={props.item} context={props.context} sender={props.sender} />
}

const noChunk = { get: () => undefined, peek: () => undefined }
const noVersion = { get: () => 0, peek: () => 0 }

/** The row with its translation as its text: the same object for the same row and translation, so the row view stays memoized. */
const translatedRows = new WeakMap<MessageRow, { shown: ShownTranslation; row: MessageRow }>()
const translatedRow = (row: MessageRow, shown: ShownTranslation): MessageRow => {
  const cached = translatedRows.get(row)
  if (cached?.shown === shown) return cached.row
  const translated: MessageRow = { ...row, text: shown.text, entities: [...shown.entities] }
  translatedRows.set(row, { shown, row: translated })
  return translated
}
const noEnv = noChunk

/** One content slot: the content once its chunk is there, else a placeholder of the final size where it is known. */
const ContentSlotItem = memo(function ContentSlotItem(props: {
  message: MessageRow
  slot: ContentSlot
  content: ChatContent
  highlightRanges?: FindRanges
}) {
  const chunk = useSignal(props.content.chunk)
  const env = useSignal(props.content.env)
  const album = props.slot === "above" ? albumOfBubble.get(props.message) : undefined
  if (album) return chunk && env ? <chunk.AlbumGridView rows={album} env={env} /> : <AlbumPlaceholder rows={album} />
  if (chunk && env) {
    return (
      <chunk.ContentSlotView
        message={props.message}
        slot={props.slot}
        env={env}
        {...(props.highlightRanges ? { highlightRanges: props.highlightRanges } : {})}
      />
    )
  }
  return props.slot === "above" ? <MediaPlaceholder message={props.message} previews={props.content.previews} /> : null
})

/** An album's grid box until the content chunk is here, so the row keeps its final height. */
function AlbumPlaceholder(props: { rows: readonly MessageRow[] }) {
  const mosaic = albumGridMosaic(props.rows)
  return (
    <div aria-hidden="true" {...stylex.props(styles.placeholder)}>
      <div {...stylex.props(styles.media, styles.rounded, dynamic.box(mosaic.width, mosaic.height))} />
    </div>
  )
}

/**
 * A photo's or video's box with its blurred preview, from the row alone
 * (`mediaModel`, as the content view sizes and paints it), so the first
 * frame a row is on shows the preview whether or not the content chunk is
 * there yet; the preview's object URL is the one the content view reuses.
 */
function MediaPlaceholder(props: { message: MessageRow; previews: ChatContent["previews"] }) {
  const media = mediaModel(props.message)
  const preview = media && "preview" in media ? media.preview : undefined
  const previewRef = useElement<HTMLSpanElement>(props.previews.part(preview))
  if (!media || (media.kind !== "photo" && media.kind !== "video" && media.kind !== "gif")) return null
  return (
    <div aria-hidden="true" {...stylex.props(styles.placeholder)}>
      <div {...stylex.props(styles.media, !media.sticker && styles.rounded, dynamic.box(media.box.width, media.box.height))}>
        {preview && <span ref={previewRef} {...stylex.props(styles.preview)} />}
      </div>
    </div>
  )
}

const styles = stylex.create({
  placeholder: { display: "flex", flexDirection: "column", alignItems: "flex-start", minInlineSize: 0, maxInlineSize: "100%" },
  media: {
    position: "relative",
    display: "block",
    flexShrink: 0,
    maxInlineSize: "100%",
    overflow: "hidden",
    isolation: "isolate",
    backgroundColor: `color-mix(in srgb, ${color.label} 8%, transparent)`,
  },
  // The content view's media corner (`mediaMetrics.cornerRadius`).
  rounded: { borderRadius: "13px" },
  // The content view's preview layer (`MediaViews.tsx`, `styles.preview`).
  preview: {
    position: "absolute",
    inset: 0,
    inlineSize: "100%",
    blockSize: "100%",
    backgroundSize: "cover",
    backgroundPosition: "center",
    filter: "blur(12px)",
    transform: "scale(1.12)",
  },
})

const dynamic = stylex.create({
  box: (width: number, height: number) => ({ inlineSize: `${width}px`, aspectRatio: `${width} / ${height}` }),
})
