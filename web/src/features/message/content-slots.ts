/**
 * Where a message's content goes in its row, decided from the row alone.
 * Mac layout (`MessageView`, `MessageSizeCalculator`):
 *
 * - `forward`, `picture`, `file` and `blocks`, inside the bubble above the
 *   text: the forward line; a photo, video, GIF or sticker, or an album's
 *   grid of them; a document or voice note, or an album's files; rich blocks.
 * - `below`, inside the bubble below the text: link previews and external
 *   task cards, and the reply thread's summary.
 * - `outside`, under the bubble: bot button rows.
 *
 * Rich blocks are a projection of `text` (`MessageRow.blocks`), so content
 * with blocks replaces the row's own text. A picture reaches to the bubble's
 * edges: the row gives it its place and corners, and its view fills them.
 * Stickers, and see-through photos without a caption, are drawn without the
 * bubble (chat-ui's `mediaFrame().noBubble`).
 *
 * The row never imports the content views: a caller hands it a
 * `MessageRowContent` (a plan function and a slot renderer) through
 * `MessageRowContext.content`. `slottedContent` builds one from any renderer.
 */

import type { MessageRow } from "@inline/core-protocol"
import { isAlbumMedia, mediaFrame, repliesSummaryModel } from "@inline/chat-ui"
import type { FindRanges } from "./find"

export type ContentSlot = "forward" | "picture" | "file" | "blocks" | "below" | "outside"

/**
 * The content sections each slot draws, in order, by the names
 * `MessageContent` uses for its `sections` prop. Constant arrays: pass them
 * as they are so their identity stays stable.
 */
export const CONTENT_SLOT_SECTIONS = {
  forward: ["forward"],
  picture: ["media"],
  file: ["media"],
  blocks: ["blocks"],
  below: ["attachments", "replies"],
  outside: ["buttons"],
} as const satisfies Record<ContentSlot, readonly string[]>

/** Which slots have something, and how the row draws the picture. */
export type ContentPlan = Readonly<Record<ContentSlot, boolean>> & {
  /** The picture has an outline of its own: it stands where words do, not at the bubble's edges. */
  readonly sticker: boolean
  /** Draw the message without the bubble's background and tail. */
  readonly noBubble: boolean
}

/** What the row hands a slot besides the message. */
export type ContentRenderOptions = {
  /**
   * Find-in-chat ranges (UTF-16 `[start, end)` into `message.text`). Passed
   * only to the `blocks` slot, which draws the text; otherwise the row's own
   * text shows them. Stable identity while unchanged.
   */
  readonly highlightRanges?: FindRanges
}

/** What a row needs from the content layer. Keep the object's identity stable. */
export type MessageRowContentSource<Node> = {
  /** Pure and cheap; null when the message has no content. Same input, same (interned) result. */
  readonly plan: (message: MessageRow) => ContentPlan | null
  /**
   * The content for one slot. Called only for slots the plan marks, once
   * while the slot stays: `message` reads the row's current message, so read
   * it where it renders (`<MessageContent message={message()} />`) and a new
   * copy of the message (a reaction, an edit) updates the content in place.
   */
  readonly render: (message: () => MessageRow, slot: ContentSlot, options: ContentRenderOptions) => Node
}

const plans = new Map<number, ContentPlan>()

/** One object per combination, so `===` says whether a plan changed. */
const intern = (plan: ContentPlan): ContentPlan | null => {
  if (!plan.forward && !plan.picture && !plan.file && !plan.blocks && !plan.below && !plan.outside) return null
  const key =
    (plan.forward ? 1 : 0) |
    (plan.picture ? 2 : 0) |
    (plan.file ? 4 : 0) |
    (plan.blocks ? 8 : 0) |
    (plan.below ? 16 : 0) |
    (plan.outside ? 32 : 0) |
    (plan.sticker ? 64 : 0) |
    (plan.noBubble ? 128 : 0)
  let interned = plans.get(key)
  if (!interned) {
    interned = plan
    plans.set(key, interned)
  }
  return interned
}

const hasReplies = (replies: MessageRow["replies"]): boolean => repliesSummaryModel(replies) !== undefined

/** Whether the media is drawn without a bubble; mirrors chat-ui's model (stickers, see-through photos without a caption). */
const mediaWithoutBubble = (row: MessageRow): boolean => {
  const media = row.media
  if (!media || (media.kind !== "photo" && media.kind !== "video")) return false
  const model = mediaFrame(row)
  return model !== undefined && "noBubble" in model && model.noBubble
}

const cache = new WeakMap<MessageRow, ContentPlan | null>()

/**
 * The plan for a row, from its fields. Service messages have none (they are
 * service rows, not message rows). `album`: the messages the row draws as one,
 * always the same for a row. Cached per row object.
 */
export const planContent = (row: MessageRow, album?: readonly MessageRow[]): ContentPlan | null => {
  const cached = cache.get(row)
  if (cached !== undefined) return cached
  let plan: ContentPlan | null = null
  if (row.service === undefined) {
    const blocks = (row.blocks?.length ?? 0) > 0
    const { media } = row
    const visual = media?.kind === "photo" || media?.kind === "video" ? media : undefined
    const file = album ? album.some((item) => !isAlbumMedia(item)) : media?.kind === "document" || media?.kind === "voice"
    plan = intern({
      forward: row.forward !== undefined,
      picture: album ? album.some(isAlbumMedia) : visual !== undefined,
      file,
      blocks,
      below: (row.attachments?.some((attachment) => attachment.kind !== "unknown") ?? false) || hasReplies(row.replies),
      outside: row.actions?.some((buttons) => buttons.length > 0) ?? false,
      sticker: !album && visual?.sticker === true,
      noBubble: !album && mediaWithoutBubble(row) && !blocks && (row.attachments?.length ?? 0) === 0,
    })
  }
  cache.set(row, plan)
  return plan
}

/**
 * A content source from a slot renderer, with `planContent` as its plan
 * (or another plan function). Create it once per renderer.
 */
export const slottedContent = <Node>(
  render: (message: () => MessageRow, slot: ContentSlot, options: ContentRenderOptions) => Node,
  plan: (message: MessageRow) => ContentPlan | null = planContent,
): MessageRowContentSource<Node> => ({ plan, render })
