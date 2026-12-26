/**
 * A bot's guess at this user's next message in a chat, after the Mac's
 * `ComposeSuggestions.swift`: one per chat, in memory only.
 *
 * It follows a message. Once a later one from anyone but the bot is on this
 * device, sent here or received, it is stale: dropped, or not taken when it
 * comes late. The bot takes it back by sending it empty.
 */
import type { UpdateComposeSuggestion, Update } from "@inline-chat/protocol/core"
import { compareInlineIds, messageId as makeMessageId, userId as makeUserId, type ChatID, type MessageID, type UserID } from "@inline/ids"
import type { DbResidentChangeBatch } from "../database"
import { DbObjectKind, type Message } from "../database/models"
import { chatOfPeer, type PeerContext } from "./peers"

export type SuggestionOptions = PeerContext & {
  /** The chat's last message on this device. */
  lastMessage: (chatId: ChatID) => MessageID | undefined
  onChange: (chatId: ChatID) => void
}

type Held = { botUserId: UserID; text: string; after: MessageID }

export class SuggestionStore {
  private readonly held = new Map<ChatID, Held>()
  /** The newest message seen per chat and sender, for a suggestion that comes after the chat moved on. */
  private readonly newest = new Map<ChatID, Map<UserID, MessageID>>()
  private stopped = false

  constructor(private readonly options: SuggestionOptions) {}

  text(chatId: ChatID): string | undefined {
    return this.held.get(chatId)?.text
  }

  /** The user typed, took or dismissed it. */
  dismiss(chatId: ChatID) {
    if (this.held.delete(chatId)) this.options.onChange(chatId)
  }

  observe(updates: readonly Update[]) {
    if (this.stopped) return
    for (const { update } of updates) {
      if (update.oneofKind === "composeSuggestion") this.suggested(update.composeSuggestion)
    }
  }

  /** Messages as they land in the replica. Older ones, from history, change nothing. */
  landed(batch: DbResidentChangeBatch) {
    if (this.stopped) return
    for (const change of batch.changes) {
      if (change.kind !== DbObjectKind.Message || !change.object) continue
      const { chatId, fromId, messageId: id } = change.object as Message
      // A send still on its way has no message ID yet.
      if (id.startsWith("-")) continue
      let senders = this.newest.get(chatId)
      if (!senders) this.newest.set(chatId, (senders = new Map()))
      const seen = senders.get(fromId)
      if (!seen || compareInlineIds(id, seen) > 0) senders.set(fromId, id)
      const held = this.held.get(chatId)
      if (held && held.botUserId !== fromId && compareInlineIds(id, held.after) > 0) this.dismiss(chatId)
    }
  }

  stop() {
    this.stopped = true
    this.held.clear()
    this.newest.clear()
  }

  private suggested(update: UpdateComposeSuggestion) {
    const botUserId = makeUserId(update.userId)
    const chatId = chatOfPeer(update.peerId, botUserId, this.options)
    if (!chatId) return
    const text = update.text.trim()
    if (!text) {
      if (this.held.get(chatId)?.botUserId === botUserId) this.dismiss(chatId)
      return
    }
    // Without one it follows what is here now.
    const after =
      update.afterMessageId === undefined ? (this.options.lastMessage(chatId) ?? makeMessageId(0)) : makeMessageId(update.afterMessageId)
    for (const [sender, id] of this.newest.get(chatId) ?? []) {
      if (sender !== botUserId && compareInlineIds(id, after) > 0) return
    }
    this.held.set(chatId, { botUserId, text, after })
    this.options.onChange(chatId)
  }
}
