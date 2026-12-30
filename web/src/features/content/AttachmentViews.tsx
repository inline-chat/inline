/**
 * Attachments under a message (Mac `Attachments/`): link previews, compact or
 * large with media whose box is reserved from the model, and external task
 * cards. A card opens only a safe web link (an anchor with
 * `rel="noopener noreferrer"`); a refused URL leaves the text, unclickable.
 * Embeds are never framed.
 *
 * Previews ask for the Mac's 260px and fill a wider bubble; what they say
 * never makes the bubble wider.
 */

import * as stylex from "@stylexjs/stylex"
import { Avatar, sx } from "@inline/ui/solid"
import {
  type AttachmentModel,
  externalTaskHeadline,
  type ExternalTaskModel,
  type UrlPreviewAuthorModel,
  type UrlPreviewMediaModel,
  type UrlPreviewModel,
  type WebLink,
} from "@inline/chat-ui"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { LINK_PREVIEW_ATTRIBUTE } from "../message/actions"
import { TaskBox } from "./icons"
import { PhotoBox, PlayBadge } from "./MediaViews"
import { contentText, faintTone, quietTone } from "./RichText"
import type { RowContent } from "./row-content"

export function Attachments(props: { models: readonly AttachmentModel[]; ctx: RowContent }) {
  return (
    <Show when={props.models.length > 0}>
      <div {...sx(styles.list, dynamic.asks(askedWidth(props.models)))}>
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

/** Theme.attachmentViewWidth. */
const TASK_WIDTH = 260

const askedWidth = (models: readonly AttachmentModel[]): number =>
  Math.max(...models.map((model) => (model.kind === "urlPreview" ? model.width : TASK_WIDTH)))

/** An anchor for a safe web link, or a plain container when there is none. A link preview, named by its key, has a menu of its own. */
function CardLink(props: {
  link: WebLink | undefined
  ctx: RowContent
  children: JSX.Element
  style: stylex.StyleXStyles
  preview?: string
}) {
  return (
    <Show when={props.link} fallback={<div {...stylex.attrs(styles.card, props.style)}>{props.children}</div>}>
      {(link) => (
        <a
          href={link().href}
          target="_blank"
          rel="noopener noreferrer"
          {...{ [LINK_PREVIEW_ATTRIBUTE]: props.preview }}
          data-own-menu={props.preview !== undefined ? "" : undefined}
          onClick={(event) => props.ctx.env.handlers.onExternalLink?.(link(), event)}
          {...stylex.attrs(styles.card, props.style, styles.link)}
        >
          {props.children}
        </a>
      )}
    </Show>
  )
}

/** The ground of a link's card: it answers the pointer only when the card opens something. */
const ground = (ctx: RowContent, link: WebLink | undefined): stylex.StyleXStyles =>
  ctx.tone === "outgoing" ? (link ? styles.linkOutgoing : styles.groundOutgoing) : link ? styles.linkGround : styles.ground

export function UrlPreviewCard(props: { model: UrlPreviewModel; ctx: RowContent }) {
  return (
    <Show
      when={props.model.layout === "large"}
      fallback={
        <CardLink
          link={props.model.link}
          preview={props.model.key}
          ctx={props.ctx}
          style={[
            styles.compact,
            ground(props.ctx, props.model.link),
            props.ctx.tone === "outgoing" ? styles.accentOutgoing : styles.accent,
          ]}
        >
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
                radius="control"
              >
                {media().kind === "video" && <PlayBadge place="thumbnail" />}
              </PhotoBox>
            )}
          </Show>
          <span {...stylex.attrs(styles.words)}>
            <span dir="auto" {...stylex.attrs(styles.title, contentText.ellipsis)}>
              {props.model.title}
            </span>
            {props.model.subtitle && (
              <span dir="auto" {...sx(styles.details, contentText.ellipsis, quietTone(props.ctx))}>
                {props.model.subtitle}
              </span>
            )}
          </span>
        </CardLink>
      }
    >
      <CardLink
        link={props.model.link}
        preview={props.model.key}
        ctx={props.ctx}
        style={[styles.large, ground(props.ctx, props.model.link)]}
      >
        <Show when={props.model.media}>
          {(media) => (
            <PhotoBox
              ctx={props.ctx}
              mediaKey={`${props.model.key}:media`}
              photo={media().photo}
              preview={media().preview}
              box={largeBox(media())}
              sizing="fill"
              radius="none"
            >
              {media().kind === "video" && <PlayBadge place="card" />}
            </PhotoBox>
          )}
        </Show>
        <Show when={props.model.title || props.model.subtitle || props.model.body || props.model.author}>
          <span {...stylex.attrs(styles.largeWords)}>
            {props.model.title && (
              <span dir="auto" {...stylex.attrs(styles.title, styles.twoLines)}>
                {props.model.title}
              </span>
            )}
            {(props.model.body || props.model.subtitle) && (
              <span dir="auto" {...sx(styles.description, !props.model.body && quietTone(props.ctx))}>
                {props.model.body || props.model.subtitle}
              </span>
            )}
            <Show when={props.model.author}>
              {(author) => (
                <AuthorLine
                  author={author()}
                  source={props.model.source}
                  mediaKey={`${props.model.key}:author`}
                  below={Boolean(props.model.title || props.model.subtitle || props.model.body)}
                  ctx={props.ctx}
                />
              )}
            </Show>
          </span>
        </Show>
      </CardLink>
    </Show>
  )
}

