/**
 * "Delete Chat…" and "Leave Chat…" from the chat's More menu and its Chat Info (Mac
 * `ChatDestructiveAction`): the thread's creator deletes it for everyone;
 * anyone else in a private space thread leaves it. One question, in the
 * Mac's words, then the chat leaves every pane showing it.
 * `ChatExitLauncher` opens at once when it is mounted.
 */

import type { ChatID } from "@inline/ids"
import { attach, createModel } from "@inline/reactive/solid"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { ConfirmDialog } from "../account-panes/ConfirmDialog"
import { Confirmation } from "../account-panes/form-model"
import type { ChatExit } from "./chat-exit"

const WORDS = {
  delete: {
    title: (chat: string) => `Delete “${chat}” for everyone?`,
    description: () => "All its messages and any reply threads are deleted. This can’t be undone.",
    short: "Delete", busy: "Deleting…", done: "Chat deleted", what: "delete the chat",
  },
  leave: {
    title: () => "Leave Chat",
    description: (chat: string) => `Leave “${chat}”? This removes it from your chat list.`,
    short: "Leave", busy: "Leaving…", done: "Left chat", what: "leave the chat",
  },
} as const

export function ChatExitLauncher(props: {
  session: AccountSession
  chatId: ChatID
  exit: ChatExit
  chatTitle: string
  onDone: (title: string) => void
}) {
  // A launcher lives for one choice in one session: the session does not change.
  const confirmation = createModel(() => new Confirmation(props.session))
  const words = () => WORDS[props.exit]
  // Open once in the document, after the dialog's own element is attached (its part attaches after this one).
  const openOnMount = () => queueMicrotask(() => confirmation.ask())
  const run = () => {
    const { session, chatId, exit, onDone } = props
    const { what, done } = words()
    void confirmation.confirm((form) =>
      form.follow(() => {
        const handle = session.exitChat(chatId, exit, what)
        // The session closes the chat's panes, this dialog with them, so what it says next does not wait for the dialog.
        void handle.outcome.then((outcome) => {
          if (outcome.status === "confirmed") onDone(done)
        })
        return handle
      }, what),
    )
  }
  return (
    <span ref={attach(openOnMount)} {...stylex.attrs(styles.host)}>
      <ConfirmDialog
        confirmation={confirmation}
        title={words().title(props.chatTitle)}
        description={words().description(props.chatTitle)}
        action={words().short}
        busyAction={words().busy}
        onConfirm={run}
      />
    </span>
  )
}

const styles = stylex.create({
  host: { display: "contents" },
})
