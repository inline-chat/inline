/** Samples for the Appearance page, drawn from the same tokens and choices as the chats. Pictures, not controls. */

import { chatId, userId as toUserId } from "@inline/ids"
import { sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AppearanceController } from "@inline/ui/theme"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import { SidebarAvatar } from "../sidebar"

/** What font, size and line spacing do. */
export function MessageSample() {
  return (
    <div role="img" aria-label="Sample messages" {...stylex.attrs(styles.messages)}>
      <p {...stylex.attrs(styles.bubble, styles.theirs)}>Morning! Did the new build go out? I'd like to try it before the call.</p>
      <p {...stylex.attrs(styles.bubble, styles.own)}>It did, an hour ago. I'll post the notes in the thread.</p>
    </div>
  )
}

const CHATS = [
  { title: "Ada", preview: "Looks good to me", unread: 3, avatar: { kind: "user", userId: toUserId("1"), seed: "sample" } },
  { title: "Launch Plan", preview: "Notes from today's call", unread: 0, avatar: { kind: "chat", chatId: chatId("1"), emoji: "🚀" } },
] as const

/** What the rows' size and the unread mark do. */
export function SidebarSample(props: { appearance: AppearanceController }) {
  const compact = () => props.appearance.sidebarItemSize.get() === "compact"
  const numbered = () => props.appearance.unreadBadgeStyle.get() === "numbered"
  return (
    <div role="img" aria-label="Sample chats" {...stylex.attrs(styles.sidebar)}>
      <For each={CHATS}>
        {(chat) => (
          <span {...sx(styles.row, !compact() && styles.rowTall)}>
            <Show when={chat.unread > 0 && !numbered()}>
              <span {...stylex.attrs(styles.dot)} />
            </Show>
            <SidebarAvatar avatar={chat.avatar} title={chat.title} compact={compact()} />
            <span {...stylex.attrs(styles.rowText)}>
              <span {...stylex.attrs(styles.rowTitle)}>{chat.title}</span>
              <Show when={!compact()}>
                <span {...stylex.attrs(styles.rowPreview)}>{chat.preview}</span>
              </Show>
            </span>
            <Show when={chat.unread > 0 && numbered()}>
              <span {...stylex.attrs(styles.count)}>{chat.unread}</span>
            </Show>
          </span>
        )}
      </For>
    </div>
  )
}

const styles = stylex.create({
  messages: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.sm, padding: space.xl },
  bubble: {
    boxSizing: "border-box",
    margin: 0,
    maxInlineSize: "80%",
    paddingBlock: space.sm,
    paddingInline: "11px",
    borderRadius: radius.bubble,
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
  },
  theirs: { backgroundColor: color.secondaryBubble, color: color.secondaryBubbleText },
  own: { alignSelf: "flex-end", backgroundColor: color.bubble, color: color.onAccent },
  sidebar: {
    display: "flex",
    flexDirection: "column",
    gap: "1px",
    boxSizing: "border-box",
    inlineSize: "240px",
    maxInlineSize: "100%",
    marginBlock: space.xl,
    marginInline: "auto",
    padding: space.sm,
    borderRadius: radius.content,
    backgroundColor: color.sidebarBackground,
  },
  // `SidebarRow`'s measures.
  row: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: space.md,
    blockSize: "30px",
    paddingInlineStart: "11px",
    paddingInlineEnd: "6px",
    minInlineSize: 0,
  },
  rowTall: { blockSize: "40px" },
  rowText: { display: "flex", flexDirection: "column", gap: "1px", flexGrow: 1, minInlineSize: 0 },
  rowTitle: { fontSize: font.sizeBody, lineHeight: "calc(16em / 13)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  rowPreview: {
    fontSize: font.sizeSubheadline,
    lineHeight: "calc(14em / 11)",
    color: color.secondaryLabel,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  dot: {
    position: "absolute",
    insetInlineStart: "3px",
    inlineSize: "5px",
    blockSize: "5px",
    borderRadius: radius.pill,
    backgroundColor: color.prominent,
  },
  count: {
    flexShrink: 0,
    boxSizing: "border-box",
    minInlineSize: "16px",
    paddingInline: "5px",
    borderRadius: radius.pill,
    backgroundColor: color.prominent,
    color: color.onAccent,
    fontSize: "10.5px",
    fontWeight: font.weightSemibold,
    lineHeight: "16px",
    textAlign: "center",
  },
})