const thumbnailBox = { width: 32, height: 32 }
const authorBox = { width: 26, height: 26 }

/** As wide as a card gets (the widest bubble without its insets), so the picture is sharp there. The card sets its size. */
const largeBox = (media: UrlPreviewMediaModel) => ({ width: 398, height: Math.round(398 / media.aspect) })

/** Who posted it or whose channel it is, over the site. */
function AuthorLine(props: {
  author: UrlPreviewAuthorModel
  source: string | undefined
  mediaKey: string
  below: boolean
  ctx: RowContent
}) {
  return (
    <span {...stylex.attrs(styles.author, props.below && styles.authorBelow)}>
      <Show when={props.author.photo}>
        {(photo) => (
          <PhotoBox
            ctx={props.ctx}
            mediaKey={props.mediaKey}
            photo={photo()}
            preview={props.author.preview}
            box={authorBox}
            sizing="fixed"
            radius="round"
          />
        )}
      </Show>
      <Show when={props.author.name}>
        <span {...stylex.attrs(styles.authorWords)}>
          <span dir="auto" {...stylex.attrs(styles.authorName, contentText.ellipsis)}>
            {props.author.name}
          </span>
          {props.source && <span {...sx(styles.authorSource, contentText.ellipsis, faintTone(props.ctx))}>{props.source}</span>}
        </span>
      </Show>
    </span>
  )
}

export function ExternalTaskCard(props: { model: ExternalTaskModel; ctx: RowContent }) {
  const person = () => (props.model.userId ? (props.ctx.env.names.user?.(props.model.userId) ?? { name: "Someone" }) : undefined)
  return (
    <CardLink
      link={props.model.link}
      ctx={props.ctx}
      style={[styles.task, dynamic.height(props.model.height), props.ctx.tone === "outgoing" && styles.taskOutgoing]}
    >
      <span {...sx(styles.taskLine, quietTone(props.ctx))}>
        <Show when={person()}>
          {(person) => (
            <span aria-hidden="true" {...stylex.attrs(styles.taskMark)}>
              <Avatar
                name={person().name}
                seed={person().seed}
                src={person().photoUrl}
                transparent={person().photoTransparent}
                size="mini"
              />
            </span>
          )}
        </Show>
        <span {...stylex.attrs(contentText.ellipsis)}>
          {externalTaskHeadline(props.model, person()?.name ?? "")}
          {props.model.number ? ` · ${props.model.number}` : ""}
        </span>
      </span>
      <span {...stylex.attrs(styles.taskLine)}>
        <span aria-hidden="true" {...stylex.attrs(styles.taskMark)}>
          <TaskBox checked={props.model.status === "done"} />
        </span>
        <span dir="auto" {...stylex.attrs(contentText.ellipsis)}>
          {props.model.title}
        </span>
      </span>
    </CardLink>
  )
}

