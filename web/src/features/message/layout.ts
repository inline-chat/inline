/**
 * Which parts a row shows, in either message style. In bubbles, the Mac's
 * default (`MessageSizeCalculator`'s bubble plan and `MessageView`):
 *
 * - Messages from others sit at the inline start in the secondary bubble;
 *   your own at the inline end in the accent bubble.
 * - In chats that are not DMs, others' messages reserve an avatar column. The
 *   sender's name shows on the first message of a run, the avatar on the last
 *   (aligned to the bottom). Your own messages show neither.
 * - The bubble's tail shows on the last message of a run.
 * - A message that is only one to many emoji, with no other content, has no
 *   bubble and renders the emoji large; a reply line stands over them. Content
 *   can also ask for no bubble (stickers, see-through photos without a caption).
 *
 * In the minimal style (`MinimalMessageView`) every message sits at the
 * inline start without a bubble, your own too, and the first of every run
 * shows both the name and the avatar, in direct chats too.
 *
 * Direction: the side a row sits on depends only on who sent it, read in the
 * interface direction (incoming at the inline start, outgoing at the inline
 * end). The message text's own direction never moves the row, the avatar,
 * the name or the bubble; it applies only to the text container inside the
 * bubble. Mac: `MessageView` places avatar and bubble by `outgoing` alone and
 * sets the writing direction on the text only.
 */

import type { DirAttribute, Direction } from "@inline/chat-ui"
import type { EmojiSize } from "./emoji"

export type RowLayoutInput = {
  /** The minimal message style; without it, bubbles. */
  readonly minimal?: boolean | undefined
  readonly out: boolean
  readonly isDM: boolean
  readonly firstInGroup: boolean
  readonly lastInGroup: boolean
  readonly emoji: EmojiSize
  /** Media, blocks, a link preview or unsupported content. A reply line is none: it stands over large emoji too. */
  readonly hasExtras: boolean
  /** The content asks for no bubble (stickers, see-through photos without a caption). */
  readonly noBubble?: boolean
  /** The message text's direction (`TextDocument.dir`), undefined when it has no letters. */
  readonly textDir?: Direction | undefined
  /**
   * The interface direction, when the caller wants rows to state it
   * themselves (see `MessageRowContext.interfaceDir`). Undefined: inherit.
   */
  readonly interfaceDir?: Direction | undefined
}

export type BubbleKind = "outgoing" | "incoming" | "none"

export type RowLayout = {
  readonly side: "start" | "end"
  readonly bubble: BubbleKind
  readonly showName: boolean
  readonly showAvatar: boolean
  /** Keep the avatar column's width even where the avatar is not drawn. */
  readonly reserveAvatar: boolean
  readonly tail: boolean
  /** The emoji size that applies (none when the message has a bubble). */
  readonly emoji: EmojiSize
  /** `dir` for the row element: the interface direction, or undefined to inherit it. Never the text's. */
  readonly rowDir: Direction | undefined
  /** `dir` for the text container inside the bubble, and only there. */
  readonly textDir: DirAttribute
}

export const rowLayout = (input: RowLayoutInput): RowLayout => {
  const others = !input.out && !input.isDM
  const emoji = input.hasExtras ? "none" : input.emoji
  const directions = { rowDir: input.interfaceDir, textDir: input.textDir ?? "auto" } as const
  if (input.minimal) {
    const first = input.firstInGroup
    return { side: "start", bubble: "none", showName: first, showAvatar: first, reserveAvatar: true, tail: false, emoji, ...directions }
  }
  const bubble: BubbleKind = emoji !== "none" || input.noBubble ? "none" : input.out ? "outgoing" : "incoming"
  return {
    side: input.out ? "end" : "start",
    bubble,
    showName: others && input.firstInGroup,
    showAvatar: others && input.lastInGroup,
    reserveAvatar: others,
    tail: bubble !== "none" && input.lastInGroup,
    emoji,
    ...directions,
  }
}
