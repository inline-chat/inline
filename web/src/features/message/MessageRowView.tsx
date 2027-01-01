/**
 * One message in the timeline, in the Mac app's default (bubble) style.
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
import { type ReadSignal, signal } from "@inline/reactive"
import { attachCurrent } from "@inline/reactive/solid"
import { highlightTextDocument, type TextDocument, type ViaModel } from "@inline/chat-ui"
import { type MessageTextHandlers, MessageText } from "@inline/chat-ui/solid"
import { Avatar, sx } from "@inline/ui/solid"
import { PIN_ATTRIBUTE } from "../timeline/sticky-attributes"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { nextAcks, type ShownAcks } from "./ack-motion"
import { AckPill } from "./AckPill"
import { REACTION_CHIP_ATTRIBUTE, type MessageActionsController } from "./actions"
import type { ContentRenderOptions, ContentSlot, MessageRowContentSource } from "./content-slots"
import type { FindRanges } from "./find"
import { StateIcon } from "./icons"
import { type BubbleKind, rowLayout } from "./layout"
import { editedNote, type MessageTimes, type ReplyPresentation, type SenderPresentation } from "./presentation"
import { reactionChipLabel } from "../emoji/display"
import type { EmojiEngine } from "../emoji/engine"
import {
  lookAtReactions,
  nextReactions,
  playArrival,
  playChange,
  REACTION_COUNT,
  REACTION_EMOJI,
  REACTION_FACE,
  REACTION_SPARKS,
  type ReactionArrival,
  type ShownReactions,
} from "./reaction-motion"
import { reactionChipTooltip, reactionFaces } from "./reactions"
import { QuickActions } from "./QuickActions"
import { shownState, statePresentation } from "./state"
import { outgoingTextClasses, textClasses } from "./text-classes"
import { createMessageTextMemo } from "./text-memo"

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
  /** A direct message chat: no names or avatars. */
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
  readonly context: MessageRowContext
  /** The sender, from `presentSender`. Needed for others' messages in group chats. */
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

const noOptions: ContentRenderOptions = {}

/** Words without a line break. They may still wrap; the layout puts the time under them then. */
const isOneLine = (document: TextDocument): boolean =>
  document.blocks.length === 1 && document.blocks[0]?.kind === "paragraph" && !document.text.includes("\n")

/** A slot's content, or null when there is none: undefined and false count as none too. */
const present = (node: JSX.Element | null | undefined | false): JSX.Element | null =>
  node === undefined || node === false || node === null ? null : node

// ---------------------------------------------------------------------------
// Row

/**
 * A message row. Runs once; a new `message` object updates only the parts
 * whose values changed (the text keeps its document while the text and
 * entities are the same, see `text-memo.ts`).
 */
