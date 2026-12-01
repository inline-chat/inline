/**
 * Attachments under a message (Mac `Attachments/`): link preview cards,
 * compact or with large media whose box is reserved from the model, and
 * external task cards. A card opens only a safe web link (an anchor with
 * `rel="noopener noreferrer"`); a refused URL leaves the text, unclickable.
 * Embeds are never framed.
 */

import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import {
  type AttachmentModel,
  externalTaskHeadline,
  type ExternalTaskModel,
  largePreviewMediaHeight,
  type UrlPreviewModel,
  type WebLink,
} from "@inline/chat-ui"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { PhotoBox, PlayBadge } from "./MediaViews"
import { contentText } from "./RichText"
import type { RowContent } from "./row-content"

export function Attachments(props: { models: readonly AttachmentModel[]; ctx: RowContent }) {
  return (
    <Show when={props.models.length > 0}>
      <div {...stylex.attrs(styles.list)}>
        <For each={props.models} keyed={(model) => model.key}>
          {(model) => (
            <Show
              when={urlPreviewOf(model())}
              fallback={<ExternalTaskCard model={model() as ExternalTaskModel} ctx={props.ctx} />}
            >
              {(preview) => <UrlPreviewCard model={preview()} ctx={props.ctx} />}
            </Show>
          )}
        </For>
      </div>
    </Show>
  )
}

const urlPreviewOf = (model: AttachmentModel): UrlPreviewModel | undefined => (model.kind === "urlPreview" ? model : undefined)

