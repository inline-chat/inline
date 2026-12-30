/**
 * Service rows, the forward line above a message and the reply thread's
 * summary in it. Wording and targets come from `@inline/chat-ui`
 * (`service/`); names from `ContentEnv.names`.
 */

import * as stylex from "@stylexjs/stylex"
import { type ForwardHeaderModel, type RepliesSummaryModel, serviceRowModel } from "@inline/chat-ui"
import type { MessageRow } from "@inline/core-protocol"
import { Avatar, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { createMemo, For, Show } from "solid-js"
import type { ContentEnv } from "./env"
import type { RowContent } from "./row-content"

// ---------------------------------------------------------------------------
// Service row

export type ServiceRowProps = {
  readonly message: MessageRow
  readonly env: ContentEnv
  /** Written as `data-timeline-key`. */
  readonly itemKey?: string
}

/**
 * A service message as its own timeline row: a centered pill (grid
 * transcripts: a full-width, start-aligned one), never grouped, no avatar.
 * Renders nothing when `serviceRowModel` says the row is an ordinary message
 * (a transcript turn by its sender): render a message row then.
 */
export function ServiceRow(props: ServiceRowProps) {
  const model = createMemo(() => {
    const sender = props.env.names.user?.(props.message.fromId)?.name
    return serviceRowModel(props.message, sender ? { sender } : {})
  })
  return (
    <Show when={model()}>
      {(model) => (
        <div
          data-message-row={props.message.id}
          data-service-row=""
          data-timeline-key={props.itemKey}
          role="article"
          {...sx(styles.serviceRow, model().align === "start" && styles.serviceRowStart)}
        >
          <p dir="auto" {...sx(styles.pill, model().align === "start" && styles.pillStart)}>
            {/* Segments are positional and never reorder. */}
            <For each={model().segments} keyed={false}>
              {(segment) => (
                <Show
                  when={props.env.handlers.onServiceLink ? segment().link : undefined}
                  fallback={<span {...sx(toneStyles[segment().tone])}>{segment().text}</span>}
                >
                  {(link) => (
                    <button
                      type="button"
                      onClick={() => props.env.handlers.onServiceLink?.(link())}
                      {...sx(styles.segmentLink, toneStyles[segment().tone])}
                    >
                      {segment().text}
                    </button>
                  )}
                </Show>
              )}
            </For>
          </p>
        </div>
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Forward header

export function ForwardLine(props: { model: ForwardHeaderModel; ctx: RowContent }) {
  const tone = () => (props.ctx.tone === "outgoing" ? styles.lineOutgoing : styles.lineIncoming)
  return (
    <Show
      when={props.ctx.env.handlers.onForward ? props.model.target : undefined}
      fallback={<span {...sx(styles.line, tone())}>{props.model.text}</span>}
    >
      {(target) => (
        <button
          type="button"
          onClick={() => props.ctx.env.handlers.onForward?.(target())}
          {...sx(styles.line, styles.lineButton, tone())}
        >
          {props.model.text}
        </button>
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Reply thread summary (Mac `ReplyThreadSummaryView`)

export function RepliesSummary(props: { model: RepliesSummaryModel; ctx: RowContent }) {
  const label = () => (props.model.title ? `${props.model.title}, ${props.model.label}` : props.model.label)
  const outgoing = () => props.ctx.tone === "outgoing"
  return (
    <button
      type="button"
      aria-label={props.model.hasUnread ? `${label()}, unread` : label()}
      disabled={!props.ctx.env.handlers.onOpenReplies}
      onClick={() => props.ctx.env.handlers.onOpenReplies?.({ rowId: props.ctx.rowId, chatId: props.model.chatId })}
      {...sx(styles.summary, outgoing() && styles.summaryOutgoing)}
    >
      {props.model.title && (
        <span dir="auto" {...stylex.attrs(styles.summaryTitle)}>
          {props.model.title}
        </span>
      )}
      <span {...stylex.attrs(styles.summaryLine)}>
        {props.model.avatars.length > 0 && (
          <span aria-hidden="true" {...stylex.attrs(styles.avatars)}>
            <For each={props.model.avatars}>
              {(userId) => {
                const person = () => props.ctx.env.names.user?.(userId)
                return (
                  <span {...stylex.attrs(styles.avatar)}>
                    <Avatar
                      name={person()?.name ?? "User"}
                      seed={person()?.seed}
                      src={person()?.photoUrl}
                      transparent={person()?.photoTransparent}
                      size="mini"
                    />
                  </span>
                )
              }}
            </For>
          </span>
        )}
        <span {...sx(styles.count, props.model.title !== undefined && styles.countUnderTitle)}>{props.model.label}</span>
        {props.model.hasUnread && <span aria-hidden="true" {...stylex.attrs(styles.unread)} />}
      </span>
    </button>
  )
}

const styles = stylex.create({
  serviceRow: {
    display: "flex",
    justifyContent: "center",
    paddingInline: "16px",
    paddingBlock: "4px",
    boxSizing: "border-box",
    minBlockSize: "34px",
    alignItems: "center",
    // As a message row's: the list's keys can be on it.
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  serviceRowStart: { justifyContent: "stretch" },
  pill: {
    margin: 0,
    maxInlineSize: "90%",
    paddingInline: "10px",
    paddingBlock: "5px",
    boxSizing: "border-box",
    borderRadius: "11px",
    backgroundColor: `color-mix(in srgb, ${color.label} 6%, transparent)`,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
    lineHeight: "calc(16em / 12)",
    textAlign: "center",
    overflowWrap: "anywhere",
    whiteSpace: "pre-wrap",
  },
  pillStart: { inlineSize: "100%", maxInlineSize: "100%", textAlign: "start" },
  segmentLink: {
    display: "inline",
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: "inherit",
    lineHeight: "inherit",
    cursor: "pointer",
    textDecoration: { default: "none", ":hover": "underline" },
    borderRadius: "2px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  line: {
    display: "block",
    maxInlineSize: "100%",
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: font.sizeCallout,
    fontWeight: font.weightMedium,
    lineHeight: "calc(16em / 12)",
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  lineButton: {
    cursor: "pointer",
    borderRadius: "2px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  lineIncoming: { color: color.accent },
  lineOutgoing: { color: `color-mix(in srgb, ${color.onAccent} 85%, transparent)` },
  // 260px wide where there is room for it. Its colors are shares of the text's around it, which is right in
  // either bubble and under a sticker, which has none.
  summary: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 244px)",
    rowGap: "2px",
    maxInlineSize: "100%",
    paddingBlock: "7px",
    paddingInline: "8px",
    boxSizing: "border-box",
    borderStyle: "none",
    borderRadius: "8px",
    backgroundColor: {
      default: "color-mix(in srgb, currentColor 5.5%, transparent)",
      ":hover": "color-mix(in srgb, currentColor 8%, transparent)",
      ":active": "color-mix(in srgb, currentColor 11%, transparent)",
    },
    color: "inherit",
    fontFamily: "inherit",
    fontSize: font.sizeBody,
    lineHeight: "calc(16em / 13)",
    textAlign: "start",
    cursor: { default: "pointer", ":disabled": "default" },
    userSelect: "none",
    outline: { default: "1px solid transparent", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: { default: "-1px", ":focus-visible": 0 },
  },
  summaryOutgoing: {
    backgroundColor: {
      default: "color-mix(in srgb, currentColor 10%, transparent)",
      ":hover": "color-mix(in srgb, currentColor 14%, transparent)",
      ":active": "color-mix(in srgb, currentColor 18%, transparent)",
    },
  },
  summaryTitle: {
    fontSize: font.sizeSubheadline,
    fontWeight: font.weightSemibold,
    lineHeight: "calc(14em / 11)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  summaryLine: { display: "flex", alignItems: "center", gap: "6px", minInlineSize: 0 },
  avatars: { display: "inline-flex", flexShrink: 0 },
  avatar: { display: "inline-flex", marginInlineStart: { default: "-6px", ":first-child": 0 } },
  count: { minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  countUnderTitle: { fontSize: font.sizeSubheadline, color: "color-mix(in srgb, currentColor 65%, transparent)" },
  unread: {
    flexShrink: 0,
    inlineSize: "6px",
    blockSize: "6px",
    borderRadius: "50%",
    backgroundColor: "color-mix(in srgb, currentColor 60%, transparent)",
  },
})

const toneStyles = stylex.create({
  primary: { color: color.label },
  secondary: { color: color.secondaryLabel },
  tertiary: { color: color.tertiaryLabel },
})
