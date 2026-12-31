/**
 * One message in the Mac app's minimal style (`MinimalMessageView`): no
 * bubble, everything from the start, your own messages too. The first of a
 * run has the avatar, the name and the time; what stands at the end of every
 * row is the sign of its sending and its Ack. The parts are those of the
 * bubble (`RowParts`), and every measure is in `minimal.stylex.ts`.
 */

import * as stylex from "@stylexjs/stylex"
import type { MessageRow } from "@inline/core-protocol"
import { Avatar, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { themeColor } from "@inline/ui/tokens/theme-color.stylex"
import { createMemo, Show } from "solid-js"
import { PIN_ATTRIBUTE } from "../timeline/sticky-attributes"
import { AckPill } from "./AckPill"
import { StateIcon } from "./icons"
import type { MessageRowViewProps } from "./MessageRowView"
import { minimal } from "./minimal.stylex"
import { QuickActions } from "./QuickActions"
import { createRowParts, Reactions, ReplyLine, rowFlash, RowText, SenderName } from "./RowParts"
import { nextSign, shownState, statePresentation, type StatePresentation } from "./state"

export function MinimalRow(props: MessageRowViewProps) {
  const { active, text, hasText, hasReply, unsupported, layout, reactions, hasReactions, acks, marked, forward, picture, file, blocks, below, outside } =
    createRowParts(props)

  const state = () => statePresentation(shownState(props.message), props.message.out)
  const failed = () => state()?.insteadOfTime
  const sign = createMemo((previous?: StatePresentation) => nextSign(previous, state()))
  const time = () => props.context.times.time(props.message.date)
  const unseen = () =>
    [props.message.editDate !== undefined && "edited", !props.firstInGroup && time(), !sign() && failed() === undefined && state()?.label]
      .filter(Boolean)
      .join(", ")

  const hasWords = () => hasText() || blocks() !== null
  /** Words, and at most reactions and buttons under them. */
  const wordsAlone = () => hasWords() && !hasReply() && !unsupported() && forward() === null && picture() === null && file() === null && below() === null
  /** What it leaves free at its end is as much as its first part has above it. */
  const end = () =>
    forward() !== null ? styles.endForward : hasReply() ? styles.endReply : picture() !== null ? hasWords() && !props.firstInGroup ? null : styles.endPicture : file() !== null ? styles.endFile : null

  // A run is one person's, sent one way (`canGroup`). A message that was not sent was not sent through anything.
  const via = () => (props.lastInGroup && failed() === undefined ? props.via : undefined)
  /** Right-to-left words start at the end of the whole width. Blocks that take it say so themselves (`styles.content`). */
  const rightToLeft = () => layout().textDir === "rtl"
  /** On a line of its own: under buttons, or where no line ends before the row does. Else it stands beside the last line. */
  const ackInFooter = () => acks().acks !== undefined && (outside() !== null || (!hasReactions() && (via() !== undefined || rightToLeft())))
  const ackInLine = () => acks().acks !== undefined && !ackInFooter()
  /** On the last line where there is room, else on one of its own. With reactions, beside their last line instead. */
  const besideWords = () => ackInLine() && !hasReactions()

  const Ack = () => (
    <Show when={acks().acks}>
      {(shown) => (
        <AckPill
          acks={shown()}
          arrival={acks().arrival}
          surface="page"
          out
          viewerId={props.context.viewerId}
          personFor={props.context.personFor}
          onClick={props.context.handlers.onAckClick && (() => props.context.handlers.onAckClick?.(props.message.id))}
          style={[styles.ack, ackInLine() && hasReactions() && styles.ackBesideReactions]}
        />
      )}
    </Show>
  )

  return (
    <div
      data-message-row={props.message.id}
      data-message-id={props.message.messageId}
      data-timeline-key={props.itemKey}
      dir={layout().rowDir}
      data-state={props.message.state}
      data-active={active() ? "" : undefined}
      role="article"
      {...sx(links, styles.row, props.firstInGroup && (props.startsDay ? styles.rowFirstOfDay : styles.rowFirst), rowFlash(props.highlight), active() && styles.rowActive)}
    >
      <Show when={active()}>
        <span aria-hidden="true" {...sx(styles.hover, props.firstInGroup && (props.startsDay ? styles.hoverFirstOfDay : styles.hoverFirst))} />
      </Show>
      <div {...stylex.attrs(styles.gutter)}>
        <Show when={layout().showAvatar ? props.sender : undefined}>
          {(sender) => (
            // The timeline holds it under the list's top while the run goes on (`timeline/sticky.tsx`).
            // Its click is the name's, which the keyboard and a screen reader reach.
            <div
              {...{ [PIN_ATTRIBUTE]: "top" }}
              onClick={() => props.context.handlers.onSenderClick?.(sender().userId)}
              {...sx(styles.avatar, !!props.context.handlers.onSenderClick && styles.clickable)}
            >
              <Avatar name={sender().fullName} seed={sender().seed} src={sender().photoUrl} transparent={sender().photoTransparent} size="minimal" />
            </div>
          )}
        </Show>
      </div>
      <div {...stylex.attrs(styles.column)}>
        {/* As tall before its sender is known. */}
        <Show when={layout().showName}>
          <div {...stylex.attrs(styles.head)}>
            <Show when={props.sender}>
              {(sender) => <SenderName sender={sender()} onClick={props.context.handlers.onSenderClick} style={styles.name} />}
            </Show>
            <span
              {...sx(styles.time, failed() !== undefined && styles.failed)}
              onPointerEnter={(event) => {
                // The tooltip is formatted on first hover, not while rendering.
                if (!event.currentTarget.title) event.currentTarget.title = props.context.times.tooltip(props.message.date)
              }}
            >
              {failed() ?? time()}
            </span>
          </div>
        </Show>
        {/* What the row does not show: that it was edited, the time of a later message, and that your own was sent. */}
        <Show when={unseen()}>{(words) => <span {...stylex.attrs(styles.unseen)}>{words()}</span>}</Show>
        <div
          {...sx(
            end(),
            wordsAlone() && outside() === null && (hasReactions() ? styles.reactedRoom : [styles.room, styles.roomOfWords]),
          )}
        >
          <div {...stylex.attrs(styles.line)}>
            <Show when={props.firstInGroup ? undefined : failed()}>
              {(word) => <span {...stylex.attrs(styles.failed, styles.failedBefore)}>{word()}</span>}
            </Show>
            <div
              data-message-bubble={blocks() !== null || rightToLeft() ? "wide" : ""}
              {...sx(styles.content, props.message.out && styles.contentOwn, rightToLeft() && styles.contentFills)}
            >
              <Show when={forward() !== null}>
                <div {...stylex.attrs(styles.forward)}>{forward()}</div>
              </Show>
              <Show when={hasReply()}>
                <ReplyLine
                  rowId={props.message.id}
                  reply={props.reply}
                  fallbackId={props.message.replyToMessageId}
                  bubble="none"
                  picture={props.context.replyPicture}
                  onClick={props.context.handlers.onReplyClick}
                  style={styles.reply}
                />
              </Show>
              <Show when={picture() !== null}>
                <div
                  {...sx(styles.picture, (props.firstInGroup || !hasWords()) && styles.pictureLower, hasWords() ? styles.pictureOverWords : styles.pictureLast)}
                >
                  {picture()}
                </div>
              </Show>
              <Show when={file() !== null}>
                <div
                  {...sx(styles.file, !hasWords() ? styles.fileLast : props.message.media?.kind !== "voice" && styles.pictureOverWords)}
                >
                  {file()}
                </div>
              </Show>
              <Show when={unsupported()}>
                <p {...stylex.attrs(styles.unsupported)}>This message has content this version of Inline can’t show.</p>
              </Show>
              <Show when={hasWords()}>
                <div
                  {...sx(
                    styles.words,
                    wordsAlone()
                      ? hasReactions()
                        ? [styles.room, styles.roomOverReactions]
                        : outside() !== null && [styles.room, styles.roomOverButtons]
                      : hasReactions() || props.message.attachments !== undefined
                        ? styles.wordsBeforeParts
                        : styles.wordsAfterParts,
                  )}
                >
                  <Show when={hasText() ? text() : null} fallback={blocks()}>
                    {(content) => <RowText document={marked(content().document)} layout={layout()} handlers={props.context.handlers} />}
                  </Show>
                </div>
              </Show>
              <Show when={below() !== null}>
                <div {...sx(styles.below, belowGaps(props.message.attachments))}>{below()}</div>
              </Show>
              <Show when={hasReactions()}>
                <Reactions
                  message={props.message}
                  shown={reactions()}
                  bubble="none"
                  context={props.context}
                  style={[styles.reactions, ackInLine() && styles.reactionsBesideAck]}
                />
              </Show>
              <Show when={outside() !== null}>
                <div {...stylex.attrs(styles.buttons)}>{outside()}</div>
              </Show>
            </div>
            {/* The sign stays the same element wherever it stands: drawn anew, its check would show again. */}
            <span
              {...sx(
                styles.lineEnd,
                besideWords() && [styles.lineEndAck, !hasWords() && (picture() !== null ? styles.lineEndPicture : file() !== null && styles.lineEndFile)],
              )}
            >
              <Show when={sign()}>
                {(shown) => (
                  <span
                    role="img"
                    aria-label={shown().label}
                    title={shown().label}
                    data-glyph={shown().glyph}
                    {...sx(styles.sign, besideWords() && styles.signBeforeAck, shown().glyph === "check" && styles.signSent, active() && styles.signHidden)}
                  >
                    <StateIcon glyph={shown().glyph} size={11} />
                  </span>
                )}
              </Show>
              <Show when={ackInLine()}>
                <Ack />
              </Show>
            </span>
          </div>
        </div>
        <Show when={via() !== undefined || ackInFooter()}>
          <div {...stylex.attrs(styles.footer)}>
            <Show when={via()}>
              {(via) => (
                <span title={via().tooltip} {...stylex.attrs(styles.via)}>
                  {via().label}
                </span>
              )}
            </Show>
            <Show when={ackInFooter()}>
              <span {...stylex.attrs(styles.footerEnd)}>
                <Ack />
              </span>
            </Show>
          </div>
        </Show>
      </div>
      <Show when={active()}>
        <QuickActions
          rowId={props.message.id}
          controller={props.context.actions!}
          side="end"
          inset={false}
          style={[styles.actions, props.firstInGroup && (props.startsDay ? styles.actionsFirstOfDay : styles.actionsFirst)]}
        />
      </Show>
    </div>
  )
}

/** Tasks stand a little further off than link previews; with neither, only the reply thread's summary is there. */
const belowGaps = (attachments: MessageRow["attachments"]) =>
  !attachments?.length ? styles.belowSummary : attachments.some((attachment) => attachment.kind === "urlPreview") ? styles.belowPreviews : styles.belowTasks

/** In whole pixels, as the Mac: with text of 14px a line is one pixel taller, and so is the row. */
const room = (below: string) => `calc(${chatText.messageLineHeight} + round(down, ${chatText.messageFontSize} * (${minimal.wordsAbove} + ${below}) / 13, 1px))`
const REACTIONS_WIDTH = `max(min(${minimal.replyWidth}, ${minimal.room}), 100%)`

const HOVER = `light-dark(color-mix(in srgb, ${color.label} 2.5%, transparent), color-mix(in srgb, ${color.label} 5%, transparent))`

/** Links and quotes are in the accent colour: the one inside a bubble is made for its gray. */
const links = stylex.createTheme(themeColor, {
  secondaryBubbleLink: { default: color.accent, "@media (forced-colors: active)": "LinkText" },
})

// 0.83 seconds as it is, then 0.295 going (`MinimalSendStatusView`).
const sent = stylex.keyframes({ "0%": { opacity: 1 }, "74%": { opacity: 1 }, "100%": { opacity: 0 } })

const styles = stylex.create({
  row: {
    position: "relative",
    // Holds the hover box's negative z-index: above the row's own ground, under its content.
    isolation: "isolate",
    display: "flex",
    // Sideways is a swipe to reply (`swipe-reply.ts`).
    touchAction: "pan-y pinch-zoom",
    paddingInline: minimal.side,
    paddingBlockStart: minimal.rowAbove,
    paddingBlockEnd: minimal.rowBelow,
    boxSizing: "border-box",
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  // The fill is for the header of a code block, which has to hide what scrolls behind it (`content/BlockViews.tsx`).
  // Not isolated: its quick actions stand over the row above (`TimelineView`).
  rowActive: { "--row-fill": HOVER, isolation: "auto" },
  rowFirst: { paddingBlockStart: `calc(${minimal.runGap} + ${minimal.rowAbove})` },
  rowFirstOfDay: { paddingBlockStart: `calc(${minimal.dayGap} + ${minimal.rowAbove})` },
  hover: {
    position: "absolute",
    zIndex: -1,
    insetInline: minimal.hoverSide,
    insetBlockStart: 0,
    insetBlockEnd: minimal.rowBelow,
    borderRadius: minimal.hoverRadius,
    backgroundColor: HOVER,
    pointerEvents: "none",
  },
  hoverFirst: { insetBlockStart: minimal.runGap },
  hoverFirstOfDay: { insetBlockStart: minimal.dayGap },
  actions: { insetInlineStart: "auto", insetInlineEnd: minimal.actionsEnd, insetBlockStart: minimal.actionsFollowUp },
  actionsFirst: { insetBlockStart: minimal.actionsRun },
  actionsFirstOfDay: { insetBlockStart: minimal.actionsDay },
  gutter: {
    position: "relative",
    flexShrink: 0,
    inlineSize: size.avatarMinimal,
    marginInlineEnd: minimal.avatarGap,
    userSelect: "none",
  },
  // Out of the flow: a run of one short message is no taller for it.
  avatar: { position: "absolute", insetBlockStart: minimal.avatarBelowName, insetInlineStart: 0, display: "flex" },
  clickable: { cursor: "pointer" },
  column: { display: "flex", flexDirection: "column", flexGrow: 1, minInlineSize: 0 },
  head: {
    position: "relative",
    insetBlockStart: minimal.nameLower,
    display: "flex",
    alignItems: "center",
    columnGap: minimal.nameTimeGap,
    blockSize: minimal.nameHeight,
    marginBlockEnd: minimal.nameBelow,
    flexShrink: 0,
  },
  name: {
    flexShrink: 1,
    minInlineSize: 0,
    blockSize: minimal.nameHeight,
    paddingInlineStart: 0,
    fontSize: font.sizeBody,
    fontWeight: font.weightMedium,
    lineHeight: minimal.nameHeight,
  },
  time: {
    position: "relative",
    // Its middle is 1px lower than the name's.
    insetBlockStart: "1px",
    flexShrink: 0,
    fontSize: { default: "10px", "@media (pointer: coarse)": "11px" },
    lineHeight: "1.3em",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    color: { default: color.tertiaryLabel, "@media (prefers-contrast: more)": color.secondaryLabel },
    userSelect: "none",
    cursor: "default",
  },
  failed: { color: color.destructive },
  failedBefore: {
    position: "absolute",
    insetBlockStart: minimal.failedTop,
    insetInlineEnd: `calc(100% + ${minimal.failedGap})`,
    fontSize: "10px",
    lineHeight: "13px",
    whiteSpace: "nowrap",
    userSelect: "none",
    cursor: "default",
  },
  unseen: { position: "absolute", inlineSize: "1px", blockSize: "1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" },
  endForward: { paddingBlockEnd: minimal.forwardGap },
  endReply: { paddingBlockEnd: minimal.replyGap },
  endPicture: { paddingBlockEnd: minimal.pictureGap },
  endFile: { paddingBlockEnd: minimal.fileGap },
  // One line of words is centered in it; more leave nothing to share out.
  room: {
    display: "flex",
    flexDirection: "column",
    "::before": { content: "''", flexGrow: minimal.wordsAbove },
    "::after": { content: "''" },
  },
  roomOfWords: { minBlockSize: room(minimal.wordsBelow), "::after": { flexGrow: minimal.wordsBelow } },
  roomOverButtons: { minBlockSize: room(minimal.overButtonsBelow), "::after": { flexGrow: minimal.overButtonsBelow } },
  roomOverReactions: { minBlockSize: room(minimal.overReactionsBelow), "::after": { flexGrow: minimal.overReactionsBelow } },
  reactedRoom: { minBlockSize: `calc(${chatText.messageLineHeight} + ${minimal.reactedRoom})` },
  // The row's whole width: the text has an end, its Ack does not.
  line: {
    position: "relative",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    columnGap: minimal.ackGap,
    rowGap: minimal.ackLineAbove,
  },
  content: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 0,
    flexShrink: 1,
    // As wide as what is in it, or all there is for code, a table or a card (`content/BlockViews.tsx`).
    flexBasis: { default: "auto", ":has([data-claims-width])": "100%" },
    minInlineSize: 0,
    maxInlineSize: `min(${minimal.widest}, 100%)`,
  },
  contentOwn: { maxInlineSize: `min(${minimal.widest}, calc(100% - ${minimal.signRoom}))` },
  contentFills: { flexBasis: "100%" },
  forward: { minInlineSize: 0, marginBlock: minimal.forwardGap },
  // As wide as what is under it, however long the quote is.
  reply: { inlineSize: 0, minInlineSize: REACTIONS_WIDTH, blockSize: minimal.replyHeight, marginBlockStart: minimal.replyGap, marginBlockEnd: minimal.replyGap },
  picture: { alignSelf: "flex-start", display: "flex", flexDirection: "column", minInlineSize: 0, maxInlineSize: "100%" },
  pictureLower: { marginBlockStart: minimal.pictureGap },
  pictureLast: { marginBlockEnd: minimal.pictureGap },
  pictureOverWords: { marginBlockEnd: minimal.pictureOverWords },
  file: { minInlineSize: 0, maxInlineSize: `min(${minimal.fileWidest}, 100%)`, marginBlockStart: minimal.fileGap },
  fileLast: { marginBlockEnd: minimal.fileGap },
  unsupported: { marginBlock: 0, fontStyle: "italic", color: color.secondaryLabel },
  words: { minInlineSize: 0 },
  wordsAfterParts: { marginBlockEnd: minimal.wordsAfterParts },
  wordsBeforeParts: { marginBlockEnd: minimal.wordsBeforeParts },
  below: { minInlineSize: 0, maxInlineSize: `min(${minimal.previewsWidest}, 100%)` },
  // They are as wide as they get, whatever the words above are. The width is asked for, not held: a narrow pane has less.
  belowPreviews: {
    marginBlockStart: minimal.previewAbove,
    marginBlockEnd: minimal.previewBelow,
    "::before": { content: "''", display: "block", inlineSize: minimal.previewsWidest, maxInlineSize: "100%" },
  },
  belowTasks: {
    marginBlockStart: minimal.taskAbove,
    marginBlockEnd: minimal.taskBelow,
    "::before": { content: "''", display: "block", inlineSize: minimal.previewsWidest, maxInlineSize: "100%" },
  },
  belowSummary: { marginBlock: minimal.summaryGap },
  // They wrap where the words end, or a reply's line.
  reactions: { inlineSize: 0, minInlineSize: REACTIONS_WIDTH, marginBlockStart: minimal.reactionsAbove, marginBlockEnd: minimal.reactionsBelow },
  reactionsBesideAck: { minInlineSize: `calc(${REACTIONS_WIDTH} - ${minimal.ackRoom})` },
  // Empty where a block in the message has its buttons: the room above them is their own (`ButtonViews.tsx`).
  buttons: { display: "flex", flexDirection: "column", minInlineSize: 0 },
  // At the end of the first line.
  sign: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineEnd: 0,
    display: "inline-flex",
    alignItems: "center",
    blockSize: chatText.messageLineHeight,
    color: color.secondaryLabel,
  },
  signSent: {
    opacity: 0,
    animationName: { default: sent, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "1.125s",
    animationTimingFunction: "linear",
  },
  signHidden: { visibility: "hidden" },
  signBeforeAck: { position: "static", marginInlineEnd: "4px" },
  lineEnd: { display: "contents" },
  lineEndAck: { display: "inline-flex", alignItems: "center", blockSize: chatText.messageLineHeight, marginInlineStart: "auto" },
  lineEndPicture: { marginBlockEnd: minimal.pictureGap },
  lineEndFile: { marginBlockEnd: minimal.fileGap },
  ack: { marginBlockStart: 0, marginBlockEnd: 0 },
  ackBesideReactions: { position: "absolute", insetInlineEnd: 0, insetBlockEnd: minimal.reactionsEnd },
  footer: { display: "flex", alignItems: "flex-end", columnGap: minimal.ackGap, blockSize: minimal.footer, minInlineSize: 0 },
  footerEnd: { display: "inline-flex", marginInlineStart: "auto" },
  via: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: font.sizeSubheadline,
    lineHeight: minimal.footerLine,
    color: { default: color.tertiaryLabel, "@media (prefers-contrast: more)": color.secondaryLabel },
    userSelect: "none",
    cursor: "default",
  },
})
