/**
 * Everything a message holds beyond its text, for the message row's content
 * slot: the forward line, media, rich blocks, attachments, "Sent via", bot
 * buttons and the reply thread summary. Driven only by props: the row, and
 * an environment shared by the list (`createContentEnv`).
 *
 * Plug it into a row:
 *
 *   const env = createContentEnv({ handlers, names })     // once per list
 *   const context: MessageRowContext = { ..., renderContent: contentRenderer(env) }
 *
 * The slot is drawn above the row's text, so today everything lands there;
 * `sections` picks parts once the row has more slots (README, "Placement").
 */

import * as stylex from "@stylexjs/stylex"
import type { MediaContent, MessageRow } from "@inline/core-protocol"
import type { MediaModel } from "@inline/chat-ui"
import { createDerivedModel } from "@inline/reactive/solid"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { Attachments } from "./AttachmentViews"
import { RichBlocks } from "./BlockViews"
import { ButtonRows } from "./ButtonViews"
import { hasContent, messageHasContent } from "./content-memo"
import type { ContentEnv } from "./env"
import { DocumentRow, VisualMedia, VoiceRow } from "./MediaViews"
import { contentText } from "./RichText"
import { RowContent } from "./row-content"
import type { MediaOwner } from "./sources"
import { ForwardLine, RepliesSummary, ViaLine } from "./ServiceViews"

export type ContentSection = "forward" | "media" | "blocks" | "attachments" | "via" | "buttons" | "replies"

export const allSections: readonly ContentSection[] = ["forward", "media", "blocks", "attachments", "via", "buttons", "replies"]

export type MessageContentProps = {
  readonly message: MessageRow
  /** Shared by every row of a list. Keep its identity. */
  readonly env: ContentEnv
  /** Parts to draw, in this fixed order; default all. Keep the array's identity. */
  readonly sections?: readonly ContentSection[]
  /**
   * Find-in-chat ranges into the message text (UTF-16 `[start, end)`), drawn
   * in blocks whose text comes from the message text. Keep the array's
   * identity while the match does not move.
   */
  readonly highlightRanges?: readonly (readonly [start: number, end: number])[]
}

/**
 * A message's content. A fresh row copy rebuilds the models (`ContentMemo`
 * keeps every unchanged part's identity), and each section updates only when
 * its own model changes. A new environment, row ID or tone starts over with a
 * new `RowContent`.
 */
export function MessageContent(props: MessageContentProps) {
  const rowId = createMemo(() => props.message.id)
  const tone = createMemo(() => (props.message.out ? "outgoing" : "incoming"))
  const row = createDerivedModel(() => new RowContent(props.env, rowId(), tone(), () => props.message))
  const models = createMemo(() =>
    row().memo.read(props.message, props.env, row().disclosures.open.get(), props.highlightRanges),
  )
  // One memo per part: a part whose model kept its identity does not update.
  const forward = createMemo(() => models().forward)
  const media = createMemo(() => models().media)
  const rawMedia = createMemo(() => models().rawMedia)
  const blocks = createMemo(() => models().blocks?.blocks)
  const attachments = createMemo(() => models().attachments)
  const via = createMemo(() => models().via)
  const buttons = createMemo(() => models().buttons)
  const replies = createMemo(() => models().replies)
  const owner = createMemo(() => (media() ? row().mediaOwner(props.message) : undefined))

  // `section` is constant for its item, so the switch runs once per section.
  const section = (section: ContentSection, ctx: RowContent): JSX.Element => {
    switch (section) {
      case "forward":
        return <Show when={forward()}>{(model) => <ForwardLine model={model()} ctx={ctx} />}</Show>
      case "media":
        return (
          <Show when={media()}>{(model) => <MessageMedia media={model()} raw={rawMedia()} ctx={ctx} owner={owner()} />}</Show>
        )
      case "blocks":
        return (
          <Show when={blocks()}>
            {(blocks) => (
              <div data-blocks="" {...stylex.attrs(styles.blocks, contentText.body)}>
                <RichBlocks blocks={blocks()} ctx={ctx} />
              </div>
            )}
          </Show>
        )
      case "attachments":
        return <Attachments models={attachments()} ctx={ctx} />
      case "via":
        return <Show when={via()}>{(model) => <ViaLine model={model()} ctx={ctx} />}</Show>
      case "buttons":
        return <ButtonRows model={buttons()} ctx={ctx} />
      case "replies":
        return <Show when={replies()}>{(model) => <RepliesSummary model={model()} ctx={ctx} />}</Show>
    }
  }

  return (
    <Show when={hasContent(models())}>
      {/* Keyed on the row content: every view below may treat `ctx` as fixed. */}
      <Show when={row()} keyed>
        {(ctx) => (
          <div data-message-content={rowId()} {...stylex.attrs(styles.root)}>
            <For each={props.sections ?? allSections}>{(name) => section(name, ctx)}</For>
          </div>
        )}
      </Show>
    </Show>
  )
}

/**
 * The message's photo, video, GIF, sticker, document or voice note. A nudge is
 * the row's text. `owner` (`RowContent.mediaOwner`) lets the media layer ask
 * the core for this message's bytes and draws a send's upload.
 */
export function MessageMedia(props: {
  media: MediaModel
  raw: MediaContent | undefined
  ctx: RowContent
  owner?: MediaOwner | undefined
}) {
  return (
    <Switch>
      <Match when={visualOf(props.media)}>
        {(media) => <VisualMedia media={media()} ctx={props.ctx} owner={props.owner} />}
      </Match>
      <Match when={props.raw ? documentOf(props.media) : undefined}>
        {(model) => <DocumentRow model={model()} raw={props.raw!} ctx={props.ctx} owner={props.owner} />}
      </Match>
      <Match when={props.raw ? voiceOf(props.media) : undefined}>
        {(model) => <VoiceRow model={model()} raw={props.raw!} ctx={props.ctx} owner={props.owner} />}
      </Match>
    </Switch>
  )
}

type MediaOf<K extends MediaModel["kind"]> = Extract<MediaModel, { kind: K }>
const visualOf = (media: MediaModel) =>
  media.kind === "photo" || media.kind === "video" || media.kind === "gif" ? (media as MediaOf<"photo" | "video" | "gif">) : undefined
const documentOf = (media: MediaModel) => (media.kind === "document" ? media : undefined)
const voiceOf = (media: MediaModel) => (media.kind === "voice" ? media : undefined)

/**
 * A `renderContent` for `MessageRowContext`: the content, or null when the
 * message has none, so text-only rows keep their plain layout. Create it once
 * per environment (and sections) and keep it on the context.
 */
export const contentRenderer =
  (env: ContentEnv, sections?: readonly ContentSection[]) =>
  (message: MessageRow): JSX.Element =>
    messageHasContent(message) ? <MessageContent message={message} env={env} sections={sections} /> : null

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: space.sm,
    minInlineSize: 0,
    maxInlineSize: "100%",
    // File names, link previews and buttons are not message text: its settings change the blocks only.
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightTight,
  },
  blocks: { alignSelf: "stretch", minInlineSize: 0 },
})