const styles = stylex.create({
  // Its first row is empty and asks for the cards' width without holding it; the cards ask for none (`card`).
  list: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    alignSelf: "stretch",
    minInlineSize: 0,
    "::before": { content: "''", maxInlineSize: "100%" },
  },
  card: {
    position: "relative",
    display: "flex",
    inlineSize: 0,
    minInlineSize: "100%",
    boxSizing: "border-box",
    marginBlockStart: { default: "4px", ":first-child": 0 },
    overflow: "hidden",
  },
  link: {
    textDecoration: "none",
    color: "inherit",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  ground: { backgroundColor: "color-mix(in srgb, currentColor 4%, transparent)" },
  groundOutgoing: { backgroundColor: "color-mix(in srgb, currentColor 15%, transparent)" },
  linkGround: {
    backgroundColor: {
      default: "color-mix(in srgb, currentColor 4%, transparent)",
      ":hover": "color-mix(in srgb, currentColor 6.5%, transparent)",
      ":active": "color-mix(in srgb, currentColor 9%, transparent)",
    },
  },
  linkOutgoing: {
    backgroundColor: {
      default: "color-mix(in srgb, currentColor 15%, transparent)",
      ":hover": "color-mix(in srgb, currentColor 19%, transparent)",
      ":active": "color-mix(in srgb, currentColor 23%, transparent)",
    },
  },
  compact: {
    alignItems: "center",
    columnGap: "7px",
    blockSize: "40px",
    paddingInlineStart: "9px",
    paddingInlineEnd: "6px",
    borderRadius: "8px",
    "::before": { content: "''", position: "absolute", insetBlock: 0, insetInlineStart: 0, inlineSize: "3px" },
  },
  accent: { "::before": { backgroundColor: color.accent } },
  accentOutgoing: { "::before": { backgroundColor: "color-mix(in srgb, currentColor 80%, transparent)" } },
  emoji: { flexShrink: 0, fontSize: "20px", lineHeight: 1 },
  words: { display: "flex", flexDirection: "column", flexGrow: 1, minInlineSize: 0 },
  title: { fontSize: font.sizeBody, fontWeight: font.weightMedium, lineHeight: "calc(16em / 13)" },
  details: { fontSize: font.sizeCallout, lineHeight: "calc(15em / 12)" },
  large: { flexDirection: "column", borderRadius: "14px" },
  largeWords: { display: "flex", flexDirection: "column", rowGap: "2px", paddingBlock: "10px", paddingInlineStart: "12px", paddingInlineEnd: "26px" },
  twoLines: { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" },
  // The page's own words, in the chat's text.
  description: {
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  author: { display: "flex", alignItems: "center", columnGap: "6px", minInlineSize: 0, marginInlineEnd: "-14px" },
  authorBelow: { marginBlockStart: "4px" },
  authorWords: { display: "flex", flexDirection: "column", minInlineSize: 0 },
  authorName: { fontSize: font.sizeCallout, fontWeight: font.weightMedium, lineHeight: "calc(15em / 12)" },
  authorSource: { fontSize: font.sizeSubheadline, lineHeight: "calc(13em / 11)" },
  task: {
    flexDirection: "column",
    justifyContent: "center",
    rowGap: "2px",
    minInlineSize: "min(100%, 260px)",
    paddingInline: "6px",
    borderRadius: "6px",
    backgroundColor: "color-mix(in srgb, currentColor 9%, transparent)",
    fontSize: font.sizeBody,
    lineHeight: "calc(16em / 13)",
  },
  taskOutgoing: { backgroundColor: "color-mix(in srgb, currentColor 10%, transparent)" },
  taskLine: { display: "flex", alignItems: "center", columnGap: "4px", minInlineSize: 0 },
  taskMark: { display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, inlineSize: "16px", blockSize: "16px" },
})

const dynamic = stylex.create({
  asks: (width: number) => ({ "::before": { inlineSize: `${width}px` } }),
  height: (height: number) => ({ blockSize: `${height}px` }),
})
