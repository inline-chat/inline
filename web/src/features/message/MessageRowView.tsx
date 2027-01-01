/**
 * One message in the timeline: in the Mac app's default style, a bubble,
 * here; in its minimal style in `MinimalRow.tsx`.
 * Pure: everything it shows comes in through props; it reads no store. A row
 * may instead be given its row signal (`MessageRowSignalView`), so a change
 * to one message updates that one row.
 *
 * Rules a caller keeps: stable `context` (create it once above
 * the list), presentation objects from the cached helpers in
 * `presentation.ts`, and no vertical margins around rows.
 */

import * as stylex from "@stylexjs/stylex"
import type { MessageRow, MessageRowId, ReactionSummary } from "@inline/core-protocol"
import type { MessageID, UserID } from "@inline/ids"
import type { ReadSignal } from "@inline/reactive"
import type { TextDocument, ViaModel } from "@inline/chat-ui"
import type { MessageTextHandlers } from "@inline/chat-ui/solid"
import { Avatar, sx } from "@inline/ui/solid"
import { PIN_ATTRIBUTE } from "../timeline/sticky-attributes"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { createMemo, Show } from "solid-js"
import type { ShownAcks } from "./ack-motion"
import { AckPill } from "./AckPill"
import type { MessageActionsController } from "./actions"
import type { MessageRowContentSource } from "./content-slots"
import type { FindRanges } from "./find"
import { StateIcon } from "./icons"
import type { BubbleKind } from "./layout"
import { editedNote, type MessageTimes, type ReplyPresentation, type SenderPresentation } from "./presentation"
import type { EmojiEngine } from "../emoji/engine"
import { MinimalRow } from "./MinimalRow"
import { QuickActions } from "./QuickActions"
import { createRowParts, Reactions, ReplyLine, rowFlash, RowText, SenderName } from "./RowParts"
import { shownState, statePresentation } from "./state"

// ---------------------------------------------------------------------------
// Props

export type MessageRowHandlers = MessageTextHandlers & {
  /** The reply line was activated: jump to the replied-to message. */
  readonly onReplyClick?: (rowId: MessageRowId, messageId: MessageID) => void
  /** A reaction chip was activated. `reaction.mine` says whether this removes or adds. */
  readonly onReactionClick?: (rowId: MessageRowId, reaction: ReactionSummary) => void
  /** The pill of those who acked was activated: ack the message, or take it back. */
  readonly onAckClick?: (rowId: MessageRowId) => void
  /** The sender's name or avatar was clicked. */
  readonly onSenderClick?: (userId: UserID) => void
}

/**
 * What every row of one list shares. Create it once above the list and keep
 * its identity: a new context updates every row.
 */
export type MessageRowContext = {
  readonly times: MessageTimes
  /** The minimal message style; without it, bubbles. `content` is then given the same (`ContentLayout.minimal`). */
  readonly minimal?: boolean
  /** A direct message chat: in bubbles, no names or avatars. */
  readonly isDM: boolean
  /**
   * The interface direction. When set, each row writes it as its own `dir`,
   * so no ancestor (a `dir="auto"` container, say) can make a row follow its
   * message's text. Rows never take the text's direction either way.
   */
  readonly interfaceDir?: "ltr" | "rtl"
  readonly handlers: MessageRowHandlers
  /** Hover and focus quick actions and the context menu. Without it, rows show neither. */
  readonly actions?: MessageActionsController
  /**
   * Everything beyond the text (media, rich blocks, link previews, bot
   * buttons, the reply summary), in the slots of `content-slots.ts`.
   * Build it with `slottedContent(render)` and keep its identity. Its plan can
   * replace the row's text (rich blocks) and drop the bubble (stickers).
   * Content must have its final size in the first frame
   * (`timeline-and-composer.md`, "Media in the timeline").
   *
   * A slot's content is built once while the plan keeps the slot; `render`
   * gets a function that reads the current message, so a new copy of the
   * message updates the content in place. A slot the plan drops is disposed.
   */
  readonly content?: MessageRowContentSource<JSX.Element>
  /**
   * Find in chat: a per-row signal of UTF-16 `[start, end)` ranges into the
   * message text to mark persistently, or undefined for rows that can never
   * have one. Use `FindHighlights.rangesFor`: rows without a match read
   * undefined and do not update when the active match moves.
   */
  readonly highlightRangesFor?: (rowId: MessageRowId) => ReadSignal<FindRanges | undefined> | undefined
  /**
   * Emoji names for the reaction chips' accessible names ("thumbs up, 3,
   * including you"): the emoji feature's `services.loader.engine`. Until it
   * has loaded, or without it, a chip is named by its emoji. Shared by all
   * rows: its one change (the data arriving) updates the rows with reactions.
   */
  readonly emojiEngine?: ReadSignal<EmojiEngine | undefined>
  /** A person who reacted, for their face on the chip and their name in its tooltip. Tracked. */
  readonly personFor?: (userId: UserID) => SenderPresentation | undefined
  /** The small picture of the message a reply answers, beside its line (`ReplyPresentation.pictured`). */
  readonly replyPicture?: (message: () => MessageRow) => JSX.Element
  /** The viewer's user ID, so the tooltip says "You". */
  readonly viewerId?: string
}