export function MessageRowView(props: MessageRowViewProps) {
  const textMemo = createMessageTextMemo()
  const active = () => {
    const actions = props.context.actions
    return actions ? actions.isActive(props.message.id).get() : false
  }
  // Of the ID alone: a new copy of the message (a reaction, a bot's update) must not rebuild what reads the ranges.
  const rowId = createMemo(() => props.message.id)
  const findRanges = () => props.context.highlightRangesFor?.(rowId())?.get()
  const marked = (document: TextDocument): TextDocument => {
    const ranges = findRanges()
    return ranges ? highlightTextDocument(document, ranges) : document
  }

  // Interned: the same object while the row's content shape is the same.
  const plan = createMemo(() => props.context.content?.plan(props.message) ?? null)
  // Rich blocks are the text: the content draws it, the row does not.
  const text = createMemo(() => (plan()?.blocks ? null : textMemo.read(props.message)))
  const hasReply = () => props.message.replyToMessageId !== undefined
  const unsupported = () => props.message.hasUnsupportedContent === true
  const hasText = () => {
    const content = text()
    return content !== null && content.document.blocks.length > 0
  }
  const layout = createMemo(() => {
    const content = text()
    const shape = plan()
    return rowLayout({
      out: props.message.out,
      isDM: props.context.isDM,
      firstInGroup: props.firstInGroup,
      lastInGroup: props.lastInGroup,
      emoji: content?.emoji ?? "none",
      hasExtras: hasReply() || shape !== null || unsupported(),
      noBubble: shape?.noBubble === true,
      textDir: content?.document.dir,
      interfaceDir: props.context.interfaceDir,
    })
  })
  const bubble = (): BubbleKind => layout().bubble

  const reactions = createMemo((previous?: ShownReactions) => nextReactions(previous, props.message.reactions))
  const hasReactions = () => reactions().list.length > 0
  const acks = createMemo((previous?: ShownAcks) => nextAcks(previous, props.message.acks))

  // Slots, each built in its own memo so a change to one (find ranges move)
  // rebuilds that slot alone. A slot reads the message through `current`, so
  // a new copy of the message updates the slot's content in place.
  const current = () => props.message
  const slot = (name: ContentSlot) =>
    createMemo(() => {
      const source = props.context.content
      if (!source || !plan()?.[name]) return null
      // The blocks draw the text, so they get the find ranges; otherwise the row's own text does.
      const ranges = name === "blocks" ? findRanges() : undefined
      return present(source.render(current, name, ranges ? { highlightRanges: ranges } : noOptions))
    })
  const forward = slot("forward")
  const picture = slot("picture")
  const file = slot("file")
  const blocks = slot("blocks")
  const below = slot("below")
  const outside = slot("outside")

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
  const flash = () => (props.highlight === undefined ? null : props.highlight % 2 === 0 ? styles.flashEven : styles.flashOdd)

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
        flash(),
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
          {(sender) => <SenderName sender={sender()} onClick={props.context.handlers.onSenderClick} />}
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
              framed={framed()}
              picture={props.context.replyPicture}
              onClick={props.context.handlers.onReplyClick}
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
            <div {...sx(styles.body, timeUnder() && styles.bodyStacked, bubble() === "none" && styles.bodyPlain)}>
              <Show when={hasText() ? text() : null}>
                {(content) => (
                  // The message's direction applies here and nowhere above: the row,
                  // avatar, name, bubble, time and reactions follow the interface.
                  <div dir={layout().textDir} {...sx(styles.text, emojiStyles[layout().emoji])}>
                    <MessageText
                      document={marked(content().document)}
                      classNames={bubble() === "outgoing" ? outgoingTextClasses : textClasses}
                      onMention={props.context.handlers.onMention}
                      onThreadRef={props.context.handlers.onThreadRef}
                      canActivate={props.context.handlers.canActivate}
                      onBotCommand={props.context.handlers.onBotCommand}
                      onAppLink={props.context.handlers.onAppLink}
                      onExternalLink={props.context.handlers.onExternalLink}
                    />
                  </div>
                )}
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
            <Reactions message={props.message} shown={reactions()} bubble={bubble()} context={props.context}>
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
          <Reactions message={props.message} shown={reactions()} bubble="none" under={layout().side} context={props.context} />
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

function SenderName(props: { sender: SenderPresentation; onClick: ((userId: UserID) => void) | undefined }) {
  return (
    <button
      type="button"
      disabled={!props.onClick}
      onClick={() => props.onClick?.(props.sender.userId)}
      {...sx(styles.name, dynamic.nameColor(props.sender.color))}
    >
      {/* The name keeps its own glyph order; its place follows the interface. */}
      <bdi>{props.sender.name}</bdi>
    </button>
  )
}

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
  // The last on the line stands off the edge.
  const place = () => (!inWords() || props.bubble !== "none") && metaPlaces[props.place]
  return (
    <span {...stylex.attrs(styles.metaLine)}>
      <span
        {...sx(
          styles.meta,
          inWords() ? metaTones[props.bubble] : styles.metaPill,
          state()?.tone === "danger" && (inWords() && props.bubble === "none" ? styles.metaDanger : styles.metaDangerOnColor),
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
            surface={!inWords() ? "overlay" : props.bubble === "outgoing" ? "accent" : "plain"}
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

function ReplyLine(props: {
  rowId: MessageRowId
  reply: ReplyPresentation | undefined
  fallbackId: MessageID | undefined
  bubble: BubbleKind
  /** Above a picture that reaches the bubble's edges. */
  framed: boolean
  picture: MessageRowContext["replyPicture"]
  onClick: MessageRowHandlers["onReplyClick"]
}) {
  const target = () => props.reply?.messageId ?? props.fallbackId
  const outgoing = () => props.bubble === "outgoing"
  const accent = () => (outgoing() ? "#ffffff" : (props.reply?.color ?? color.accent))
  return (
    <button
      type="button"
      disabled={!props.onClick || target() === undefined}
      onClick={() => {
        const id = target()
        if (id !== undefined) props.onClick?.(props.rowId, id)
      }}
      {...sx(styles.reply, props.framed && styles.headFramed, outgoing() ? styles.replyOutgoing : dynamic.replyTint(accent()))}
    >
      <span aria-hidden="true" {...sx(styles.replyBar, dynamic.background(accent()))} />
      <Show when={props.reply?.pictured}>{(message) => props.picture?.(message)}</Show>
      <span {...stylex.attrs(styles.replyLines)}>
        <span {...sx(styles.replyName, dynamic.color(accent()))}>
          <bdi>{props.reply?.senderName ?? "Reply"}</bdi>
        </span>
        {/* Isolated, not `dir`: the quoted text keeps its glyph order but aligns with the interface. */}
        <span {...stylex.attrs(styles.replyText, props.reply?.missing !== false && styles.replyMissing)}>
          <bdi>{props.reply?.text ?? "Original message"}</bdi>
        </span>
      </span>
    </button>
  )
}

function Reactions(props: {
  message: MessageRow
  shown: ShownReactions
  bubble: BubbleKind
  context: MessageRowContext
  /** They stand under the bubble, on this side of the row. */
  under?: "start" | "end"
  /** The time, at the end of their last line. */
  children?: JSX.Element
}) {
  const engine = () => (props.context.emojiEngine ?? noEngine).get()
  const outgoing = () => props.bubble === "outgoing"
  const arrival = (emoji: string) => {
    const came: ReactionArrival | undefined = props.shown.arrivals.get(emoji)
    if (!came) return undefined
    const context = { viewerId: props.context.viewerId, out: props.message.out, onAccent: outgoing() }
    return (chip: HTMLButtonElement) => playArrival(chip, came, context)
  }
  let line: HTMLDivElement | undefined
  const attachLine = attachCurrent<HTMLDivElement>(() => {
    const { arrivals } = props.shown
    // The chips are still as they were here; they change before the rest runs.
    const before = lookAtReactions(line)
    return before && ((element) => playChange(element, before, arrivals))
  })
  return (
    <div
      ref={(element: HTMLDivElement) => {
        line = element
        attachLine(element)
      }}
      {...sx(styles.reactions, props.under !== undefined && styles.reactionsUnder, props.under === "end" && styles.reactionsUnderEnd)}
    >
      <div role="group" aria-label="Reactions" {...stylex.attrs(styles.chips)}>
        <For each={props.shown.list} keyed={(reaction) => reaction.emoji}>
          {(reaction) => (
            <button
              ref={attachCurrent<HTMLButtonElement>(() => arrival(reaction().emoji))}
              type="button"
              // "You reacted": pressed, and drawn in the accent (or the outgoing bubble's contrast) fill.
              aria-pressed={reaction().mine ? "true" : "false"}
              aria-label={reactionChipLabel(reaction(), engine())}
              title={reactionChipTooltip(reaction(), (userId) => props.context.personFor?.(userId)?.fullName, props.context.viewerId)}
              data-mine={reaction().mine || undefined}
              {...{ [REACTION_CHIP_ATTRIBUTE]: reaction().emoji }}
              onClick={() => props.context.handlers.onReactionClick?.(props.message.id, reaction())}
              {...sx(
                styles.chip,
                outgoing()
                  ? reaction().mine
                    ? styles.chipOutgoingMine
                    : styles.chipOutgoing
                  : reaction().mine
                    ? styles.chipMine
                    : styles.chipIncoming,
              )}
            >
              <span aria-hidden="true" {...{ [REACTION_EMOJI]: "" }} {...stylex.attrs(styles.chipEmoji)}>
                {reaction().emoji}
              </span>
              <Show
                when={reactionFaces(reaction()).length > 0}
                fallback={
                  <span aria-hidden="true" {...{ [REACTION_COUNT]: "" }} {...stylex.attrs(styles.chipCount)}>
                    {reaction().count}
                  </span>
                }
              >
                <span aria-hidden="true" {...stylex.attrs(styles.chipFaces)}>
                  <For each={reactionFaces(reaction())}>
                    {(userId) => {
                      const person = () => props.context.personFor?.(userId)
                      return (
                        <span {...{ [REACTION_FACE]: userId }} {...stylex.attrs(styles.chipFace)}>
                          <Avatar
                            name={person()?.fullName ?? ""}
                            seed={person()?.seed ?? userId}
                            src={person()?.photoUrl}
                            transparent={person()?.photoTransparent}
                            size="small"
                          />
                        </span>
                      )
                    }}
                  </For>
                </span>
              </Show>
            </button>
          )}
        </For>
      </div>
      <span aria-hidden="true" {...{ [REACTION_SPARKS]: "" }} {...stylex.attrs(styles.sparks)} />
      {props.children}
    </div>
  )
}

const noEngine: ReadSignal<EmojiEngine | undefined> = signal<EmojiEngine | undefined>(undefined)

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

// Two keyframes that look the same but differ in text (StyleX names keyframes
// by content): alternating between them restarts the animation for each new
// highlight without remounting the row.
const flashOdd = stylex.keyframes({
  "0%": { backgroundColor: `color-mix(in srgb, ${color.accent} 20%, transparent)` },
  "70%": { backgroundColor: `color-mix(in srgb, ${color.accent} 20%, transparent)` },
  "100%": { backgroundColor: "transparent" },
})
const flashEven = stylex.keyframes({
  "0%": { backgroundColor: `color-mix(in srgb, ${color.accent} 20%, transparent)` },
  "70%": { backgroundColor: `color-mix(in srgb, ${color.accent} 20%, transparent)` },
  "100%": { backgroundColor: "rgb(0 0 0 / 0)" },
})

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
  flashOdd: {
    animationName: flashOdd,
    animationDuration: "1.6s",
    animationTimingFunction: { default: "ease-out", "@media (prefers-reduced-motion: reduce)": "step-end" },
  },
  flashEven: {
    animationName: flashEven,
    animationDuration: "1.6s",
    animationTimingFunction: { default: "ease-out", "@media (prefers-reduced-motion: reduce)": "step-end" },
  },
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
  name: {
    gridRow: "1",
    gridColumn: "-2 / -1",
    display: "block",
    maxInlineSize: "100%",
    blockSize: "calc(16em / 12)",
    paddingBlock: 0,
    paddingInlineStart: "5px",
    paddingInlineEnd: 0,
    boxSizing: "border-box",
    borderStyle: "none",
    borderRadius: "3px",
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    lineHeight: "calc(16em / 12)",
    textAlign: "start",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    userSelect: "none",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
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
  // What Settings › Message Text changes; the name, the time and the chips keep their sizes.
  text: {
    // All the room there is on a line shared with the time: `metaBeside` counts on it.
    flexGrow: 100_000,
    flexShrink: 1,
    flexBasis: "auto",
    minInlineSize: 0,
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
    overflowWrap: "anywhere",
  },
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
  reply: {
    display: "flex",
    alignItems: "stretch",
    gap: "6px",
    alignSelf: "stretch",
    minInlineSize: 0,
    // Two lines, and 4px above and below.
    blockSize: "calc(26em / 12 + 8px)",
    marginBlockEnd: `calc(${chatText.messageFontSize} * 3 / 13)`,
    paddingBlock: space.xs,
    paddingInline: space.sm,
    boxSizing: "border-box",
    borderStyle: "none",
    borderRadius: radius.control,
    fontFamily: "inherit",
    fontSize: font.sizeCallout,
    lineHeight: "calc(13em / 12)",
    textAlign: "start",
    color: color.label,
    cursor: { default: "pointer", ":disabled": "default" },
    userSelect: "none",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  replyOutgoing: {
    backgroundColor: "rgb(255 255 255 / 0.12)",
    color: "#ffffff",
  },
  replyBar: {
    flexShrink: 0,
    inlineSize: "3px",
    borderRadius: "2px",
  },
  replyLines: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    minInlineSize: 0,
  },
  replyName: {
    fontWeight: font.weightSemibold,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  replyText: {
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  replyMissing: { opacity: 0.7, fontStyle: "italic" },
  reactions: {
    position: "relative",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    columnGap: "6px",
    rowGap: "5px",
    marginBlockStart: space.xs,
    userSelect: "none",
  },
  reactionsUnder: { gridRow: "4", gridColumn: "-2 / -1", justifySelf: "stretch", marginBlockStart: "3px" },
  reactionsUnderEnd: { justifyContent: "flex-end" },
  // The chips and the time wrap as one run.
  chips: { display: "contents" },
  sparks: { position: "absolute", insetBlockStart: 0, insetInlineStart: 0, zIndex: 1, pointerEvents: "none" },
  chip: {
    position: "relative",
    display: "inline-flex",
    // Stands 6px off the bubble's edge and the chips below it; the time has one pixel less.
    marginBlockEnd: "1px",
    alignItems: "center",
    gap: space.xxs,
    blockSize: "26px",
    paddingInlineStart: space.xs,
    paddingInlineEnd: space.sm,
    boxSizing: "border-box",
    borderStyle: "none",
    borderRadius: radius.pill,
    fontFamily: "inherit",
    cursor: "pointer",
    outline: { default: "1px solid transparent", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: { default: "-1px", ":focus-visible": "1px" },
    // Room for a finger, up to the chips around it.
    "::before": { content: { default: null, "@media (pointer: coarse)": "''" }, position: "absolute", insetBlock: "-6px", insetInline: "-3px" },
  },
  chipEmoji: { fontSize: "14px", lineHeight: 1 },
  // Mac `ReactionChipMetrics`: 4px between the emoji and the first face, the others 4px over the one before, 4px after.
  chipFaces: { display: "inline-flex", marginInlineStart: "2px", marginInlineEnd: `calc(${space.xs} - ${space.sm})` },
  chipFace: { display: "inline-flex", marginInlineStart: { default: "-4px", ":first-child": 0 } },
  chipCount: { fontSize: font.sizeCallout, fontVariantNumeric: "tabular-nums", lineHeight: 1 },
  chipIncoming: {
    backgroundColor: {
      default: `color-mix(in srgb, ${color.accent} 20%, transparent)`,
      ":hover": `color-mix(in srgb, ${color.accent} 28%, transparent)`,
    },
    color: color.accent,
  },
  chipMine: { backgroundColor: color.accent, color: color.onAccent },
  chipOutgoing: {
    backgroundColor: { default: "rgb(255 255 255 / 0.2)", ":hover": "rgb(255 255 255 / 0.28)" },
    color: "#ffffff",
  },
  chipOutgoingMine: { backgroundColor: "#ffffff", color: color.accent },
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
  emoji: { marginBlockStart: "1px", marginBlockEnd: "5px", marginInlineEnd: "6px" },
})

// The same edges, for a pill 2px taller above and 1px below.
const ackPlaces = stylex.create({
  under: { marginInlineEnd: TIME_OUTDENT },
  beside: { marginInlineEnd: `clamp(${TIME_OUTDENT}, calc(160px - 100%), 0px)` },
  picture: { marginBlockStart: "-20px", marginBlockEnd: "4px", marginInlineEnd: "6px" },
  framedPicture: { marginBlockStart: "-19px", marginBlockEnd: "3px", marginInlineEnd: "5px" },
  emoji: { marginBlockStart: "-1px", marginBlockEnd: "4px", marginInlineEnd: "6px" },
})

// Mac: tertiaryLabelColor, white at 70% in the accent bubble.
const metaTones = stylex.create({
  incoming: { color: { default: color.tertiaryLabel, "@media (prefers-contrast: more)": color.secondaryLabel } },
  outgoing: { color: { default: "rgb(255 255 255 / 0.7)", "@media (prefers-contrast: more)": "#ffffff" } },
  none: { color: { default: color.tertiaryLabel, "@media (prefers-contrast: more)": color.secondaryLabel } },
})

const emojiStyles = stylex.create({
  none: {},
  single: { fontSize: chatText.emojiLarge, lineHeight: 1.15 },
  few: { fontSize: chatText.emojiMedium, lineHeight: 1.15 },
  many: { fontSize: chatText.emojiSmall, lineHeight: 1.3 },
})

const dynamic = stylex.create({
  nameColor: (value: string) => ({ color: value }),
  color: (value: string) => ({ color: value }),
  background: (value: string) => ({ backgroundColor: value }),
  /** The reply line's tint and text color in an incoming bubble. */
  replyTint: (value: string) => ({
    backgroundColor: `color-mix(in srgb, ${value} 8%, transparent)`,
  }),
})
