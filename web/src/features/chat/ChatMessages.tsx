/**
 * How the chat pane renders timeline items with the message views
 * (`web/src/features/message/`): a message row with its sender and its
 * content slots, a service row, the day separator and the unread line.
 * `createRenderItem` returns a function that is stable for one chat (the
 * timeline view creates every row's content again when it changes), with
 * the row context (and its content source) created once alongside it. A row is
 * created once and follows its item in place.
 */

import { createTimeFormatter, serviceRowModel, type TimeFormatter } from "@inline/chat-ui"
import type { DaySeparatorItem, MessageItem, TimelineItem } from "@inline/timeline"
import type { Destination } from "@inline/view"
import { signal, type ReadSignal, type ViewStore } from "@inline/reactive"
import { receivedMessageRowId, type MessageRow, type MessageRowId, type ReactionSummary, type UserRow } from "@inline/core-protocol"
import type { MessageID, UserID } from "@inline/ids"
import type { JSX } from "@solidjs/web"
import { Match, Show, Switch, type Accessor } from "solid-js"
import { AlbumFiles, AlbumGrid, MessageContent, MessageThumbnail, ServiceRow, type ContentEnv, type ContentLayout } from "../content"
import {
  CONTENT_SLOT_SECTIONS,
  createMessageTimes,
  editedNote,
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
  /** The minimal message style, with the most width its text has; without it, bubbles. */
  readonly minimal?: ContentLayout["minimal"]
  /** An in-app link in a message: where it goes, or undefined to let the browser follow it. */
  readonly parseAppLink: (href: string) => Destination | undefined
  readonly openDestination: (destination: Destination) => void
  /** Open the viewer's chat with a person. */
  readonly openPerson: (userId: UserID) => void
  /** The pane's message content (media, blocks, buttons, service rows). Without it rows draw text only. */
  readonly content?: ContentEnv
  /** The reply line was activated: go to the replied message. */
  readonly onReplyClick?: (rowId: MessageRowId, messageId: MessageID) => void
  /** A reaction chip: add or remove the viewer's reaction. */
  readonly onReactionClick?: (rowId: MessageRowId, reaction: ReactionSummary) => void
  readonly onAckClick?: (rowId: MessageRowId) => void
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

/** When a reaction was given, for the list of who reacted: "Today, 2:29 PM" (Mac `MessageReactionsView.timestampString`). */
export const reactionTimes = (timeZone: string): ((seconds: number) => string) => {
  const formatter = formatterFor(timeZone)
  return (seconds) => `${formatter.dayLabel(seconds).text}, ${formatter.time(seconds)}`
}

/** What a message's menu says at its end: when it was edited. */
export const messageNotes = (timeZone: string): ((message: MessageRow | undefined) => readonly string[]) => {
  const times = createMessageTimes(formatterFor(timeZone))
  return (message) => [editedNote(message, times)].filter((note) => note !== undefined)
}

export const createRenderItem = (options: RenderItemOptions): ((item: Accessor<TimelineItem>) => JSX.Element) => {
  const formatter = formatterFor(options.timeZone)
  const env = options.minimal && options.content ? { ...options.content, layout: { ...options.content.layout, minimal: options.minimal } } : options.content
  const context: MessageRowContext = {
    ...(options.minimal ? { minimal: true } : {}),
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
      ...(options.onAckClick ? { onAckClick: options.onAckClick } : {}),
    },
    ...(options.actions ? { actions: options.actions } : {}),
    ...(options.highlightRangesFor ? { highlightRangesFor: options.highlightRangesFor } : {}),
    ...(options.emojiEngine ? { emojiEngine: options.emojiEngine } : {}),
    ...(options.viewerId !== undefined ? { viewerId: options.viewerId } : {}),
    personFor: (userId) => {
      const user = options.store.row("user", userId).get() as UserRow | undefined
      return user && presentSender(user)
    },
    ...(env
      ? {
          replyPicture: (message: () => MessageRow) => <MessageThumbnail message={message()} env={env} />,
          content: slottedContent(
            (message: () => MessageRow, slot: ContentSlot, slotOptions: ContentRenderOptions) => (
              <ContentSlotItem
                message={message()}
                slot={slot}
                env={env}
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
            env={env}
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

/** A message with its sender, read from the sender's own user row; a service message as a centered line. */
function ChatMessageItem(props: {
  item: MessageItem
  context: MessageRowContext
  store: ViewStore
  env: ContentEnv | undefined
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
      <Match when={props.env && isServiceRow(message(), props.env) ? props.env : undefined}>
        {(env) => <ServiceRow message={message()} env={env()} />}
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
      startsDay={props.item.startsDay}
      context={props.context}
      sender={sender()}
      reply={props.reply}
      via={via()}
    />
  )
}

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

/** Whether a message draws as a service row (a centered line) rather than a message row. */
const isServiceRow = (message: MessageRow, env: ContentEnv): boolean => {
  if (message.service === undefined) return false
  const sender = env.names.user?.(message.fromId)?.name
  return serviceRowModel(message, sender ? { sender } : {}) !== undefined
}

/** One content slot of a message row, or of an album: its photos and videos as one mosaic, its files. */
function ContentSlotItem(props: { message: MessageRow; slot: ContentSlot; env: ContentEnv; highlightRanges?: FindRanges }) {
  const album = () => (props.slot === "picture" || props.slot === "file" ? albumOfBubble.get(props.message) : undefined)
  return (
    <Show
      when={album()}
      fallback={
        <MessageContent
          message={props.message}
          env={props.env}
          sections={CONTENT_SLOT_SECTIONS[props.slot]}
          {...(props.highlightRanges ? { highlightRanges: props.highlightRanges } : {})}
        />
      }
    >
      {(rows) => (
        <Show when={props.slot === "picture"} fallback={<AlbumFiles rows={rows()} env={props.env} />}>
          <AlbumGrid rows={rows()} env={props.env} />
        </Show>
      )}
    </Show>
  )
}
