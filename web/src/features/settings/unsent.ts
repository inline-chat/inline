/**
 * How many messages from this device the server does not have yet, for the
 * sign-out warning. A lower bound: it reads each chat's newest message from
 * the chat list (`sidebar` query, mode `all`), so it counts one per chat and
 * misses a failed send with newer messages after it, and archived chats. An
 * exact count needs one from the core. Framework-free.
 */

import type { ChatRow, DialogRow, MessageRow } from "@inline/core-protocol"
import { computed, type ReadSignal, type StoreClient } from "@inline/reactive"

export class UnsentMessages {
  readonly count: ReadSignal<number>
  readonly #stop: () => void

  constructor(client: Pick<StoreClient, "subscribe" | "store">) {
    const chats = client.subscribe({ kind: "sidebar", mode: "all" })
    const { store } = client
    this.count = computed(() => {
      let count = 0
      for (const key of chats.list.get()) {
        const dialog = store.rowByKey(key).get() as DialogRow | undefined
        const chat: ChatRow | undefined = dialog && store.row("chat", dialog.chatId).get()
        const last: MessageRow | undefined =
          chat?.lastMessageRowId === undefined ? undefined : store.row("message", chat.lastMessageRowId).get()
        if (last?.out && last.state !== "sent") count += 1
      }
      return count
    })
    this.#stop = () => chats.unsubscribe()
  }

  dispose(): void {
    this.#stop()
  }
}
