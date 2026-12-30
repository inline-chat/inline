/**
 * Who a session's composers can `@` besides the people of the chat and its
 * space: people the account has direct chats with, and its own bots. One for
 * the session (`ShellModel.mentionPeople`), so a chat opened later has them
 * at its first `@`.
 *
 * `suggestions` is all a composer needs, in a chat or in a thread that does
 * not exist yet (New Thread): it takes who is in and which space, and its
 * `suggest` is the composer model's option.
 *
 * Nothing is asked for before the first `suggestions`. Direct chats, archived
 * ones too, then come from the device and stay current; the bots, which only
 * the server lists, are asked for each time.
 */

import { rowKey, type BotSummary, type ChatRow, type DialogRow } from "@inline/core-protocol"
import type { SpaceID, UserID } from "@inline/ids"
import { computed, plainEqual, signal, type ReadSignal, type SubscriptionHandle } from "@inline/reactive"
import { actionHandle, type AccountSession } from "@inline/view/features"
import type { ParticipantAccess } from "../chat-info/participants-model"
import { createMentionSuggestions, type DirectPeer, type MentionSuggestions } from "./suggest"

export type MentionScope = {
  /** Who is in: people and groups. */
  readonly access: ReadSignal<ParticipantAccess>
  /** Which space: its members and groups are offered. None for a home thread. */
  readonly spaceId: ReadSignal<SpaceID | undefined>
  /** Who spoke in the chat, most recent first (`recentSenders`). */
  readonly recentSenders?: ReadSignal<readonly UserID[]>
}

export class MentionPeople {
  readonly #session: Pick<AccountSession, "client" | "userId" | "intents">
  readonly #chats = signal<readonly SubscriptionHandle[]>([])
  readonly #bots = signal<readonly BotSummary[]>([], { equals: plainEqual })
  #askingForBots = false
  #disposed = false

  /** The people of the direct chats that have a message, each once. */
  readonly directPeers: ReadSignal<readonly DirectPeer[]> = computed(
    () => {
      const { store } = this.#session.client
      const peers = new Map<UserID, DirectPeer>()
      for (const handle of this.#chats.get()) {
        for (const key of handle.list.get()) {
          const dialog = store.rowByKey(key).get() as DialogRow | undefined
          if (dialog?.kind !== "dialog") continue
          const chat = store.rowByKey(rowKey("chat", dialog.chatId)).get() as ChatRow | undefined
          const userId = chat?.peerUserId
          if (userId === undefined || (chat!.lastMessageId === undefined && chat!.lastMessageRowId === undefined)) continue
          peers.set(userId, {
            userId,
            ...(chat!.lastActivityDate !== undefined ? { lastMessageDate: chat!.lastActivityDate } : {}),
            ...(dialog.pinned ? { pinned: true } : {}),
          })
        }
      }
      return [...peers.values()]
    },
    { equals: plainEqual },
  )

  constructor(session: Pick<AccountSession, "client" | "userId" | "intents">) {
    this.#session = session
  }

  /** The account's own bots, as the server last listed them. */
  get ownBots(): ReadSignal<readonly BotSummary[]> {
    return this.#bots
  }

  /** `@` suggestions for one composer, which disposes them. */
  suggestions(scope: MentionScope): MentionSuggestions {
    const { client, userId } = this.#session
    this.#ask()
    return createMentionSuggestions({
      client,
      viewerId: userId,
      participants: scope,
      directPeers: this.directPeers,
      ownBots: this.#bots,
      ...(scope.recentSenders ? { recentSenders: scope.recentSenders } : {}),
    })
  }

  #ask(): void {
    if (this.#disposed) return
    const { client, intents } = this.#session
    if (this.#chats.peek().length === 0) {
      this.#chats.set([client.subscribe({ kind: "sidebar", mode: "all" }), client.subscribe({ kind: "sidebar", mode: "archived" })])
    }
    if (this.#askingForBots) return
    this.#askingForBots = true
    // Not had (offline): the ones from before stay, and the next composer asks again.
    void actionHandle(client.intent({ kind: "listBots" }), "load your bots", { store: client.store, tracker: intents }).outcome.then((outcome) => {
      this.#askingForBots = false
      if (!this.#disposed && outcome.status === "confirmed") this.#bots.set(outcome.bots ?? [])
    })
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const handle of this.#chats.peek()) handle.unsubscribe()
  }
}
