import type { ChatID } from "@inline/ids"

/** A message on its way out: it goes after the ones accepted before it in its chat. */
export type OutgoingSend = {
  readonly chatId: ChatID
  readonly randomId: bigint
}

type Place = { readonly randomId: bigint; readonly at: number }

/**
 * Keeps the messages of one chat in the order they were sent (Mac
 * `OutgoingSendOrder`).
 *
 * The server runs a connection's calls side by side and numbers a message
 * when it stores it, so two sends on their way at once can land in either
 * order. Each message takes a place when it is accepted (media before it has
 * uploaded) and goes out once every earlier one in its chat is answered,
 * refused or cancelled.
 */
export class SendOrder {
  /** Places per chat, first to go first. */
  private readonly lanes = new Map<ChatID, Place[]>()
  private readonly chats = new Map<bigint, ChatID>()

  /**
   * Take a place at the end; one that has a place keeps it. `at` is for a
   * message an earlier session accepted: it goes by its time, before
   * everything accepted since.
   */
  admit({ chatId, randomId }: OutgoingSend, at = Number.POSITIVE_INFINITY) {
    if (this.chats.has(randomId)) return
    const lane = this.lanes.get(chatId) ?? []
    const later = lane.findIndex((place) => place.at > at)
    lane.splice(later === -1 ? lane.length : later, 0, { randomId, at })
    this.lanes.set(chatId, lane)
    this.chats.set(randomId, chatId)
  }

  /** Give the place up. True when it had one: the next message may go. */
  settle(randomId: bigint): boolean {
    const chatId = this.chats.get(randomId)
    if (chatId === undefined) return false
    this.chats.delete(randomId)
    const lane = this.lanes.get(chatId)!.filter((place) => place.randomId !== randomId)
    if (lane.length > 0) this.lanes.set(chatId, lane)
    else this.lanes.delete(chatId)
    return true
  }

  /** Whether everything before it is settled. A message without a place waits for nothing. */
  isNext(randomId: bigint): boolean {
    const chatId = this.chats.get(randomId)
    return chatId === undefined || this.lanes.get(chatId)![0]!.randomId === randomId
  }

  clear() {
    this.lanes.clear()
    this.chats.clear()
  }
}
