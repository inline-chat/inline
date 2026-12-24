/**
 * "@" and "♥" above jump-to-latest (Mac `ActivityJumpButton`): how many
 * unread mentions and reactions a chat has, over its `ChatActivity`. In the
 * content chunk: hardly any chat opens with one, and they float over the
 * messages, so nothing moves when they come after the first frame.
 */

import { attach, createModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { Badge, IconButton, LazyMenuContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "../../app/focus"
import { ChatActivity, type ActivityKind } from "./chat-activity"
import type { OpenChat } from "./chat-pane-model"

/** Both buttons of the chat a message list shows. Goes inside its message area, which it watches for what is on screen. */
export function ActivityButtons(props: { session: AccountSession; chat: OpenChat }) {
  // The chat's view is keyed by the chat, so both are fixed for its life.
  const activity = createModel(
    () =>
      new ChatActivity({
        chatId: props.chat.chatId,
        dialog: props.session.dialogFor(props.chat.chatId),
        client: props.session.client,
        intents: props.session.intents,
        jumpTo: (messageId) => props.chat.timeline.jumpToMessage(messageId, { highlight: true }),
        attentive: () => document.visibilityState === "visible" && document.hasFocus(),
      }),
  )
  const watch = (element: HTMLElement) => activity.watch(element.closest<HTMLElement>(`[${FOCUS_REGION_ATTRIBUTE}]`) ?? element)
  return (
    <div ref={attach(watch)} {...stylex.attrs(styles.both)}>
      <ActivityButton activity={activity} kind="mention" />
      <ActivityButton activity={activity} kind="reaction" />
    </div>
  )
}

/** One of them: a click goes to the oldest; a secondary click offers Mark All as Read. */
function ActivityButton(props: { activity: ChatActivity; kind: ActivityKind }) {
  const count = () => (props.kind === "mention" ? props.activity.mentions : props.activity.reactions).get()
  // A button lives for one kind of one chat's activity.
  const menu = createModel(
    () =>
      new LazyContextMenu({
        label: props.kind === "mention" ? "Mentions" : "Reactions",
        items: () => [{ type: "item", id: "readAll", label: "Mark All as Read", onSelect: () => props.activity.markAllRead(props.kind) }],
      }),
  )
  const what = () =>
    props.kind === "mention" ? (count() === 1 ? "unread mention" : "unread mentions") : count() === 1 ? "unread reaction" : "unread reactions"
  return (
    <Show when={count() > 0}>
      <div {...stylex.attrs(styles.activity)}>
        <IconButton
          label={`${count()} ${what()}`}
          icon={
            props.kind === "mention" ? (
              <span aria-hidden="true" {...stylex.attrs(styles.at)}>
                @
              </span>
            ) : (
              <span aria-hidden="true" {...stylex.attrs(styles.heart)}>
                ♥
              </span>
            )
          }
          size="large"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void props.activity.next(props.kind)}
          onContextMenu={(event) => {
            event.preventDefault()
            menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
          }}
          style={styles.button}
        />
        <span aria-hidden="true" {...stylex.attrs(styles.badge)}>
          <Badge tone="accent">{count() > 99 ? "99+" : String(count())}</Badge>
        </span>
        <LazyMenuContent menu={menu} />
      </div>
    </Show>
  )
}

const styles = stylex.create({
  // No box of its own: the list's column of floating buttons lays both out.
  both: { display: "contents" },
  activity: { position: "relative" },
  button: {
    borderRadius: radius.pill,
    backgroundColor: { default: color.popoverBackground, ":hover": color.popoverBackground },
    boxShadow: shadow.control,
    backdropFilter: "blur(20px) saturate(1.6)",
  },
  at: { fontSize: "16px", fontWeight: 600, color: color.accent, lineHeight: 1 },
  heart: { fontSize: "15px", color: "light-dark(#ff2d55, #ff375f)", lineHeight: 1 },
  badge: {
    position: "absolute",
    insetBlockStart: `calc(-1 * ${space.sm})`,
    insetInlineEnd: `calc(-1 * ${space.xs})`,
    pointerEvents: "none",
  },
})
