/**
 * "Delete Chat…" and "Leave Chat…" from the chat's More menu (Mac
 * `ChatDestructiveAction`): the thread's creator deletes it for everyone;
 * anyone else in a private space thread leaves it. One question, in the
 * Mac's words, then the chat leaves every pane showing it.
 *
 * The toolbar loads this module when the item is chosen and mounts
 * `ChatExitLauncher`, which opens at once.
 */

import type { ChatID, UserID } from "@inline/ids"
import { attach, createModel } from "@inline/reactive/solid"
import { DialogController } from "@inline/ui"
import { Button, Dialog } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { ActionForm } from "../account-panes/form-model"
import type { ChatExit } from "./chat-exit"

const WORDS = {
  delete: { title: "Delete Chat", short: "Delete", busy: "Deleting…", done: "Chat deleted", what: "delete the chat" },
  leave: { title: "Leave Chat", short: "Leave", busy: "Leaving…", done: "Left chat", what: "leave the chat" },
} as const

export function ChatExitLauncher(props: {
  session: AccountSession
  chatId: ChatID
  viewerId: UserID
  exit: ChatExit
  chatTitle: string
  onDone: (title: string) => void
}) {
  const controller = createModel(() => new DialogController({ role: "alertdialog" }))
  // A launcher lives for one choice in one session: the session does not change.
  const form = createModel(() => new ActionForm(props.session))
  const busy = () => form.busy.get()
  const error = () => form.error.get()
  const words = () => WORDS[props.exit]
  // Open once in the document, after the dialog's own element is attached (its part attaches after this one).
  const openOnMount = () => queueMicrotask(() => controller.open())
  const run = async () => {
    const what = words()
    const outcome = await form.run(
      props.exit === "delete"
        ? { kind: "deleteChat", chatId: props.chatId }
        : { kind: "removeChatParticipant", chatId: props.chatId, userId: props.viewerId },
      what.what,
    )
    if (!outcome) return
    controller.close("action")
    // Every pane on the chat (its messages, its info) goes back to nothing.
    const workspace = props.session.workspace
    for (const pane of workspace.panes.peek()) {
      const destination = pane.entries[pane.index]?.destination
      if (destination && "chatId" in destination && destination.chatId === props.chatId) workspace.replace({ kind: "empty" }, pane.id)
    }
    props.onDone(what.done)
  }
  return (
    <span ref={attach(openOnMount)} {...stylex.attrs(styles.host)}>
      <Dialog
        controller={controller}
        title={words().title}
        description={`${words().short} “${props.chatTitle}”? This removes it from your chat list.`}
        closeButton={false}
        footer={
          <>
            <Button onClick={() => controller.close("button")} disabled={busy()}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void run()} disabled={busy()}>
              {busy() ? words().busy : words().short}
            </Button>
          </>
        }
      >
        <Show when={error()}>
          <p role="alert" {...stylex.attrs(styles.error)}>
            {error()}
          </p>
        </Show>
      </Dialog>
    </span>
  )
}

const styles = stylex.create({
  host: { display: "contents" },
  error: { margin: 0, fontSize: font.sizeCallout, color: color.red },
})
