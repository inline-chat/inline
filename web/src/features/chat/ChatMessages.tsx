/**
 * How the chat pane renders timeline items with the message views
 * (`web/src/features/message/`): a message row with its sender and its
 * content slots, a service row, the day separator and the unread line.
 * `createRenderItem` returns a function that is stable for one chat (the
 * timeline view creates every row's content again when it changes), with
 * the row context (and its content source) created once alongside it. A row is
 * created once and follows its item in place.
 *
 * Content (`chat-content.ts`) is a chunk of its own, loaded after the
 * shell's first paint. Each slot reads the chunk itself, so its arrival
 * updates the slots and not the rows; until it is there a picture's or a
 * file's slot keeps its final box, and other slots stay empty.
 */

import { albumGridMosaic, createTimeFormatter, isAlbumMedia, mediaFrame, type TimeFormatter } from "@inline/chat-ui"
import type { DaySeparatorItem, MessageItem, TimelineItem } from "@inline/timeline"
import { attach } from "@inline/reactive/solid"
import type { Destination } from "@inline/view"
import { signal, type ReadSignal, type ViewStore } from "@inline/reactive"
import { receivedMessageRowId, type MessageRow, type MessageRowId, type ReactionSummary, type UserRow } from "@inline/core-protocol"
import type { MessageID, UserID } from "@inline/ids"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { createMemo, For, Match, Show, Switch, type Accessor } from "solid-js"
import {
  createMessageTimes,
  DaySeparatorRow,
  MessageRowView,
  planContent,
  presentReply,
  presentSender,
  presentVia,
  slottedContent,
  UnreadLineRow,
  type ContentRenderOptions,
  type ContentSlot,
  type FindRanges,
  type MessageActionsController,
  type MessageRowContext,
} from "../message"
import { displayFileName } from "../content/file-name"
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

/**
 * The calendar day, page-wide, so Today and Yesterday move at midnight in an
 * open chat. Checked each minute for every time zone in use (one `Intl` call
 * each); a day label re-reads it.
 */
const calendarDay = signal(0)
let calendarDays = ""
let calendarWatch: ReturnType<typeof setInterval> | undefined

/** Compare the day now with the last check; move `calendarDay` when it changed. Exported for tests. */
export const checkCalendarDay = (): void => {
  const nowSeconds = Date.now() / 1000
  const days = [...formatters.values()].map((formatter) => formatter.dayNumber(nowSeconds)).join(",")
  if (days === calendarDays) return
  const first = calendarDays === ""
  calendarDays = days
  if (!first) calendarDay.set(calendarDay.peek() + 1)
}

const watchCalendarDay = () => {
  checkCalendarDay()
  if (calendarWatch !== undefined || typeof setInterval === "undefined") return
  calendarWatch = setInterval(checkCalendarDay, 60_000)
}

export type RenderItemOptions = {
  readonly store: ViewStore
  readonly timeZone: string
  readonly isDM: boolean
  /** An in-app link in a message: where it goes, or undefined to let the browser follow it. */
  readonly parseAppLink: (href: string) => Destination | undefined
  readonly openDestination: (destination: Destination) => void
  /** Open the viewer's chat with a person. */
  readonly openPerson: (userId: UserID) => void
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
  readonly highlightText?: MessageRowContext["highlightText"]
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

/**
 * "Today", "Yesterday" or "Nov 17, 2026" for a day row or a message, by its
 * day (`TimeFormatter.dayLabel`): for the day rows and the floating day
 * header. Reactive: re-reads at midnight.
 */
export const createDayLabels = (timeZone: string): ((item: TimelineItem) => string) => {
  const formatter = formatterFor(timeZone)
  const labels = new Map<string, string>()
  let labelsDay = calendarDay.peek()
  watchCalendarDay()
  return (item) => {
    if (item.kind === "unread") return ""
    const day = calendarDay.get()
    if (day !== labelsDay) {
      // A new day: "Today" is now "Yesterday".
      labels.clear()
      labelsDay = day
    }
    let label = labels.get(item.dayKey)
    if (label === undefined) {
      label = formatter.dayLabel(item.kind === "day" ? item.date : item.row.date).text
      labels.set(item.dayKey, label)
    }
    return label
  }
}

export const createRenderItem = (options: RenderItemOptions): ((item: Accessor<TimelineItem>) => JSX.Element) => {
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
        options.openPerson(target.userId)
      },
      // A sender's name or avatar opens who they are.
      onSenderClick: (userId) => options.openDestination({ kind: "user", userId }),
      onThreadRef: (target, event) => {
        if (target.kind !== "chat") return
        event.preventDefault()
        options.openDestination({ kind: "chat", chatId: target.chatId })
      },
      canActivate: opensEntity,
      ...(options.onReplyClick ? { onReplyClick: options.onReplyClick } : {}),
      ...(options.onReactionClick ? { onReactionClick: options.onReactionClick } : {}),
    },
    ...(options.actions ? { actions: options.actions, quickActions: () => chatContent?.chunk.get()?.QuickActions } : {}),
    ...(options.highlightRangesFor ? { highlightRangesFor: options.highlightRangesFor } : {}),
    ...(options.highlightText ? { highlightText: options.highlightText } : {}),
    ...(options.emojiEngine ? { emojiEngine: options.emojiEngine } : {}),
    ...(options.viewerId !== undefined ? { viewerId: options.viewerId } : {}),
    ...(chatContent
      ? {
          content: slottedContent(
            (message: () => MessageRow, slot: ContentSlot, slotOptions: ContentRenderOptions) => (
              <ContentSlotItem
                message={message()}
                slot={slot}
                content={chatContent}
                {...(slotOptions.highlightRanges ? { highlightRanges: slotOptions.highlightRanges } : {})}
              />
            ),
            (row) => planContent(row, albumOfBubble.get(row)),
          ),
        }
      : {}),
  }
  const dayLabel = createDayLabels(options.timeZone)
  // Called once per row; the row follows its item (an item's kind is fixed for its key).
  return (item) => (
    <Switch>
      <Match when={asMessage(item())}>
        {(message) => (
          <ChatMessageItem
            item={message().album ? albumItem(message()) : message()}
            context={context}
            store={options.store}
            content={chatContent}
            messageRow={options.messageRow}
            translation={options.translation}
          />
        )}
      </Match>
      <Match when={asDay(item())}>{(day) => <DaySeparatorRow label={dayLabel(day())} />}</Match>
      <Match when={item().kind === "unread"}>
        <UnreadLineRow />
      </Match>
    </Switch>
  )
}

