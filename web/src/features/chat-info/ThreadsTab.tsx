/** Chat info's Threads tab: a card of threads, each with what was last said in it, when, and its unread count. */

import type { RowKey } from "@inline/core-protocol"
import { attach } from "@inline/reactive/solid"
import { ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import { badgeText } from "../sidebar/labels"
import type { ChatInfoModel } from "./chat-info-model"
import { ListFooter } from "./ListFooter"
import { rows } from "./rows"
import type { ThreadsModel } from "./threads-model"

export function ThreadsTab(props: { model: ChatInfoModel }) {
  const threads = props.model.threadsTab()
  return (
    <div {...stylex.attrs(styles.panel)}>
      <Show when={threads.ids.get().length > 0}>
        <div {...stylex.attrs(rows.card)}>
          <ul aria-label="Threads" {...stylex.attrs(rows.cardList, styles.list)}>
            <For each={threads.ids.get()}>{(key) => <ThreadRow model={props.model} threads={threads} id={key} />}</For>
          </ul>
        </div>
      </Show>
      <span ref={attach(threads.sentinel)} aria-hidden="true" {...stylex.attrs(styles.sentinel)} />
      <ListFooter
        footer={threads.footer.get()}
        loadingText="Loading threads…"
        failedText="Couldn't load threads."
        onMore={() => threads.loadMore()}
        onRetry={() => threads.retry()}
      />
    </div>
  )
}

function ThreadRow(props: { model: ChatInfoModel; threads: ThreadsModel; id: RowKey }) {
  const item = () => props.threads.item(props.id).get()
  const open = (event: MouseEvent) => {
    const thread = props.threads.item(props.id).peek()
    if (thread) props.model.openThread(thread.chatId, event)
  }
  return (
    <li {...stylex.attrs(rows.line)}>
      <button
        type="button"
        title="Open this thread"
        onClick={open}
        // The middle button's click; pressed, it would start the browser's scrolling.
        onAuxClick={open}
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault()
        }}
        {...stylex.attrs(rows.row, styles.row)}
      >
        <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar, styles.icon)}>
          <ThreadAvatar size={28} emoji={item()?.avatar?.emoji} reply={item()?.avatar?.reply} />
        </span>
        <span {...stylex.attrs(rows.rowText)}>
          <span {...stylex.attrs(styles.titleLine)}>
            <span dir="auto" {...stylex.attrs(rows.rowTitle, styles.title)}>
              {item()?.title}
            </span>
            <span {...stylex.attrs(styles.time)}>{item()?.timeText}</span>
          </span>
          <Show when={item()?.detail}>
            <span dir="auto" {...stylex.attrs(rows.rowSubtitle, styles.detail)}>
              {item()?.detail}
            </span>
          </Show>
        </span>
        <Show when={(item()?.unread ?? 0) > 0}>
          <span aria-label={`${item()?.unread} unread`} {...stylex.attrs(styles.unread)}>
            {badgeText(item()?.unread ?? 0)}
          </span>
        </Show>
      </button>
    </li>
  )
}

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", gap: space.md, minInlineSize: 0 },
  list: { marginInline: 0, marginBlockEnd: 0, padding: 0, listStyle: "none" },
  row: {
    inlineSize: "100%",
    minBlockSize: "48px",
    paddingInline: space.lg,
    borderWidth: 0,
    borderRadius: 0,
    color: color.label,
    fontFamily: "inherit",
    fontSize: "inherit",
    textAlign: "start",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  icon: { inlineSize: "28px", blockSize: "28px" },
  titleLine: { display: "flex", alignItems: "baseline", gap: space.md, minInlineSize: 0 },
  title: { flexGrow: 1 },
  time: { flexShrink: 0, color: color.secondaryLabel, fontSize: font.sizeSubheadline, fontVariantNumeric: "tabular-nums" },
  detail: { marginBlockStart: "2px" },
  unread: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    minInlineSize: "16px",
    blockSize: "16px",
    paddingInline: "5px",
    borderRadius: radius.pill,
    backgroundColor: color.badge,
    color: color.secondaryLabel,
    fontSize: "10.5px",
    fontWeight: font.weightSemibold,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
  },
  sentinel: { display: "block", blockSize: "1px" },
})
