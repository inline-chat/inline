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
import { useModel, useSignal } from "@inline/reactive/react"
import { DialogController } from "@inline/ui"
import { Button, Dialog } from "@inline/ui/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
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
  const controller = useModel(() => new DialogController({ role: "alertdialog" }))
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const busy = useSignal(form.busy)
  const error = useSignal(form.error)
  const words = WORDS[props.exit]
  const openOnMount = useModel(
    () => (element: HTMLElement | null) => {
      if (element) queueMicrotask(() => controller.open())
    },
    [controller],
  )
  const run = async () => {
    const outcome = await form.run(
      props.exit === "delete"
        ? { kind: "deleteChat", chatId: props.chatId }
        : { kind: "removeChatParticipant", chatId: props.chatId, userId: props.viewerId },
      words.what,
    )
    if (!outcome) return
    controller.close("action")
    // Every pane on the chat (its messages, its info) goes back to nothing.
    const workspace = props.session.workspace
    for (const pane of workspace.panes.peek()) {
      const destination = pane.entries[pane.index]?.destination
      if (destination && "chatId" in destination && destination.chatId === props.chatId) workspace.replace({ kind: "empty" }, pane.id)
    }
    props.onDone(words.done)
  }
  return (
    <span ref={openOnMount} {...stylex.props(styles.host)}>
      <Dialog
        controller={controller}
        title={words.title}
        description={`${words.short} “${props.chatTitle}”? This removes it from your chat list.`}
        closeButton={false}
        footer={
          <>
            <Button onClick={() => controller.close("button")} disabled={busy}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void run()} disabled={busy}>
              {busy ? words.busy : words.short}
            </Button>
          </>
        }
      >
        {error ? (
          <p role="alert" {...stylex.props(styles.error)}>
            {error}
          </p>
        ) : null}
      </Dialog>
    </span>
  )
}

const styles = stylex.create({
  host: { display: "contents" },
  error: { margin: 0, fontSize: font.sizeCallout, color: color.red },
})
