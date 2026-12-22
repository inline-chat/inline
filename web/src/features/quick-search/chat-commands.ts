/**
 * What Quick Search offers for the thread on screen, as the Mac's command
 * bar does (`ChatRouteView.commandBar`): Rename Thread, and Follow Thread or
 * Unfollow Thread. Registered while Quick Search is wired; listed only while
 * the focused pane shows a thread.
 */

import type { ChatID } from "@inline/ids"
import { computed, type Dispose } from "@inline/reactive"
import { destinationChatId, type AccountSession } from "@inline/view/features"

export const chatCommandIds = { rename: "chat.rename", follow: "chat.follow", unfollow: "chat.unfollow" } as const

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
  const onThread = (run: (chatId: ChatID) => void) => () => {
    const chatId = thread.peek()
    if (chatId !== undefined) run(chatId)
  }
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
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
