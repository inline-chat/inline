/**
 * What a message row is made of in either message style: what it reads from
 * its message (`createRowParts`), and the parts both styles draw, each with
 * room for the style's own spacing. `MessageRowView` arranges them in a
 * bubble, `MinimalRow` without one.
 */

import * as stylex from "@stylexjs/stylex"
import type { MessageRow, MessageRowId } from "@inline/core-protocol"
import type { MessageID, UserID } from "@inline/ids"
import { type ReadSignal, signal } from "@inline/reactive"
import { attachCurrent } from "@inline/reactive/solid"
import { highlightTextDocument, type TextDocument } from "@inline/chat-ui"
import { MessageText } from "@inline/chat-ui/solid"
import { Avatar, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { nextAcks, type ShownAcks } from "./ack-motion"
import { REACTION_CHIP_ATTRIBUTE } from "./actions"
import type { ContentRenderOptions, ContentSlot } from "./content-slots"
import { type BubbleKind, type RowLayout, rowLayout } from "./layout"
import type { MessageRowContext, MessageRowHandlers, MessageRowViewProps } from "./MessageRowView"
import type { ReplyPresentation, SenderPresentation } from "./presentation"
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
import { outgoingTextClasses, textClasses } from "./text-classes"
import { createMessageTextMemo } from "./text-memo"

const noOptions: ContentRenderOptions = {}

/** A slot's content, or null when there is none: undefined and false count as none too. */
const present = (node: JSX.Element | null | undefined | false): JSX.Element | null =>
  node === undefined || node === false || node === null ? null : node

/**
 * What a row reads from its message, once for its life: a new `message`
 * object updates only the parts whose values changed (the text keeps its
 * document while the text and entities are the same, see `text-memo.ts`).
 */
export function createRowParts(props: MessageRowViewProps) {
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
  const layout = createMemo((): RowLayout => {
    const content = text()
    const shape = plan()
    return rowLayout({
      minimal: props.context.minimal,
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

  return {
    active,
    plan,
    text,
    hasText,
    hasReply,
    unsupported,
    layout,
    reactions,
    hasReactions,
    acks,
    marked,
    forward,
    picture,
    file,
    blocks,
    below,
    outside,
  }
}

// ---------------------------------------------------------------------------
// Parts

export function SenderName(props: {
  sender: SenderPresentation
  onClick: ((userId: UserID) => void) | undefined
  style?: stylex.StyleXStyles
}) {
  return (
    <button
      type="button"
      disabled={!props.onClick}
      onClick={() => props.onClick?.(props.sender.userId)}
      {...sx(styles.name, dynamic.color(props.sender.color), props.style)}
    >
      {/* The name keeps its own glyph order; its place follows the interface. */}
      <bdi>{props.sender.name}</bdi>
    </button>
  )
}

/** The message's words. Its direction applies here and nowhere above: the row, avatar, name, bubble, time and reactions follow the interface. */
export function RowText(props: { document: TextDocument; layout: RowLayout; handlers: MessageRowHandlers; style?: stylex.StyleXStyles }) {
  return (
    <div dir={props.layout.textDir} {...sx(styles.text, emojiStyles[props.layout.emoji], props.style)}>
      <MessageText
        document={props.document}
        classNames={props.layout.bubble === "outgoing" ? outgoingTextClasses : textClasses}
        onMention={props.handlers.onMention}
        onThreadRef={props.handlers.onThreadRef}
        canActivate={props.handlers.canActivate}
        onBotCommand={props.handlers.onBotCommand}
        onAppLink={props.handlers.onAppLink}
        onExternalLink={props.handlers.onExternalLink}
      />
    </div>
  )
}

export function ReplyLine(props: {
  rowId: MessageRowId
  reply: ReplyPresentation | undefined
  fallbackId: MessageID | undefined
  bubble: BubbleKind
  picture: MessageRowContext["replyPicture"]
  onClick: MessageRowHandlers["onReplyClick"]
  style?: stylex.StyleXStyles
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
      {...sx(styles.reply, outgoing() ? styles.replyOutgoing : dynamic.replyTint(accent()), props.style)}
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

export function Reactions(props: {
  message: MessageRow
  shown: ShownReactions
  bubble: BubbleKind
  context: MessageRowContext
  style?: stylex.StyleXStyles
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
      {...sx(styles.reactions, props.style)}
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
                    : [styles.chipIncoming, props.context.minimal && styles.chipMinimal],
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

// ---------------------------------------------------------------------------
// Styles

/** The style that flashes a row, for `MessageRowViewProps.highlight`. */
export const rowFlash = (highlight: number | undefined) => (highlight === undefined ? null : highlight % 2 === 0 ? styles.flashEven : styles.flashOdd)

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
  name: {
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
  // What Settings › Message Text changes; the name, the time and the chips keep their sizes.
  text: {
    minInlineSize: 0,
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
    overflowWrap: "anywhere",
  },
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
  chipMinimal: {
    backgroundColor: {
      default: `color-mix(in srgb, ${color.accent} 12%, transparent)`,
      ":hover": `color-mix(in srgb, ${color.accent} 20%, transparent)`,
    },
  },
  chipMine: { backgroundColor: color.accent, color: color.onAccent },
  chipOutgoing: {
    backgroundColor: { default: "rgb(255 255 255 / 0.2)", ":hover": "rgb(255 255 255 / 0.28)" },
    color: "#ffffff",
  },
  chipOutgoingMine: { backgroundColor: "#ffffff", color: color.accent },
})

const emojiStyles = stylex.create({
  none: {},
  single: { fontSize: chatText.emojiLarge, lineHeight: 1.15 },
  few: { fontSize: chatText.emojiMedium, lineHeight: 1.15 },
  many: { fontSize: chatText.emojiSmall, lineHeight: 1.3 },
})

const dynamic = stylex.create({
  color: (value: string) => ({ color: value }),
  background: (value: string) => ({ backgroundColor: value }),
  /** The reply line's tint and text color in an incoming bubble. */
  replyTint: (value: string) => ({
    backgroundColor: `color-mix(in srgb, ${value} 8%, transparent)`,
  }),
})
