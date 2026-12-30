/**
 * The bar above a chat's messages, in their column: the message a reply
 * thread answers, or the chat's pins (Mac `ReplyThreadAnchor`,
 * `PinnedMessageHeaderView`).
 */

import { receivedMessageRowId, type ChatRow, type MessageRow, type UserRow } from "@inline/core-protocol"
import { messagePreview, userDisplayName, userShortName } from "@inline/chat-ui"
import type { ChatID, MessageID } from "@inline/ids"
import { effect, signal, untracked, type ReadSignal, type ViewStore } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import { ContextMenuController } from "@inline/ui"
import { CloseIcon, IconButton, MenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { advancePinnedBar, emptyPinnedBar, pinnedBarTitle, updatePinnedBar, type PinnedBarState } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { type ContentEnv, MessageThumbnail } from "../content"
import { pinnedEntries, pinnedListEntries } from "./chat-menus"
import type { ConfirmRequest } from "./message-actions"

function Bar(props: {
  /** The messages keep to a column in the middle (`centeredChats`). */
  centered: boolean
  message: MessageRow | undefined
  env: ContentEnv
  title: JSX.Element
  /** The second line: nothing while the message is not here. */
  text: string | undefined
  /** "2 of 3". */
  position?: string | undefined
  onOpen: () => void
  onMenu?: (event: MouseEvent & { currentTarget: HTMLElement }) => void
  trailing?: JSX.Element
}) {
  return (
    <div {...sx(styles.inset, props.centered && styles.insetCentered)}>
      <div onContextMenu={(event) => props.onMenu?.(event)} {...stylex.attrs(styles.panel)}>
        <button
          type="button"
          {...(props.position ? { "aria-description": props.position } : {})}
          onClick={() => props.onOpen()}
          {...stylex.attrs(styles.open)}
        >
          <span aria-hidden="true" {...stylex.attrs(styles.stripe)} />
          <Show when={props.message}>{(message) => <MessageThumbnail message={message()} env={props.env} />}</Show>
          <span {...stylex.attrs(styles.lines)}>
            <span {...stylex.attrs(styles.title)}>{props.title}</span>
            <span dir="auto" {...stylex.attrs(styles.text)}>
              {props.text}
            </span>
          </span>
        </button>
        {props.trailing}
      </div>
    </div>
  )
}

/**
 * A reply thread's parent message: the sender and one line of text;
 * activating it goes to the message in its chat. Nothing for other chats, or
 * while the parent is not loaded.
 */
export function ThreadAnchorBar(props: {
  store: ViewStore
  env: ContentEnv
  chatId: ChatID
  centered: boolean
  onOpen: (parentChatId: ChatID, messageId: MessageID) => void
}) {
  const parentOf = () => {
    const chat = props.store.row("chat", props.chatId).get() as ChatRow | undefined
    return chat?.parentChatId && chat.parentMessageId ? { chatId: chat.parentChatId, messageId: chat.parentMessageId } : undefined
  }
  const parent = () => {
    const ids = parentOf()
    return ids ? (props.store.row("message", receivedMessageRowId(ids.chatId, ids.messageId)).get() as MessageRow | undefined) : undefined
  }
  return (
    <Show when={parent()}>
      {(message) => {
        const sender = () => props.store.row("user", message().fromId).get() as UserRow | undefined
        return (
          <Bar
            centered={props.centered}
            message={message()}
            env={props.env}
            title={<bdi>{message().out ? "You" : sender() ? userDisplayName(sender()!) : "Message"}</bdi>}
            text={messagePreview(message())}
            onOpen={() => {
              const ids = parentOf()
              if (ids) props.onOpen(ids.chatId, ids.messageId)
            }}
          />
        )
      }}
    </Show>
  )
}

/** Which pin the bar shows (`pinned-bar.ts`). */
class PinnedBarModel {
  readonly #state = signal<PinnedBarState>(emptyPinnedBar)
  readonly state: ReadSignal<PinnedBarState> = this.#state
  readonly #stop: () => void
  constructor(store: ViewStore, chatId: ChatID) {
    const row = store.row("chat", chatId)
    this.#stop = effect(() => {
      const ids = (row.get() as ChatRow | undefined)?.pinnedMessageIds ?? []
      untracked(() => this.#state.set(updatePinnedBar(this.#state.peek(), ids)))
    })
  }
  /** The pin to go to, the shown one or `from`; the bar moves on to the next older one. */
  advance(from?: MessageID): MessageID | undefined {
    const state = this.#state.peek()
    const step = advancePinnedBar(from === undefined ? state : { ...state, shown: from })
    this.#state.set(step.state)
    return step.target
  }
  dispose(): void {
    this.#stop()
  }
}

/**
 * The chat's pins: the shown pin's text; a click goes to it and moves the bar
 * to the next older pin. At its end an x unpins the only pin; with several, a
 * button lists them all. A secondary click offers Go to Message and Unpin.
 */