export type MessageRowViewProps = {
  readonly message: MessageRow
  /** First message of a sender run (shows the name). */
  readonly firstInGroup: boolean
  /** Last message of a sender run (shows the avatar and the tail). */
  readonly lastInGroup: boolean
  /** A day row stands right above it: less room there in the minimal style. */
  readonly startsDay?: boolean
  readonly context: MessageRowContext
  /** The sender, from `presentSender`. Needed for others' messages in group chats, and for everyone's in the minimal style. */
  readonly sender?: SenderPresentation
  /** The reply line, from `presentReply`, when `message.replyToMessageId` is set. */
  readonly reply?: ReplyPresentation
  /** The agent or bot that sent it for the sender, from `presentVia`: named before the time of a run's last message. */
  readonly via?: ViaModel
  /** Flash the row once ("jumped to this message"). Pass a new number for each flash; undefined for none. */
  readonly highlight?: number
  /** The timeline item key, written as `data-timeline-key`. */
  readonly itemKey?: string
}

/** Words without a line break. They may still wrap; the layout puts the time under them then. */
const isOneLine = (document: TextDocument): boolean =>
  document.blocks.length === 1 && document.blocks[0]?.kind === "paragraph" && !document.text.includes("\n")

// ---------------------------------------------------------------------------
// Row

/**
 * A message row. Runs once; a new `message` object updates only the parts
 * whose values changed (the text keeps its document while the text and
 * entities are the same, see `text-memo.ts`).
 */
export function MessageRowView(props: MessageRowViewProps) {
  return (
    <Show when={props.context.minimal} fallback={<BubbleRow {...props} />}>
      <MinimalRow {...props} />
    </Show>
  )
}

