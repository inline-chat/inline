/**
 * Chat info's Threads tab: the threads started in a chat, or shared with a
 * direct chat's person or bot, over the core's `relatedThreads` query. The
 * device's are listed at once; the server's pages join them.
 *
 * Mac reference: `PeerInfoMacThreadsList.swift`, `PeerInfoThreadsModel.swift`.
 */

import { createTimeFormatter, userShortName } from "@inline/chat-ui"
import type { RowKey } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { computed, plainEqual, type ReadSignal, type StoreClient } from "@inline/reactive"
import type { Part } from "@inline/ui"
import { chatAvatar, chatTitle, sidebarPreview, type AvatarInput } from "@inline/view/features"
import { createSentinel, listFooter, type ListFooter } from "./paged-list"

export type ThreadItem = {
  readonly chatId: ChatID
  readonly title: string
  readonly avatar: Extract<AvatarInput, { kind: "chat" }> | undefined
  /** "Ada: see you there", after the space's name for a thread shared with somebody. */
  readonly detail: string
  /** "3:07 PM" today, "Yesterday", "Nov 17, 2026". */
  readonly timeText: string | undefined
  readonly unread: number
}

export type ThreadsModel = {
  /** Chat row keys, the latest activity first. */
  readonly ids: ReadSignal<readonly RowKey[]>
  item(key: RowKey): ReadSignal<ThreadItem | undefined>
  readonly footer: ReadSignal<ListFooter>
  loadMore(): void
  retry(): void
  readonly sentinel: Part
  dispose(): void
}

export const createThreadsModel = (options: {
  readonly client: StoreClient
  readonly chatId: ChatID
  /** They are those shared with somebody, from any space. */
  readonly shared: ReadSignal<boolean>
  readonly timeZone?: string
}): ThreadsModel => {
  const { client, chatId, shared } = options
  const store = client.store
  const time = createTimeFormatter(options.timeZone ? { timeZone: options.timeZone } : {})
  const handle = client.subscribe({ kind: "relatedThreads", chatId })
  const resource = computed(() => {
    const value = handle.resource.get()
    return value?.kind === "relatedThreads" ? value : undefined
  }, { equals: plainEqual })
  const ids = computed<readonly RowKey[]>(() => handle.list.get(), { equals: plainEqual })
  const footer = computed(
    () => listFooter(resource.get(), ids.get().length === 0, shared.get() ? "No shared threads yet." : "No threads yet."),
    { equals: plainEqual },
  )

  const items = new Map<RowKey, ReadSignal<ThreadItem | undefined>>()
  const item = (key: RowKey) => {
    let cached = items.get(key)
    if (cached) return cached
    cached = computed<ThreadItem | undefined>(
      () => {
        const chat = store.rowByKey(key).get()
        if (chat?.kind !== "chat") return undefined
        const last = chat.lastMessageRowId ? store.row("message", chat.lastMessageRowId).get() : undefined
        const sender = last ? store.row("user", last.fromId).get() : undefined
        const preview = sidebarPreview(undefined, last, sender ? { sender: userShortName(sender) } : {})
        const text = preview.kind === "message" ? [preview.sender, preview.text].filter(Boolean).join(": ") : ""
        const space = shared.get() && chat.spaceId ? store.row("space", chat.spaceId).get()?.name : undefined
        const avatar = chatAvatar(chat.id, chat, undefined, undefined)
        const date = chat.lastActivityDate
        const day = date === undefined ? undefined : time.dayLabel(date)
        return {
          chatId: chat.id,
          title: chatTitle(chat, undefined),
          avatar: avatar.kind === "chat" ? avatar : undefined,
          detail: [space, text].filter(Boolean).join(" · "),
          timeText: date === undefined ? undefined : day?.kind === "today" ? time.time(date) : day?.text,
          unread: chat.dialogId ? (store.row("dialog", chat.dialogId).get()?.unreadCount ?? 0) : 0,
        }
      },
      { equals: plainEqual },
    )
    items.set(key, cached)
    return cached
  }

  /** The page that failed is asked for the same way. */
  const loadMore = () => handle.ensure("older")
  const sentinel = createSentinel(footer, loadMore)
  return {
    ids,
    item,
    footer,
    loadMore,
    retry: loadMore,
    sentinel: sentinel.part,
    dispose: () => {
      sentinel.dispose()
      handle.unsubscribe()
      items.clear()
    },
  }
}
