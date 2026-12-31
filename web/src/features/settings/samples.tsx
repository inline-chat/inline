/** Samples for the Appearance page, drawn from the same tokens and choices as the chats. Pictures, not controls. */

import { chatId, userId as toUserId } from "@inline/ids"
import { avatarStyle } from "@inline/ui"
import { Avatar, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AppearanceController } from "@inline/ui/theme"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import { minimal } from "../message/minimal.stylex"
import { SidebarAvatar } from "../sidebar"

const WORDS = {
  theirs: "Morning! Did the new build go out? I'd like to try it before the call.",
  own: "It did, an hour ago. I'll post the notes in the thread.",
}

/** What the message style, font, size and line spacing do. */
export function MessageSample(props: { appearance: AppearanceController }) {
  return (
    <div role="img" aria-label="Sample messages" {...stylex.attrs(styles.messages)}>
      <Show
        when={props.appearance.messageStyle.get() === "minimal"}
        fallback={
          <>
            <p {...stylex.attrs(styles.bubble, styles.theirs)}>{WORDS.theirs}</p>
            <p {...stylex.attrs(styles.bubble, styles.own)}>{WORDS.own}</p>
          </>
        }
      >
        <MinimalSample name="Ada" seed="sample" time="10:41" words={WORDS.theirs} />
        <MinimalSample name="Sam" seed="sam" time="10:43" words={WORDS.own} />
      </Show>
    </div>
  )
}

/** One message as `MinimalRow` draws it. */
function MinimalSample(props: { name: string; seed: string; time: string; words: string }) {
  return (
    <div {...stylex.attrs(styles.minimal)}>
      <span {...stylex.attrs(styles.minimalAvatar)}>
        <Avatar name={props.name} seed={props.seed} size="minimal" />
      </span>
      <div {...stylex.attrs(styles.minimalColumn)}>
        <span {...stylex.attrs(styles.minimalHead)}>
          <span {...sx(styles.minimalName, dynamic.color(avatarStyle(props.seed).background))}>{props.name}</span>
          <span {...stylex.attrs(styles.minimalTime)}>{props.time}</span>
        </span>
        <p {...stylex.attrs(styles.minimalWords)}>{props.words}</p>
      </div>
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

const dynamic = stylex.create({ color: (value: string) => ({ color: value }) })

const styles = stylex.create({
  messages: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    justifyContent: "center",
    gap: space.sm,
    boxSizing: "border-box",
    // As tall in both styles at the usual text size: the switch under it stays under the pointer.
    minBlockSize: "124px",
    padding: space.xl,
  },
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
  minimal: { display: "flex", columnGap: minimal.avatarGap, minInlineSize: 0 },
  minimalAvatar: { marginBlockStart: minimal.avatarBelowName, flexShrink: 0 },
  minimalColumn: { minInlineSize: 0 },
  minimalHead: {
    position: "relative",
    insetBlockStart: minimal.nameLower,
    display: "flex",
    alignItems: "center",
    columnGap: minimal.nameTimeGap,
    fontSize: font.sizeBody,
    blockSize: minimal.nameHeight,
    marginBlockEnd: minimal.nameBelow,
  },
  minimalName: { fontWeight: font.weightMedium, lineHeight: minimal.nameHeight },
  minimalTime: { position: "relative", insetBlockStart: "1px", fontSize: "10px", fontVariantNumeric: "tabular-nums", color: color.tertiaryLabel },
  // One line stands in as much room as in a chat.
  minimalWords: {
    display: "flex",
    alignItems: "center",
    minBlockSize: `calc(${chatText.messageLineHeight} + (${minimal.wordsAbove} + ${minimal.wordsBelow}) * 1px)`,
    margin: 0,
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
  },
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
