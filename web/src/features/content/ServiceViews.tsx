/**
 * Service rows and the small lines around a message: the forward header,
 * "Sent via" and the reply thread summary. Wording and targets come from
 * `@inline/chat-ui` (`service/`); names from `ContentEnv.names`.
 */

import * as stylex from "@stylexjs/stylex"
import { type ForwardHeaderModel, type RepliesSummaryModel, serviceRowModel, type ViaModel } from "@inline/chat-ui"
import type { MessageRow } from "@inline/core-protocol"
import { Avatar, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { createMemo, For, Show } from "solid-js"
import type { ContentEnv } from "./env"
import { ChevronIcon } from "./icons"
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
// Forward header, "Sent via"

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

export function ViaLine(props: { model: ViaModel; ctx: RowContent }) {
  return (
    <span
      title={props.model.tooltip}
      {...stylex.attrs(styles.via, props.ctx.tone === "outgoing" ? styles.lineOutgoing : styles.subtle)}
    >
      {props.model.label}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Reply thread summary (Mac `ReplyThreadSummaryView`)

export function RepliesSummary(props: { model: RepliesSummaryModel; ctx: RowContent }) {
  const label = () => (props.model.title ? `${props.model.title}, ${props.model.label}` : props.model.label)
  return (
    <button
      type="button"
      aria-label={props.model.hasUnread ? `${label()}, unread` : label()}
      disabled={!props.ctx.env.handlers.onOpenReplies}
      onClick={() => props.ctx.env.handlers.onOpenReplies?.({ rowId: props.ctx.rowId, chatId: props.model.chatId })}
      {...stylex.attrs(styles.summary, props.model.title ? styles.summaryTitled : styles.summaryPlain)}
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
        )}
        <span {...stylex.attrs(styles.count, props.model.title !== undefined && styles.countSmall)}>{props.model.label}</span>
        {props.model.hasUnread && <span aria-hidden="true" {...stylex.attrs(styles.unread)} />}
        <span aria-hidden="true" {...stylex.attrs(styles.chevron)}>
          <ChevronIcon />
        </span>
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
    lineHeight: "16px",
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
    lineHeight: "16px",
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
  via: {
    display: "block",
    fontSize: font.sizeFootnote,
    lineHeight: "14px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "default",
  },
  subtle: { color: color.secondaryLabel },
  summary: {
    display: "inline-flex",
    flexDirection: "column",
    justifyContent: "center",
    minInlineSize: "200px",
    maxInlineSize: "100%",
    paddingInline: space.md,
    boxSizing: "border-box",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: "8px",
    backgroundColor: { default: color.windowBackground, ":hover": color.controlHover },
    color: color.label,
    fontFamily: "inherit",
    textAlign: "start",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  summaryPlain: { blockSize: "30px" },
  summaryTitled: { blockSize: "46px", gap: "1px" },
  summaryTitle: {
    fontSize: font.sizeBody,
    fontWeight: font.weightSemibold,
    lineHeight: "16px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  summaryLine: { display: "flex", alignItems: "center", gap: "6px", minInlineSize: 0 },
  avatars: { display: "inline-flex", flexShrink: 0 },
  avatar: {
    display: "inline-flex",
    marginInlineStart: { default: "-6px", ":first-child": 0 },
    borderRadius: radius.pill,
    boxShadow: `0 0 0 1.5px ${color.windowBackground}`,
  },
  count: { fontSize: font.sizeBody, fontWeight: font.weightMedium, color: color.accent, whiteSpace: "nowrap" },
  countSmall: { fontSize: font.sizeSubheadline },
  unread: { flexShrink: 0, inlineSize: "6px", blockSize: "6px", borderRadius: radius.pill, backgroundColor: color.accent },
  chevron: {
    display: "inline-flex",
    marginInlineStart: "auto",
    color: color.tertiaryLabel,
    transform: { default: null, ":dir(rtl)": "scaleX(-1)" },
  },
})

const toneStyles = stylex.create({
  primary: { color: color.label },
  secondary: { color: color.secondaryLabel },
  tertiary: { color: color.tertiaryLabel },
})
