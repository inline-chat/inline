/**
 * What the list's menu does to every open chat at once (Mac: the open chats'
 * cleanup menu).
 *
 * Reading goes through each row's own action, so it reads mentions and
 * reactions too; closing closes them together, so one Undo brings them back. The connection sends a long list a part at a
 * time (`MAX_UNANSWERED` in the client's realtime).
 */

import type { MenuEntry } from "@inline/ui"
import { activityBadge, sidebarRowActions, type AccountSession } from "@inline/view/features"
import type { ConfirmRequest } from "../chat/message-actions"

export const openChatsMenu = (session: AccountSession, ask: (request: ConfirmRequest) => void): readonly MenuEntry[] => {
  const { sidebar, actions } = session
  if (sidebar.mode.get() !== "inbox") return []
  const chats = () => sidebar.items.get().flatMap((key) => sidebar.item(key).get() ?? [])
  const unread = () => chats().filter((chat) => chat.hasUnread || activityBadge(chat) !== undefined)
  // What is pinned is kept on purpose, with the chats in a pinned folder and the threads under a pinned chat: it stays, as on the Mac.
  const closable = () => chats().filter((chat) => !sidebar.amongPinned(chat.key))
  const readAll = () => {
    for (const chat of unread()) {
      const action = sidebarRowActions(actions, chat).find((entry) => entry.id === "read")
      if (action && "run" in action) action.run()
    }
  }
  /** Together, so one Undo brings them all back. The one on screen is left first: selected, it would stay in the list. */
  const closeAll = () => {
    const list = closable()
    if (list.some((chat) => chat.selected)) actions.lists.hooks.peek().open?.({ kind: "empty" })
    actions.closeChats(list.flatMap((chat) => (chat.temporary ? [] : [chat.chatId])))
  }
  return [
    { type: "separator", id: "openChats" },
    { type: "item", id: "readAll", label: "Mark All as Read", disabled: unread().length === 0, onSelect: readAll },
    {
      type: "item",
      id: "closeAll",
      label: "Close All\u2026",
      disabled: closable().length === 0,
      onSelect: () =>
        ask({
          title: sidebar.space.peek() === undefined ? "Close all open chats?" : "Close all open chats in this space?",
          description: "Pinned chats stay. Find the others again in All Chats.",
          confirmLabel: "Close All",
          destructive: false,
          run: closeAll,
        }),
    },
  ]
}