function BubbleRow(props: MessageRowViewProps) {
  const { active, plan, text, hasText, hasReply, unsupported, layout, reactions, hasReactions, acks, marked, forward, picture, file, blocks, below, outside } =
    createRowParts(props)
  const bubble = (): BubbleKind => layout().bubble
  /** Large emoji, what they answer, their time and their reactions each stand on the message's side. */
  const emojiSide = () => (layout().emoji === "none" ? undefined : layout().side)

  /** Nothing but a picture (and what it answers): the time lies on it, and reactions stand under it. */
  const pictureAlone = createMemo(
    () => picture() !== null && !hasText() && file() === null && blocks() === null && below() === null && !unsupported(),
  )
  /** The picture reaches to the bubble's edges. A sticker has an outline of its own. */
  const framed = () => picture() !== null && bubble() !== "none" && plan()?.sticker !== true
  /** Its speed, or that it cannot be played, stands under its line: the same room over words as over the time. */
  const voice = () => props.message.media?.kind === "voice"
  /** Something stands under the bubble. The avatar stays beside the bubble's bottom, where the tail points. */
  const reactionsUnder = () => hasReactions() && pictureAlone()
  const under = () => outside() !== null || reactionsUnder()
  /** One line of words has the time beside it. Anything else has the time under it, on a line of its own. */
  const timeUnder = createMemo(() => {
    const content = hasText() ? text() : null
    return content === null || below() !== null || !isOneLine(content.document)
  })
  // A run is one person's, sent one way (`canGroup`): saying so once, at its end, is enough.
  const via = () => (props.lastInGroup ? props.via : undefined)

  return (
    <div
      data-message-row={props.message.id}
      data-message-id={props.message.messageId}
      data-timeline-key={props.itemKey}
      dir={layout().rowDir}
      data-state={props.message.state}
      role="article"
      {...sx(
        styles.row,
        props.firstInGroup && styles.rowFirst,
        under() && styles.rowOver,
        under() && layout().reserveAvatar && styles.rowOverAvatar,
        under() && layout().side === "end" && styles.rowOverEnd,
        rowFlash(props.highlight),
      )}
    >
      <Show when={layout().reserveAvatar}>
        <div {...stylex.attrs(styles.avatarColumn)}>
          <Show when={layout().showAvatar ? props.sender : undefined}>
            {(sender) => (
              // The timeline keeps it in sight while the rest of its group is (`timeline/sticky.tsx`).
              // Its click is the name's, which the keyboard and a screen reader reach.
              <div
                {...{ [PIN_ATTRIBUTE]: "" }}
                onClick={() => props.context.handlers.onSenderClick?.(sender().userId)}
                {...sx(styles.avatarPin, !!props.context.handlers.onSenderClick && styles.clickable)}
              >
                <Avatar name={sender().fullName} seed={sender().seed} src={sender().photoUrl} transparent={sender().photoTransparent} size="regular" />
              </div>
            )}
          </Show>
        </div>
      </Show>
      <div {...sx(styles.column, layout().side === "end" && styles.columnEnd, under() && styles.columnOver)}>
        <Show when={layout().showName ? props.sender : undefined}>
          {(sender) => <SenderName sender={sender()} onClick={props.context.handlers.onSenderClick} style={styles.name} />}
        </Show>
        <div
          data-message-bubble=""
          {...sx(
            styles.bubble,
            bubbleStyles[bubble()],
            framed() && styles.bubbleFramed,
            under() && (framed() ? styles.bubbleFramedOver : styles.bubbleOver),
          )}
        >
          <Show when={forward() !== null}>
            <div {...sx(styles.forward, framed() && styles.headFramed)}>{forward()}</div>
          </Show>
          <Show when={hasReply()}>
            <ReplyLine
              rowId={props.message.id}
              reply={props.reply}
              fallbackId={props.message.replyToMessageId}
              bubble={bubble()}
              picture={props.context.replyPicture}
              onClick={props.context.handlers.onReplyClick}
              style={[framed() && styles.headFramed, emojiSide() === "start" && styles.replyStart, emojiSide() === "end" && styles.sideEnd]}
            />
          </Show>
          <Show when={picture() !== null}>
            <div
              {...sx(
                styles.picture,
                framed() && styles.pictureFramed,
                bubble() === "none" && layout().side === "end" && styles.pictureEnd,
                framed() && forward() === null && !hasReply() && styles.pictureFirst,
                !pictureAlone() ? styles.pictureOverWords : framed() && styles.pictureLast,
              )}
            >
              {picture()}
              <Show when={pictureAlone()}>
                <Meta message={props.message} acks={acks()} context={props.context} via={via()} bubble={bubble()} place={framed() ? "framedPicture" : "picture"} />
              </Show>
            </div>
          </Show>
          <Show when={file() !== null}>
            <div {...sx(styles.slot, hasText() && !voice() ? styles.fileOverWords : styles.fileOverTime)}>{file()}</div>
          </Show>
          <Show when={blocks() !== null}>
            <div {...stylex.attrs(styles.slot)}>{blocks()}</div>
          </Show>
          <Show when={unsupported()}>
            <p {...sx(styles.unsupported, bubble() === "outgoing" && styles.unsupportedOutgoing)}>
              This message has content this version of Inline can’t show.
            </p>
          </Show>
          <Show when={!pictureAlone()}>
            <div
              {...sx(
                styles.body,
                timeUnder() && styles.bodyStacked,
                bubble() === "none" && styles.bodyPlain,
                emojiSide() === "start" && styles.sideStart,
                emojiSide() === "end" && styles.sideEnd,
              )}
            >
              <Show when={hasText() ? text() : null}>
                {(content) => <RowText document={marked(content().document)} layout={layout()} handlers={props.context.handlers} style={styles.text} />}
              </Show>
              {/* Link previews and the reply thread's summary, then the time on a line of its own. */}
              <Show when={below() !== null}>
                <div {...sx(styles.slotBelow, (hasText() || blocks() !== null) && styles.slotBelowAfterWords)}>{below()}</div>
              </Show>
              <Show when={!hasReactions() || layout().emoji !== "none"}>
                <Meta
                  message={props.message}
                  acks={acks()}
                  context={props.context}
                  via={via()}
                  bubble={bubble()}
                  place={layout().emoji !== "none" ? "emoji" : timeUnder() ? "under" : "beside"}
                />
              </Show>
            </div>
          </Show>
          {/* The time stands at the end of the last line of reactions when it fits there. */}
          <Show when={hasReactions() && !pictureAlone()}>
            <Reactions message={props.message} shown={reactions()} bubble={bubble()} context={props.context} style={emojiSide() === "end" && styles.sideEnd}>
              <Show when={layout().emoji === "none"}>
                <Meta message={props.message} acks={acks()} context={props.context} via={via()} bubble={bubble()} place="under" />
              </Show>
            </Reactions>
          </Show>
          <Show when={layout().tail}>
            <Tail side={layout().side} bubble={bubble()} />
          </Show>
          <Show when={active()}>
            <QuickActions rowId={props.message.id} controller={props.context.actions!} side={layout().side} inset={layout().reserveAvatar} />
          </Show>
        </div>
        {/* Bot buttons, under the bubble. */}
        <Show when={outside() !== null}>
          <div {...sx(styles.outside, layout().side === "end" && styles.outsideEnd)}>{outside()}</div>
        </Show>
        {/* A picture has no room for its reactions. */}
        <Show when={reactionsUnder()}>
          <Reactions message={props.message} shown={reactions()} bubble="none" context={props.context} style={[styles.reactionsUnder, layout().side === "end" && styles.reactionsUnderEnd]} />
        </Show>
      </div>
    </div>
  )
}