const asMessage = (item: TimelineItem): MessageItem | undefined => (item.kind === "message" ? item : undefined)
const asDay = (item: TimelineItem): DaySeparatorItem | undefined => (item.kind === "day" ? item : undefined)

// ---------------------------------------------------------------------------
// Albums

/** The album an item's bubble row draws (its content's plan and slots read it by the row's identity). */
const albumOfBubble = new WeakMap<MessageRow, readonly MessageRow[]>()
const bubbleItems = new WeakMap<MessageItem, MessageItem>()

/**
 * An album as one message item (Mac `MessageAlbum.bubbleMessage`): the
 * caption's message (the first with text, else the oldest) gives the text,
 * reactions and actions; the oldest gives the reply; the newest the time;
 * the state is failed or sending if any item is. The album's own views draw
 * the media: its grid, then its files.
 */
const albumItem = (item: MessageItem): MessageItem => {
  const cached = bubbleItems.get(item)
  if (cached) return cached
  const album = item.album!
  const lead = album[0]!
  const newest = album[album.length - 1]!
  const primary = album.find((row) => row.text.trim().length > 0) ?? lead
  const state = album.some((row) => row.state === "failed") ? "failed" : album.some((row) => row.state === "sending") ? "sending" : newest.state
  const bubble: MessageRow = {
    ...primary,
    media: lead.media,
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
function ChatMessageItem(props: {
  item: MessageItem
  context: MessageRowContext
  store: ViewStore
  content: ChatContent | undefined
  messageRow: ((messageId: MessageID) => MessageRow | undefined) | undefined
  translation: RowTranslation | undefined
}) {
  const message = () => props.item.row
  const user = () => props.store.row("user", message().fromId).get() as UserRow | undefined
  return (
    <Switch
      fallback={
        <MessageItemRow item={props.item} context={props.context} store={props.store} sender={user()} translation={props.translation} />
      }
    >
      <Match when={message().service !== undefined && props.content}>
        <ServiceItem
          item={props.item}
          context={props.context}
          store={props.store}
          content={props.content}
          sender={user()}
          translation={props.translation}
        />
      </Match>
      <Match when={message().replyToMessageId}>
        {(replyTo) => (
          <ReplyingItemRow
            item={props.item}
            context={props.context}
            store={props.store}
            sender={user()}
            replyTo={replyTo()}
            messageRow={props.messageRow}
            translation={props.translation}
          />
        )}
      </Match>
    </Switch>
  )
}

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
  const replied = () =>
    (props.store.row("message", receivedMessageRowId(props.item.row.chatId, props.replyTo)).get() as MessageRow | undefined) ??
    props.messageRow?.(props.replyTo)
  const reply = () => {
    const quoted = replied()
    const repliedSender = props.store.row("user", quoted?.fromId ?? "").get() as UserRow | undefined
    return presentReply(props.replyTo, quoted, quoted && repliedSender ? presentSender(repliedSender) : undefined)
  }
  return (
    <MessageItemRow
      item={props.item}
      context={props.context}
      store={props.store}
      sender={props.sender}
      reply={reply()}
      translation={props.translation}
    />
  )
}

function MessageItemRow(props: {
  item: MessageItem
  context: MessageRowContext
  store: ViewStore
  sender: UserRow | undefined
  reply?: ReturnType<typeof presentReply>
  translation?: RowTranslation | undefined
}) {
  const shown = () => {
    // Read for its changes: a translation arriving or going updates the row.
    void (props.translation?.version ?? noVersion).get()
    return props.translation?.translationOf(props.item.row)
  }
  const message = () => {
    const translation = shown()
    return translation ? translatedRow(props.item.row, translation) : props.item.row
  }
  const sender = () => (props.sender ? presentSender(props.sender) : undefined)
  const via = () => {
    const { via } = props.item.row
    if (!via) return undefined
    const bot = via.kind === "bot" ? (props.store.row("user", via.botUserId).get() as UserRow | undefined) : undefined
    return presentVia(via, sender(), bot)
  }
  return (
    <MessageRowView
      message={message()}
      firstInGroup={props.item.firstInGroup}
      lastInGroup={props.item.lastInGroup}
      context={props.context}
      sender={sender()}
      reply={props.reply}
      via={via()}
    />
  )
}

/** A service row draws as a centered line once the content chunk is there; as a message row until then. */
function ServiceItem(props: {
  item: MessageItem
  context: MessageRowContext
  store: ViewStore
  content: ChatContent | undefined
  sender: UserRow | undefined
  translation: RowTranslation | undefined
}) {
  const chunk = () => (props.content ? props.content.chunk : noChunk).get()
  const env = () => (props.content ? props.content.env : noEnv).get()
  // Keyed on the chunk (one module for the page): the row view is created once it is there.
  const serviceChunk = () => {
    const loaded = chunk()
    const current = env()
    return loaded && current && loaded.isServiceRow(props.item.row, current) ? loaded : undefined
  }
  return (
    <Show
      when={serviceChunk()}
      keyed
      fallback={
        <MessageItemRow
          item={props.item}
          context={props.context}
          store={props.store}
          sender={props.sender}
          translation={props.translation}
        />
      }
    >
      {(loaded) => <loaded.ServiceRowView message={props.item.row} env={env()!} />}
    </Show>
  )
}

const noChunk = { get: () => undefined, peek: () => undefined }
const noVersion = { get: () => 0, peek: () => 0 }

/** The row with its translation as its text: the same object for the same row and translation, so the row view sees no change. */
const translatedRows = new WeakMap<MessageRow, { shown: ShownTranslation; row: MessageRow }>()
const translatedRow = (row: MessageRow, shown: ShownTranslation): MessageRow => {
  const cached = translatedRows.get(row)
  if (cached?.shown === shown) return cached.row
  const translated: MessageRow = { ...row, text: shown.text, entities: [...shown.entities] }
  translatedRows.set(row, { shown, row: translated })
  // It is still the bubble of its album.
  const album = albumOfBubble.get(row)
  if (album) albumOfBubble.set(translated, album)
  return translated
}
const noEnv = noChunk

/** One content slot: the content once its chunk is there, else a placeholder of the final size where it is known. */
function ContentSlotItem(props: { message: MessageRow; slot: ContentSlot; content: ChatContent; highlightRanges?: FindRanges }) {
  const env = () => props.content.env.get()
  // The chunk once the environment is there too; keyed below (one module for the page).
  const ready = () => (env() ? props.content.chunk.get() : undefined)
  const album = () => (props.slot === "picture" || props.slot === "file" ? albumOfBubble.get(props.message) : undefined)
  return (
    <Switch>
      <Match when={ready()} keyed>
        {(loaded) => (
          <Show
            when={album()}
            fallback={
              <loaded.ContentSlotView
                message={props.message}
                slot={props.slot}
                env={env()!}
                {...(props.highlightRanges ? { highlightRanges: props.highlightRanges } : {})}
              />
            }
          >
            {(rows) => <loaded.AlbumSlotView rows={rows()} slot={props.slot} env={env()!} />}
          </Show>
        )}
      </Match>
      <Match when={props.slot === "picture"}>
        <PicturePlaceholder message={props.message} album={album()} previews={props.content.previews} />
      </Match>
      <Match when={props.slot === "file"}>
        <div {...stylex.attrs(styles.files)}>
          <For each={album()?.filter((row) => !isAlbumMedia(row)) ?? [props.message]} keyed={(row) => row.id}>
            {(row) => <FilePlaceholder message={row()} />}
          </For>
        </div>
      </Match>
    </Switch>
  )
}

/**
 * A photo's or video's box with its blurred preview, from the row alone
 * (`mediaFrame`, as the content view sizes and paints it), or an album's
 * grid. The first frame a row is on shows it whether or not the content chunk
 * is there yet; the preview's object URL is the one the content view reuses.
 */
function PicturePlaceholder(props: {
  message: MessageRow
  album: readonly MessageRow[] | undefined
  previews: ChatContent["previews"]
}) {
  const model = createMemo(() => {
    const current = props.album ? undefined : mediaFrame(props.message)
    return current && (current.kind === "photo" || current.kind === "video" || current.kind === "gif") ? current : undefined
  })
  const box = createMemo(() => (props.album ? albumGridMosaic(props.album) : model()?.box))
  /** In a bubble it fills the place the row gives it (`VisualMedia`, `AlbumGrid`). */
  const framed = () => model()?.noBubble !== true && model()?.sticker !== true
  return (
    <Show when={box()}>
      {(box) => (
        <div
          aria-hidden="true"
          {...sx(
            styles.media,
            framed() ? styles.framed : model()?.sticker !== true && styles.rounded,
            framed() ? dynamic.framed(box().width, box().height) : dynamic.box(box().width, box().height),
          )}
        >
          {/* Keyed by the preview, so the layer attaches to the preview it shows. */}
          <Show when={model()?.preview} keyed>
            {(preview) => <span ref={attach<HTMLSpanElement>(props.previews.part(preview))} {...stylex.attrs(styles.preview)} />}
          </Show>
        </div>
      )}
    </Show>
  )
}

/** A file's card (its name and size are in the row, so it reads before the chunk is here, at the size it keeps: `DocumentRow`) or a voice note's box. */
function FilePlaceholder(props: { message: MessageRow }) {
  const model = createMemo(() => mediaFrame(props.message))
  const file = () => {
    const current = model()
    return current?.kind === "document" ? current : undefined
  }
  const voice = () => {
    const current = model()
    return current?.kind === "voice" ? current : undefined
  }
  return (
    <>
      <Show when={voice()}>{(current) => <div {...sx(styles.voice, dynamic.voice(current().width, current().height))} />}</Show>
      <Show when={file()}>
        {(current) => (
          <div {...sx(styles.file, dynamic.file(current().height, current().minWidth))}>
            <span aria-hidden="true" {...sx(styles.fileIcon, current().hasThumbnail && styles.fileThumbnail)} />
            <span {...stylex.attrs(styles.fileText)}>
              <span dir="auto" {...stylex.attrs(styles.fileName)}>
                {displayFileName(current().name)}
              </span>
              <span {...stylex.attrs(styles.fileSize)}>{current().sizeText}</span>
            </span>
          </div>
        )}
      </Show>
    </>
  )
}

const styles = stylex.create({
  // `AlbumFiles`'s and `MessageContent`'s.
  files: { display: "flex", flexDirection: "column", gap: "6px", minInlineSize: 0, maxInlineSize: "100%" },
  voice: { maxInlineSize: "100%" },
  // `DocumentRow`'s layout; the last column is its Download button's.
  file: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr) 22px",
    gridTemplateRows: "0 1fr",
    alignItems: "center",
    columnGap: space.md,
    "::before": { content: "''", gridColumn: "1 / -1", maxInlineSize: "100%" },
  },
  fileIcon: {
    flexShrink: 0,
    inlineSize: "36px",
    blockSize: "36px",
    borderRadius: "9999px",
    backgroundColor: "color-mix(in srgb, currentColor 12%, transparent)",
  },
  fileThumbnail: { inlineSize: "70px", blockSize: "70px", borderRadius: "8px" },
  fileText: { display: "flex", flexDirection: "column", minInlineSize: 0, gap: "1px" },
  fileName: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: font.sizeBody,
    fontWeight: font.weightMedium,
    lineHeight: "16px",
  },
  fileSize: { fontSize: font.sizeCallout, lineHeight: "15px", opacity: 0.6, fontVariantNumeric: "tabular-nums" },
  media: {
    position: "relative",
    display: "block",
    flexShrink: 0,
    maxInlineSize: "100%",
    overflow: "hidden",
    isolation: "isolate",
    backgroundColor: `color-mix(in srgb, ${color.label} 8%, transparent)`,
  },
  // `VisualMedia`'s, in a bubble and without one (`mediaMetrics.cornerRadius`).
  framed: { display: "grid", inlineSize: "100%", maxBlockSize: "320px", borderRadius: "inherit" },
  rounded: { borderRadius: "14px" },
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
  file: (height: number, width: number) => ({ blockSize: `${height}px`, "::before": { inlineSize: `${width}px` } }),
  box: (width: number, height: number) => ({ inlineSize: `${width}px`, aspectRatio: `${width} / ${height}` }),
  framed: (width: number, height: number) => ({ gridTemplateColumns: `minmax(0, ${width}px)`, aspectRatio: `${width} / ${height}` }),
  voice: (width: number, height: number) => ({ inlineSize: `${width}px`, blockSize: `${height}px` }),
})
