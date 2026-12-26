/**
 * What the list's menu does to every open chat at once (Mac: the open chats'
 * cleanup menu). Loaded with the content chunk; nothing here is on the first
 * frame.
 *
 * Each chat goes through its own row's action, so one here means what it
 * means there: closing leaves the chat on screen first, and reading reads its
 * mentions and reactions too. The connection sends a long list a part at a
 * time (`MAX_UNANSWERED` in the client's realtime).
 */

import type { MenuEntry } from "@inline/ui"
import { activityBadge, sidebarRowActions, type AccountSession, type SidebarItem } from "@inline/view/features"
import type { ConfirmRequest } from "../chat/message-actions"

export const openChatsMenu = (session: AccountSession, ask: (request: ConfirmRequest) => void): readonly MenuEntry[] => {
  const { sidebar, actions } = session
  if (sidebar.mode.get() !== "inbox") return []
  const chats = () => sidebar.items.get().flatMap((key) => sidebar.item(key).get() ?? [])
  const unread = () => chats().filter((chat) => chat.hasUnread || activityBadge(chat) !== undefined)
  // Pinned chats are kept on purpose: they stay, as on the Mac.
  const closable = () => chats().filter((chat) => !chat.pinned)
  const each = (list: readonly SidebarItem[], id: "read" | "close") => {
    for (const chat of list) {
      const action = sidebarRowActions(actions, chat).find((entry) => entry.id === id)
      if (action && "run" in action) action.run()
    }
  }
  return [
    { type: "separator", id: "openChats" },
    { type: "item", id: "readAll", label: "Mark All as Read", disabled: unread().length === 0, onSelect: () => each(unread(), "read") },
    {
      type: "item",
      id: "closeAll",
      label: "Close All\u2026",
      disabled: closable().length === 0,
      onSelect: () =>
        ask({
          title: "Close all open chats?",
          description: "Pinned chats stay. Find the others again in All Chats.",
          confirmLabel: "Close All",
          destructive: false,
          run: () => each(closable(), "close"),
        }),
    },
  ]
}