/**
 * A row bound to its row signal: a change to this message updates this row
 * only, and a change to the list touches no rows. Renders nothing while the
 * row is missing.
 */
export function MessageRowSignalView(
  props: Omit<MessageRowViewProps, "message"> & { readonly row: ReadSignal<MessageRow | undefined> },
) {
  return (
    <Show when={props.row.get()}>
      {(message) => (
        <MessageRowView
          message={message()}
          firstInGroup={props.firstInGroup}
          lastInGroup={props.lastInGroup}
          startsDay={props.startsDay}
          context={props.context}
          sender={props.sender}
          reply={props.reply}
          via={props.via}
          highlight={props.highlight}
          itemKey={props.itemKey}
        />
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Parts

/**
 * Where the time stands: beside one line of words, under anything longer, on
 * a picture without words (which reaches the bubble's edges or has no
 * bubble), or under emoji without a bubble. On the last three it has a ground
 * of its own.
 */
type TimePlace = "beside" | "under" | "framedPicture" | "picture" | "emoji"

/** What sent the message for its sender, "edited", the time and the sending state, then who acked it. */
function Meta(props: {
  message: MessageRow
  acks: ShownAcks
  context: MessageRowContext
  via: ViaModel | undefined
  bubble: BubbleKind
  place: TimePlace
}) {
  const times = () => props.context.times
  const state = () => statePresentation(shownState(props.message), props.message.out)
  const inWords = () => props.place === "beside" || props.place === "under"
  /** Right on the chat, where nothing dark is needed behind it. */
  const onChat = () => props.place === "emoji"
  // The last on the line stands off the edge.
  const place = () => (!inWords() || props.bubble !== "none") && metaPlaces[props.place]
  return (
    <span {...stylex.attrs(styles.metaLine)}>
      <span
        {...sx(
          styles.meta,
          inWords() ? metaTones[props.bubble] : onChat() ? styles.metaOnChat : styles.metaPill,
          state()?.tone === "danger" && ((inWords() || onChat()) && props.bubble === "none" ? styles.metaDanger : styles.metaDangerOnColor),
          place(),
          props.acks.acks !== undefined && styles.metaBeforeAck,
        )}
        onPointerEnter={(event) => {
          // The tooltip is formatted on first hover, not while rendering.
          if (!event.currentTarget.title) event.currentTarget.title = times().tooltip(props.message.date)
        }}
      >
        {/* A message that was not sent was not sent through anything. */}
        <Show when={state()?.insteadOfTime === undefined ? props.via : undefined}>
          {(via) => (
            <>
              <span title={via().tooltip} {...stylex.attrs(styles.via)}>
                {via().label}
              </span>
              <span aria-hidden="true">·</span>
            </>
          )}
        </Show>
        <Show when={props.message.editDate !== undefined}>
          <span
            onPointerEnter={(event) => {
              // Each time: it may have been edited again.
              event.currentTarget.title = editedNote(props.message, times()) ?? ""
            }}
            {...stylex.attrs(styles.edited)}
          >
            edited
          </span>
        </Show>
        <span>{state()?.insteadOfTime ?? times().time(props.message.date)}</span>
        <Show when={state()}>
          {(state) => (
            <span
              role="img"
              aria-label={state().label}
              title={state().label}
              data-glyph={state().glyph}
              {...stylex.attrs(styles.glyph)}
            >
              <StateIcon glyph={state().glyph} />
            </span>
          )}
        </Show>
      </span>
      <Show when={props.acks.acks}>
        {(acks) => (
          <AckPill
            acks={acks()}
            arrival={props.acks.arrival}
            surface={onChat() ? "page" : !inWords() ? "overlay" : props.bubble === "outgoing" ? "accent" : "plain"}
            out={props.message.out}
            viewerId={props.context.viewerId}
            personFor={props.context.personFor}
            onClick={props.context.handlers.onAckClick && (() => props.context.handlers.onAckClick?.(props.message.id))}
            style={place() ? ackPlaces[props.place] : undefined}
          />
        )}
      </Show>
    </span>
  )
}

/**
 * The bubble's tail at its bottom corner (Mac `MessageBubbleTailGeometry`),
 * mirrored per side and direction. The bubble's corner radius is 100 units:
 * the drawing covers the corner and what sticks out of it.
 */
function Tail(props: { side: "start" | "end"; bubble: BubbleKind }) {
  return (
    <svg
      viewBox="0 0 134 100"
      aria-hidden="true"
      {...stylex.attrs(
        styles.tail,
        props.side === "end" ? styles.tailEnd : styles.tailStart,
        props.bubble === "outgoing" ? styles.tailOutgoing : styles.tailIncoming,
      )}
    >
      <path d="M100 0V22C100 63 100 83.5 131.7 98.6Q133.5 99.5 131.5 99.5C109 100 85 99 67.6 83.5Q62 78.5 55.9 82.9L0 0Z" fill="currentColor" />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// Styles

// The bubble's own measures grow with its text (`ChatTypography.scaled`): what each is at 13px text, the default.
const BUBBLE_INSET_INLINE = `calc(${chatText.messageFontSize} * 11 / 13)` // Theme.messageBubbleContentHorizontalInset
const BUBBLE_INSET_TOP = `calc(${chatText.messageFontSize} * 6 / 13)` // Theme.messageTextOnlyVerticalInsets
// One less: a line of text has its odd pixel under its letters, and the time ends here (MessageTimeAndState).
const BUBBLE_INSET_BOTTOM = `calc(${chatText.messageFontSize} * 5 / 13)`
const BUBBLE_RADIUS = `calc(${chatText.messageFontSize} * 15 / 13)` // Theme.messageBubbleCornerRadius: half a line's bubble, and 1
const TIME_OUTDENT = `calc(${chatText.messageFontSize} * -3 / 13)`
const SIDE_PADDING = "16px" // Theme.messageSidePadding
const SAFE_AREA = "50px" // Theme.messageRowSafeAreaInset
const BUBBLE_WIDEST = `calc(${chatText.messageFontSize} * 420 / 13)` // Theme.messageMaxWidth
const BUBBLE_LIMIT = `min(${BUBBLE_WIDEST}, calc(100% - ${SAFE_AREA}))`
// A picture is 320px wide at most (MessageSizeCalculator.maxMediaSide), with a band of the bubble's color on both
// sides (mediaFrameInset). Its corners follow the bubble's, one band further in.
const FRAME = "1px"
const FRAMED_WIDEST = "322px"
const FRAMED_RADIUS = `calc(${BUBBLE_RADIUS} - ${FRAME})`
// Bubbles stand 3px apart (Theme.messageBubbleGap), 8px more above the first of a run (Theme.messageGroupSpacing).
const ROW_ABOVE = "2px"
const ROW_ABOVE_FIRST = "10px"
const ROW_BELOW = "1px"
const AVATAR_GAP = "8px" // Theme.messageHorizontalStackSpacing
const AVATAR_INSET = "2px" // After the side padding: centered over the composer's attach button (ChatLayoutMetrics.leadingControlCenterX)
const AVATAR_COLUMN = "38px" // The avatar, and both of these

const styles = stylex.create({
  row: {
    position: "relative",
    display: "flex",
    // Sideways is a swipe to reply (`swipe-reply.ts`).
    touchAction: "pan-y pinch-zoom",
    alignItems: "stretch",
    paddingInline: SIDE_PADDING,
    paddingBlockStart: ROW_ABOVE,
    paddingBlockEnd: ROW_BELOW,
    boxSizing: "border-box",
    outline: {
      default: "none",
      ":focus-visible": `2px solid ${color.focusRing}`,
    },
    outlineOffset: "-2px",
  },
  rowFirst: { paddingBlockStart: ROW_ABOVE_FIRST },
  // With something under the bubble: one track for the two, as wide as the wider, so buttons reach the bubble's
  // edge, and the avatar beside the lines of the name and the bubble only.
  rowOver: {
    display: "grid",
    gridTemplateColumns: `fit-content(${BUBBLE_LIMIT})`,
    alignContent: "start",
    justifyContent: "start",
    justifyItems: "start",
  },
  rowOverAvatar: { gridTemplateColumns: `auto fit-content(min(${BUBBLE_WIDEST}, calc(100% - ${AVATAR_COLUMN} - ${SAFE_AREA})))` },
  rowOverEnd: { justifyContent: "end", justifyItems: "end" },
  avatarColumn: {
    gridRow: "1 / 3",
    gridColumn: "1",
    display: "flex",
    alignItems: "flex-end",
    flexShrink: 0,
    inlineSize: size.avatar,
    marginInlineStart: AVATAR_INSET,
    marginInlineEnd: AVATAR_GAP,
    userSelect: "none",
  },
  avatarPin: {
    display: "flex",
    position: "relative",
    zIndex: 1,
  },
  column: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    flexGrow: 1,
    minInlineSize: 0,
  },
  columnEnd: { alignItems: "flex-end" },
  // The row places its lines.
  columnOver: { display: "contents" },
  name: { gridRow: "1", gridColumn: "-2 / -1" },
  clickable: { cursor: "pointer" },
  bubble: {
    gridRow: "2",
    gridColumn: "-2 / -1",
    position: "relative",
    // Holds the tail's negative z-index: above the bubble's background, under its content.
    isolation: "isolate",
    display: "flex",
    flexDirection: "column",
    inlineSize: "fit-content",
    maxInlineSize: BUBBLE_LIMIT,
    minInlineSize: 0,
    boxSizing: "border-box",
    paddingInline: BUBBLE_INSET_INLINE,
    paddingBlockStart: BUBBLE_INSET_TOP,
    paddingBlockEnd: BUBBLE_INSET_BOTTOM,
    borderRadius: BUBBLE_RADIUS,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
    // Invisible normally; drawn in forced colors, where backgrounds are dropped.
    outline: "1px solid transparent",
    outlineOffset: "-1px",
  },
  // Words under a picture wrap where the widest picture ends.
  bubbleFramed: { maxInlineSize: `min(${FRAMED_WIDEST}, calc(100% - ${SAFE_AREA}))` },
  // The track is the limit already.
  bubbleOver: { maxInlineSize: "100%" },
  bubbleFramedOver: { maxInlineSize: `min(${FRAMED_WIDEST}, 100%)` },
  forward: {
    minInlineSize: 0,
    marginBlockStart: `calc(${chatText.messageFontSize} * -2 / 13)`,
    marginBlockEnd: "2px",
  },
  // As wide as the picture under it, however long it is.
  headFramed: { inlineSize: 0, minInlineSize: "100%" },
  picture: { display: "flex", flexDirection: "column", minInlineSize: 0, maxInlineSize: "100%" },
  pictureEnd: { alignItems: "flex-end" },
  // Its view takes these corners (`border-radius: inherit`).
  pictureFramed: { maxInlineSize: "none", marginInline: `calc(${FRAME} - ${BUBBLE_INSET_INLINE})` },
  pictureFirst: {
    marginBlockStart: `calc(${FRAME} - ${BUBBLE_INSET_TOP})`,
    borderStartStartRadius: FRAMED_RADIUS,
    borderStartEndRadius: FRAMED_RADIUS,
  },
  pictureLast: {
    marginBlockEnd: `calc(${FRAME} - ${BUBBLE_INSET_BOTTOM})`,
    borderEndStartRadius: FRAMED_RADIUS,
    borderEndEndRadius: FRAMED_RADIUS,
  },
  // Theme.messageTextAndPhotoSpacing, MessageSizeCalculator.captionedMediaMinWidth.
  pictureOverWords: { marginBlockEnd: "10px", minInlineSize: "170px" },
  slot: { minInlineSize: 0, maxInlineSize: "100%" },
  fileOverWords: { marginBlockEnd: "10px" },
  fileOverTime: { marginBlockEnd: "8px" },
  slotBelow: { minInlineSize: 0, marginBlockEnd: "3px" },
  slotBelowAfterWords: { marginBlockStart: "6px" },
  outside: {
    gridRow: "3",
    gridColumn: "-2 / -1",
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    justifySelf: "stretch",
    marginBlockStart: space.xs,
    minInlineSize: 0,
  },
  outsideEnd: { alignItems: "flex-end" },
  unsupported: {
    marginBlock: 0,
    marginBlockEnd: space.xxs,
    fontStyle: "italic",
    color: color.secondaryLabel,
  },
  unsupportedOutgoing: { color: "rgb(255 255 255 / 0.75)" },
  // Words and the time beside them; words that wrap take the whole line, and the time goes under them.
  body: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    columnGap: space.xs,
    minInlineSize: 0,
  },
  bodyStacked: { flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch" },
  bodyPlain: { flexDirection: "column", alignItems: "flex-end" },
  sideStart: { alignSelf: "flex-start", alignItems: "flex-start" },
  sideEnd: { alignSelf: "flex-end" },
  replyStart: { alignSelf: "flex-start" },
  // All the room there is on a line shared with the time: `metaBeside` counts on it.
  text: { flexGrow: 100_000, flexShrink: 1, flexBasis: "auto" },
  metaLine: { display: "flex", justifyContent: "flex-end", flexGrow: 1, flexShrink: 0, maxInlineSize: "100%" },
  meta: {
    display: "inline-flex",
    alignItems: "center",
    gap: "3px",
    minInlineSize: 0,
    blockSize: "1.3em",
    // The iPhone app's 11 for a finger.
    fontSize: { default: "10px", "@media (pointer: coarse)": "11px" },
    lineHeight: "1.3em",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    userSelect: "none",
    cursor: "default",
  },
  metaPill: {
    // Over the picture.
    position: "relative",
    paddingInline: "4px",
    borderRadius: "6px",
    backgroundColor: { default: "rgb(0 0 0 / 0.5)", "@media (prefers-contrast: more)": "rgb(0 0 0 / 0.8)" },
    color: { default: "rgb(255 255 255 / 0.8)", "@media (prefers-contrast: more)": "#ffffff" },
  },
  // Under emoji, on the chat: as the Ack pill there, and as tall.
  metaOnChat: {
    blockSize: "calc(1.3em + 3px)",
    paddingInline: "6px",
    borderRadius: "8px",
    backgroundColor: { default: `color-mix(in srgb, ${color.label} 9%, transparent)`, "@media (prefers-contrast: more)": `color-mix(in srgb, ${color.label} 18%, transparent)` },
    color: { default: color.secondaryLabel, "@media (prefers-contrast: more)": color.label },
  },
  metaBeforeAck: { marginInlineEnd: "3px" },
  // A bot's name can be long; the time stays whole.
  via: { minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis" },
  edited: { fontStyle: "italic" },
  glyph: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "12px",
    blockSize: "12px",
    flexShrink: 0,
  },
  // Red is hard to see on the accent color and on a picture; there the word stands out in full white.
  metaDanger: { color: color.destructive },
  metaDangerOnColor: { color: "#ffffff" },
  reactionsUnder: { gridRow: "4", gridColumn: "-2 / -1", justifySelf: "stretch", marginBlockStart: "3px" },
  reactionsUnderEnd: { justifyContent: "flex-end" },
  tail: {
    position: "absolute",
    // The tail reaches 14px into the bubble and the content starts at 11px: painted over it, it cut
    // the first letter of a short message, and the corners of code blocks and reaction chips.
    zIndex: -1,
    insetBlockEnd: 0,
    inlineSize: `calc(${BUBBLE_RADIUS} * 1.34)`,
    blockSize: BUBBLE_RADIUS,
    pointerEvents: "none",
    display: { default: "block", "@media (forced-colors: active)": "none" },
  },
  tailEnd: {
    insetInlineEnd: `calc(${BUBBLE_RADIUS} * -0.34)`,
    transform: { default: null, ":dir(rtl)": "scaleX(-1)" },
  },
  tailStart: {
    insetInlineStart: `calc(${BUBBLE_RADIUS} * -0.34)`,
    transform: { default: "scaleX(-1)", ":dir(rtl)": "none" },
  },
  tailIncoming: { color: color.secondaryBubble },
  tailOutgoing: { color: { default: color.bubble, "@media (prefers-contrast: more)": color.selectedContentBackground } },
})

const bubbleStyles = stylex.create({
  incoming: {
    backgroundColor: color.secondaryBubble,
    color: color.secondaryBubbleText,
    outline: {
      default: "1px solid transparent",
      "@media (prefers-contrast: more)": `1px solid ${color.separator}`,
    },
  },
  outgoing: {
    // The accent bubble is light for white text; more contrast darkens it.
    backgroundColor: { default: color.bubble, "@media (prefers-contrast: more)": color.selectedContentBackground },
    color: "#ffffff",
  },
  none: {
    paddingInline: 0,
    paddingBlock: 0,
    backgroundColor: "transparent",
    color: color.label,
  },
})

const metaPlaces = stylex.create({
  // Under the text the time stands a little nearer the bubble's edge than the text does.
  under: { marginInlineEnd: TIME_OUTDENT },
  // The same when the text beside it wrapped: its line is then wider than any time (100% is that line).
  beside: { marginInlineEnd: `clamp(${TIME_OUTDENT}, calc(160px - 100%), 0px)` },
  // On the picture's bottom corner, 6px and 5px from the bubble's edges. It takes no height, and the picture is as
  // wide as it at least.
  picture: { marginBlockStart: "-18px", marginBlockEnd: "5px", marginInlineEnd: "6px" },
  framedPicture: { marginBlockStart: "-17px", marginBlockEnd: "4px", marginInlineEnd: "5px" },
  // Under the emoji, on the message's side.
  emoji: { marginBlockStart: "1px", marginBlockEnd: "3px" },
})

// The same edges, for a pill 2px taller above and 1px below. Under emoji the time is as tall.
const ackPlaces = stylex.create({
  under: { marginInlineEnd: TIME_OUTDENT },
  beside: { marginInlineEnd: `clamp(${TIME_OUTDENT}, calc(160px - 100%), 0px)` },
  picture: { marginBlockStart: "-20px", marginBlockEnd: "4px", marginInlineEnd: "6px" },
  framedPicture: { marginBlockStart: "-19px", marginBlockEnd: "3px", marginInlineEnd: "5px" },
  emoji: { marginBlockStart: "1px", marginBlockEnd: "3px" },
})

// Mac: tertiaryLabelColor, white at 70% in the accent bubble.
const metaTones = stylex.create({
  incoming: { color: { default: color.tertiaryLabel, "@media (prefers-contrast: more)": color.secondaryLabel } },
  outgoing: { color: { default: "rgb(255 255 255 / 0.7)", "@media (prefers-contrast: more)": "#ffffff" } },
  none: { color: { default: color.tertiaryLabel, "@media (prefers-contrast: more)": color.secondaryLabel } },
})