export function PinnedBar(props: {
  store: ViewStore
  env: ContentEnv
  chatId: ChatID
  centered: boolean
  onOpen: (messageId: MessageID) => void
  unpin: (messageIds: readonly MessageID[]) => void
  ask: (request: ConfirmRequest) => void
}) {
  // One bar per chat view (keyed by the chat): `store` and `chatId` are fixed for its life.
  const model = createModel(() => new PinnedBarModel(props.store, props.chatId))
  const state = () => model.state.get()
  const messageOf = (id: MessageID | undefined) =>
    props.store.row("message", id ? receivedMessageRowId(props.chatId, id) : "").get() as MessageRow | undefined
  const message = () => messageOf(state().shown)
  const actions = {
    onOpen: (messageId: MessageID) => props.onOpen(messageId),
    unpin: (messageIds: readonly MessageID[]) => props.unpin(messageIds),
    ask: (request: ConfirmRequest) => props.ask(request),
  }
  const menu = createModel(() => new ContextMenuController({ label: "Pinned message", items: () => pinnedEntries(model.state.get(), actions) }))
  /** "Ada: Morning!", as the Mac names a pin in its list. */
  const describe = (id: MessageID): string | undefined => {
    const pinned = messageOf(id)
    if (!pinned) return undefined
    const sender = props.store.row("user", pinned.fromId).get() as UserRow | undefined
    const text = messagePreview(pinned, 60)
    return sender ? `${userShortName(sender)}: ${text}` : text
  }
  const go = (from?: MessageID) => {
    const target = model.advance(from)
    if (target !== undefined) props.onOpen(target)
  }
  const list = createModel(
    () => new ContextMenuController({ label: "Pinned messages", items: () => pinnedListEntries(model.state.get(), describe, { ...actions, onOpen: go }) }),
  )
  const count = () => state().messageIds.length
  const text = () => {
    const pinned = message()
    return pinned && messagePreview(pinned)
  }
  return (
    <Show when={state().shown}>
      {(shown) => (
        <>
          <Bar
            centered={props.centered}
            message={message()}
            env={props.env}
            title={pinnedBarTitle(state())}
            text={text()}
            position={count() > 1 ? `${state().messageIds.indexOf(shown()) + 1} of ${count()}` : undefined}
            onOpen={() => go()}
            onMenu={(event) => {
              event.preventDefault()
              menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget.querySelector("button") ?? event.currentTarget })
            }}
            trailing={
              <Show
                when={count() > 1}
                fallback={<IconButton label="Unpin" icon={<CloseIcon size={12} />} style={styles.action} onClick={() => props.unpin(state().messageIds)} />}
              >
                <IconButton
                  label="Pinned Messages"
                  icon={<ListIcon />}
                  style={styles.action}
                  aria-haspopup="menu"
                  onClick={(event) => list.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
                />
              </Show>
            }
          />
          <MenuContent menu={menu.menu} />
          <MenuContent menu={list.menu} />
        </>
      )}
    </Show>
  )
}

/** Lines with a dot before each (`list.bullet`). */
const ListIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
    <path d="M6 4h7.5M6 8h7.5M6 12h7.5M2.7 4h.01M2.7 8h.01M2.7 12h.01" />
  </svg>
)

const styles = stylex.create({
  // The Mac's: 8 from the column's edges, 2 above and below.
  inset: {
    flexShrink: 0,
    boxSizing: "border-box",
    inlineSize: "100%",
    paddingInline: space.md,
    paddingBlock: "2px",
  },
  // The messages' column (`CHAT_COLUMN_WIDTH` in TimelineView).
  insetCentered: { maxInlineSize: "850px", marginInline: "auto" },
  panel: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "stretch",
    overflow: "clip",
    minBlockSize: "40px",
    borderRadius: "14px",
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.popoverBackground,
    color: color.label,
    fontFamily: font.familySystem,
  },
  open: {
    display: "flex",
    alignItems: "center",
    flexGrow: 1,
    gap: space.sm,
    minInlineSize: 0,
    paddingBlock: "3px",
    paddingInline: space.lg,
    borderWidth: 0,
    borderRadius: "13px",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: "inherit",
    fontFamily: "inherit",
    textAlign: "start",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  stripe: { flexShrink: 0, alignSelf: "stretch", inlineSize: 2, marginBlock: "2px", borderRadius: radius.pill, backgroundColor: color.accent },
  lines: { display: "flex", flexDirection: "column", minInlineSize: 0, lineHeight: "16px" },
  title: { fontSize: font.sizeCallout, fontWeight: font.weightMedium },
  // Keeps its line while the message is on its way.
  text: {
    minBlockSize: "16px",
    overflow: "hidden",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  action: { flexShrink: 0, alignSelf: "center", marginInline: space.xs, color: color.secondaryLabel },
})
