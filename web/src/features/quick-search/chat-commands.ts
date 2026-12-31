/**
 * What Quick Search offers for the chat on screen: for a thread, as the Mac's
 * command bar does (`ChatRouteView.commandBar`), Rename Thread, and Follow
 * Thread or Unfollow Thread; for any chat, Send as Silent, Archive or Unarchive, Close from
 * Sidebar and its notifications, which run its sidebar row's menu items. And
 * Sign Out, from anywhere: the page that asks. Registered while Quick Search
 * is wired; a chat's are listed only while the focused pane shows one.
 */

import type { ChatID } from "@inline/ids"
import { computed, type Dispose } from "@inline/reactive"
import { destinationChatId, SIDEBAR_NOTIFICATION_MODES, sidebarRowActions, type AccountSession, type SidebarRowAction } from "@inline/view/features"

export const chatCommandIds = { rename: "chat.rename", follow: "chat.follow", unfollow: "chat.unfollow", silent: "chat.sendSilent", notSilent: "chat.sendNotSilent" } as const

export const registerChatCommands = (session: AccountSession): Dispose => {
  const { actions, client, registry, workspace } = session
  /** The thread the focused pane shows; a direct chat has no name of its own and nothing to follow. */
  const thread = computed<ChatID | undefined>(() => {
    const chatId = destinationChatId(workspace.focusedDestination.get())
    const chat = chatId === undefined ? undefined : client.store.row("chat", chatId).get()
    return chat && chat.peerUserId === undefined ? chatId : undefined
  })
  const following = computed(() => {
    const chatId = thread.get()
    return chatId !== undefined && session.dialogFor(chatId).get()?.followMode === "following"
  })
  /** The items of the sidebar menu of the chat on screen, by ID. */
  const menu = computed(() => {
    const chatId = destinationChatId(workspace.focusedDestination.get())
    const dialog = chatId === undefined ? undefined : session.dialogFor(chatId).get()
    const items = new Map<string, { readonly run: () => void }>()
    if (chatId === undefined || !dialog) return items
    const add = (actions: readonly SidebarRowAction[]) => {
      for (const action of actions) {
        if (action.kind === "submenu") add(action.actions)
        // The mode it has already is nothing to do.
        else if (action.kind !== "separator" && !(action.kind === "radio" && action.checked)) items.set(action.id === "archive" && dialog.archived ? "unarchive" : action.id, action)
      }
    }
    add(sidebarRowActions(actions, { ...dialog, chatId, hasUnread: false, pinned: dialog.pinned === true, selected: true }))
    return items
  })
  const fromMenu = (id: string, title: string, keywords: readonly string[]) =>
    registry.register({
      id: `chat.${id}`,
      title,
      category: "chat",
      keywords,
      enabled: computed(() => menu.get().has(id)),
      run: () => menu.peek().get(id)?.run(),
    })
  const onThread = (run: (chatId: ChatID) => void) => () => {
    const chatId = thread.peek()
    if (chatId !== undefined) run(chatId)
  }
  /** The chat whose composer is on screen: what "Send as Silent" is about. */
  const composing = computed<ChatID | undefined>(() => {
    const destination = workspace.focusedDestination.get()
    return destination.kind === "chat" ? destination.chatId : undefined
  })
  const silent = computed(() => {
    const chatId = composing.get()
    return chatId !== undefined && session.drafts.silent(chatId).get()
  })
  const setSilent = (on: boolean) => {
    const chatId = composing.peek()
    if (chatId !== undefined) session.drafts.silent(chatId).set(on)
  }
  const silentWords = ["silent", "silently", "mute", "quiet", "sound", "send"]
  const follow = ["thread", "messages", "sidebar"]
  const disposers = [
    registry.register({
      id: chatCommandIds.rename,
      title: "Rename Thread",
      category: "chat",
      keywords: ["rename", "renaming", "title", "thread", "chat", "name"],
      enabled: computed(() => thread.get() !== undefined),
      run: onThread((chatId) => actions.renameThread(chatId)),
    }),
    registry.register({
      id: chatCommandIds.follow,
      title: "Follow Thread",
      category: "chat",
      keywords: follow,
      enabled: computed(() => thread.get() !== undefined && !following.get()),
      run: onThread((chatId) => void actions.followThread(chatId, true)),
    }),
    registry.register({
      id: chatCommandIds.unfollow,
      title: "Unfollow Thread",
      category: "chat",
      keywords: follow,
      enabled: following,
      run: onThread((chatId) => void actions.followThread(chatId, false)),
    }),
    registry.register({
      id: chatCommandIds.silent,
      title: "Send as Silent",
      category: "chat",
      keywords: silentWords,
      enabled: computed(() => composing.get() !== undefined && !silent.get()),
      run: () => setSilent(true),
    }),
    registry.register({
      id: chatCommandIds.notSilent,
      title: "Stop Sending as Silent",
      category: "chat",
      keywords: silentWords,
      enabled: silent,
      run: () => setSilent(false),
    }),
    fromMenu("archive", "Archive", ["archive", "chat", "hide"]),
    fromMenu("unarchive", "Unarchive", ["unarchive", "archive", "chat"]),
    fromMenu("close", "Close from Sidebar", ["close", "chat", "sidebar", "remove"]),
    ...SIDEBAR_NOTIFICATION_MODES.map(({ mode, label }) =>
      fromMenu(`notifications-${mode}`, `Notifications: ${label}`, ["notifications", "alerts", label, ...(mode === "none" ? ["mute", "silence"] : [])]),
    ),
    registry.register({
      id: "account.signOut",
      title: "Sign Out…",
      category: "navigation",
      keywords: ["sign out", "log out", "logout", "account"],
      run: () => {
        const account = { kind: "settings", page: "account" } as const
        // Within Settings a page takes the last one's place (`SettingsPaneModel`).
        if (workspace.focusedDestination.peek().kind === "settings") workspace.replace(account)
        else workspace.open(account)
      },
    }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