/** An anchor for a safe web link, or a plain container when there is none. */
function CardLink(props: {
  link: WebLink | undefined
  ctx: RowContent
  label?: string
  children: JSX.Element
  style: stylex.StyleXStyles
}) {
  return (
    <Show when={props.link} fallback={<div {...stylex.attrs(props.style)}>{props.children}</div>}>
      {(link) => (
        <a
          href={link().href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={props.label}
          onClick={(event) => props.ctx.env.handlers.onExternalLink?.(link(), event)}
          {...stylex.attrs(props.style, styles.link)}
        >
          {props.children}
        </a>
      )}
    </Show>
  )
}

export function UrlPreviewCard(props: { model: UrlPreviewModel; ctx: RowContent }) {
  const outgoing = () => props.ctx.tone === "outgoing"
  const width = () => {
    const available = props.ctx.env.layout.availableWidth
    return Math.min(props.model.maxWidth, available !== undefined && available > 0 ? available : props.model.maxWidth)
  }
  const largeMedia = () => (props.model.layout === "large" ? props.model.media : undefined)
  const subtle = () => (outgoing() ? styles.subtleOutgoing : styles.subtle)
  return (
    <Show
      when={largeMedia()}
      fallback={
        <CardLink link={props.model.link} ctx={props.ctx} style={[styles.compact, dynamic.maxWidth(width()), outgoing() && styles.cardOutgoing]}>
          <span aria-hidden="true" {...sx(styles.accent, outgoing() && styles.accentOutgoing)} />
          <Show
            when={props.model.media}
            fallback={
              props.model.iconEmoji && (
                <span aria-hidden="true" {...stylex.attrs(styles.emoji)}>
                  {props.model.iconEmoji}
                </span>
              )
            }
          >
            {(media) => (
              <PhotoBox
                ctx={props.ctx}
                mediaKey={`${props.model.key}:thumbnail`}
                photo={media().photo}
                preview={media().preview}
                box={thumbnailBox}
                sizing="fixed"
                radius="small"
              />
            )}
          </Show>
          <span {...stylex.attrs(styles.compactText)}>
            <span dir="auto" {...stylex.attrs(styles.title, contentText.ellipsis)}>
              {props.model.style === "x" ? (props.model.author?.name ?? props.model.source) : props.model.title}
            </span>
            {(props.model.style === "x" ? props.model.description : props.model.subtitle) && (
              <span dir="auto" {...sx(styles.subtitle, contentText.ellipsis, subtle())}>
                {props.model.style === "x" ? props.model.description : props.model.subtitle}
              </span>
            )}
          </span>
        </CardLink>
      }
    >
      {(media) => (
        <CardLink link={props.model.link} ctx={props.ctx} style={[styles.large, dynamic.width(width()), outgoing() && styles.cardOutgoing]}>
          <PhotoBox
            ctx={props.ctx}
            mediaKey={`${props.model.key}:media`}
            photo={media().photo}
            preview={media().preview}
            box={{ width: width(), height: largePreviewMediaHeight(media(), width()) }}
            sizing="aspect"
            radius="small"
          >
            {media().kind === "video" && <PlayBadge />}
            {media().durationText && <span {...stylex.attrs(styles.duration)}>{media().durationText}</span>}
          </PhotoBox>
          {props.model.author && <span {...stylex.attrs(styles.author)}>{props.model.author?.name}</span>}
          {props.model.title && (
            <span dir="auto" {...stylex.attrs(styles.title, styles.twoLines)}>
              {props.model.title}
            </span>
          )}
          {props.model.subtitle && (
            <span dir="auto" {...sx(styles.subtitle, contentText.ellipsis, subtle())}>
              {props.model.subtitle}
            </span>
          )}
          {props.model.description && (
            <span dir="auto" {...stylex.attrs(styles.description, props.model.style !== "x" && styles.threeLines)}>
              {props.model.description}
            </span>
          )}
        </CardLink>
      )}
    </Show>
  )
}

const thumbnailBox = { width: 32, height: 32 }

export function ExternalTaskCard(props: { model: ExternalTaskModel; ctx: RowContent }) {
  const name = () => (props.model.userId ? (props.ctx.env.names.user?.(props.model.userId)?.name ?? "Someone") : "")
  const outgoing = () => props.ctx.tone === "outgoing"
  return (
    <CardLink
      link={props.model.link}
      ctx={props.ctx}
      style={[styles.task, dynamic.height(props.model.height), outgoing() && styles.cardOutgoing]}
    >
      <span {...sx(styles.subtitle, contentText.ellipsis, outgoing() ? styles.subtleOutgoing : styles.subtle)}>
        {externalTaskHeadline(props.model, name())}
        {props.model.number ? ` · ${props.model.number}` : ""}
      </span>
      <span {...stylex.attrs(styles.taskLine)}>
        <span aria-hidden="true" {...stylex.attrs(styles.checkbox, props.model.status === "done" && styles.checkboxDone)} />
        <span dir="auto" {...stylex.attrs(styles.title, contentText.ellipsis)}>
          {props.model.title}
        </span>
      </span>
    </CardLink>
  )
}

const styles = stylex.create({
  list: { display: "flex", flexDirection: "column", gap: space.sm, minInlineSize: 0 },
  link: {
    textDecoration: "none",
    color: "inherit",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  compact: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    blockSize: "40px",
    maxInlineSize: "100%",
    boxSizing: "border-box",
    paddingInlineEnd: space.md,
    borderRadius: radius.control,
    overflow: "hidden",
    backgroundColor: `color-mix(in srgb, ${color.accent} 8%, transparent)`,
  },
  cardOutgoing: { backgroundColor: `color-mix(in srgb, ${color.onAccent} 14%, transparent)` },
  accent: { alignSelf: "stretch", flexShrink: 0, inlineSize: "3px", backgroundColor: color.accent },
  accentOutgoing: { backgroundColor: color.onAccent },
  emoji: { flexShrink: 0, fontSize: "20px", lineHeight: 1 },
  compactText: { display: "flex", flexDirection: "column", minInlineSize: 0, flexGrow: 1 },
  title: { fontSize: font.sizeBody, fontWeight: font.weightSemibold, lineHeight: "16px" },
  subtitle: { fontSize: font.sizeCallout, lineHeight: "15px" },
  subtle: { color: color.secondaryLabel },
  subtleOutgoing: { color: `color-mix(in srgb, ${color.onAccent} 75%, transparent)` },
  large: {
    display: "flex",
    flexDirection: "column",
    gap: space.xxs,
    maxInlineSize: "100%",
    boxSizing: "border-box",
    paddingBlockEnd: space.sm,
    paddingInlineStart: space.md,
    borderInlineStartWidth: "3px",
    borderInlineStartStyle: "solid",
    borderInlineStartColor: color.accent,
    borderRadius: radius.control,
  },
  author: { fontSize: font.sizeCallout, fontWeight: font.weightMedium, marginBlockStart: space.xs },
  twoLines: { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" },
  threeLines: { display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" },
  description: { fontSize: font.sizeCallout, lineHeight: "16px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  duration: {
    position: "absolute",
    insetBlockEnd: space.xs,
    insetInlineEnd: space.xs,
    paddingInline: space.xs,
    borderRadius: radius.small,
    backgroundColor: "rgb(0 0 0 / 0.55)",
    color: color.onAccent,
    fontSize: font.sizeFootnote,
    fontVariantNumeric: "tabular-nums",
  },
  task: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    gap: "2px",
    maxInlineSize: "100%",
    minInlineSize: "200px",
    boxSizing: "border-box",
    paddingInline: space.md,
    borderRadius: radius.control,
    backgroundColor: `color-mix(in srgb, ${color.label} 5%, transparent)`,
  },
  taskLine: { display: "flex", alignItems: "center", gap: space.sm, minInlineSize: 0 },
  checkbox: {
    flexShrink: 0,
    inlineSize: "12px",
    blockSize: "12px",
    boxSizing: "border-box",
    borderWidth: "1.5px",
    borderStyle: "solid",
    borderColor: color.secondaryLabel,
    borderRadius: "3px",
  },
  checkboxDone: { backgroundColor: color.green, borderColor: color.green },
})

const dynamic = stylex.create({
  width: (width: number) => ({ inlineSize: `${width}px` }),
  maxWidth: (width: number) => ({ maxInlineSize: `min(100%, ${width}px)` }),
  height: (height: number) => ({ blockSize: `${height}px` }),
})
