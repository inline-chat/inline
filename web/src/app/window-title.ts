/**
 * The window's title: the browser tab's, and what the browser's history
 * lists. The focused pane's chat by name, or what the pane shows otherwise:
 * "Launch · Inline" (the Mac names a window's tab after its chat). The unread
 * badge puts its "(3) " in front (`packages/platform`, `web/badge.ts`).
 */
import { userDisplayName } from "@inline/chat-ui"
import { computed, effect, untracked, type Dispose } from "@inline/reactive"
import { chatTitle, destinationChatId, peerUserIdOf, type AccountSession } from "@inline/view/features"
import { destinationTitle } from "./pane-registry"

const APP_NAME = "Inline"

/** What the focused pane shows. Undefined with nothing open, and for a chat this device does not know (yet). */
const shownName = (session: AccountSession): string | undefined => {
  const destination = session.workspace.focusedDestination.get()
  if (!destination || destination.kind === "empty") return undefined
  const chatId = destinationChatId(destination)
  const { store } = session.client
  if (destination.kind === "user") {
    const user = store.row("user", destination.userId).get()
    if (user) return userDisplayName(user)
  }
  if (destination.kind === "space") {
    const space = store.row("space", destination.spaceId).get()
    if (space?.name) return space.name
  }
  if (chatId === undefined) return destinationTitle(destination)
  const chat = store.row("chat", chatId).get()
  const peerId = peerUserIdOf(session.dialogFor(chatId).get(), chat)
  const peer = peerId === undefined ? undefined : store.row("user", peerId).get()
  if (!chat || (peerId !== undefined && !peer)) return undefined
  return chatTitle(chat, peer, peerId)
}

export const attachWindowTitle = (session: AccountSession, window: { setTitle(title: string): void }): Dispose => {
  const name = computed(() => shownName(session))
  const stop = effect(() => {
    const shown = name.get()
    untracked(() => window.setTitle(shown ? `${shown} · ${APP_NAME}` : APP_NAME))
  })
  return () => {
    stop()
    window.setTitle(APP_NAME)
  }
}
