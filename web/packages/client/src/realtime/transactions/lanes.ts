import type { InputPeer } from "@inline-chat/protocol/core"
import type { ChatID, UserID } from "@inline/ids"
import type { UserGroupID } from "../../database/models"
import type { TransactionId } from "./transaction-id"
import type { Transaction } from "./transaction"

/** A message on its way out: it goes after the ones accepted before it in its chat. */
export type OutgoingSend = {
  readonly chatId: ChatID
  readonly randomId: bigint
}

const peerKey = (peer: InputPeer | undefined) => {
  const type = peer?.type
  return type?.oneofKind === "user" ? `user:${type.user.userId}` : type?.oneofKind === "chat" ? `chat:${type.chat.chatId}` : "self"
}

/**
 * What is changed one step at a time (Mac `TransactionExecutionKeys`, which
 * has none for a chat's place in the sidebar and for its people).
 */
export const lanes = {
  /** What is done to the messages of a chat: edits, reactions, deletions. */
  messages: (chatId: ChatID) => `messages:${chatId}`,
  pins: (peer: InputPeer) => `pins:${peerKey(peer)}`,
  /** How far a chat was read, and whether it is marked unread. */
  readState: (peer: InputPeer | undefined) => `read:${peerKey(peer)}`,
  /** A chat's row in the sidebar: open, archived, its place, following, notifications. */
  dialog: (peer: InputPeer) => `dialog:${peerKey(peer)}`,
  /** Whether one person or group is in a chat. */
  participant: ({ chatId, userId, groupId }: { chatId: ChatID; userId?: UserID; groupId?: UserGroupID }) =>
    `participant:${chatId}:${userId ?? `group:${groupId}`}`,
  settings: "settings",
}

export type Place = { readonly lane: string; readonly holder: string }

/** The messages of a chat on their way out. */
export const sendLane = (chatId: ChatID) => `send:${chatId}`

/** A message has its place by its random ID: it can take it before it is queued. */
export const sendPlace = ({ chatId, randomId }: OutgoingSend): Place => ({ lane: sendLane(chatId), holder: `${randomId}` })

export const placeOf = (id: TransactionId, { outgoing, lane }: Transaction): Place | undefined =>
  outgoing ? sendPlace(outgoing) : lane === undefined ? undefined : { lane, holder: id }

/**
 * Keeps in order what must not be done in another one: the messages of a chat
 * (Mac `OutgoingSendOrder`) and the changes of one thing (Mac `executionKey`).
 *
 * The server runs a connection's calls side by side, so of two on their way
 * at once either can come first: a second message lands before the first, a
 * chat taken back out of the archive stays in it. Each takes a place in its
 * lane when it is accepted (media before it has uploaded) and goes out once
 * every earlier one there is answered, refused or cancelled.
 */
export class Lanes {
  /** Who waits in each lane, first to go first. The ones after a `passed` place do not wait for it. */
  private readonly lanes = new Map<string, { readonly holder: string; readonly at: number; passed: boolean }[]>()
  private readonly laneOf = new Map<string, string>()

  /**
   * Take a place at the end; one that has a place keeps it. `at` is for work
   * an earlier session accepted: it goes by its time, before everything
   * accepted since.
   */
  admit({ lane, holder }: Place, at = Number.POSITIVE_INFINITY) {
    if (this.laneOf.has(holder)) return
    const waiting = this.lanes.get(lane) ?? []
    const later = waiting.findIndex((place) => place.at > at)
    waiting.splice(later === -1 ? waiting.length : later, 0, { holder, at, passed: false })
    this.lanes.set(lane, waiting)
    this.laneOf.set(holder, lane)
  }

  /** What waits in one lane goes on in another, after what is there. */
  join(lane: string, into: string) {
    const moved = this.lanes.get(lane)
    if (!moved || lane === into) return
    this.lanes.delete(lane)
    this.lanes.set(into, [...(this.lanes.get(into) ?? []), ...moved])
    for (const { holder } of moved) this.laneOf.set(holder, into)
  }

  /** Give the place up. True when it had one: the next in its lane may go. */
  settle(holder: string): boolean {
    const lane = this.laneOf.get(holder)
    if (lane === undefined) return false
    this.laneOf.delete(holder)
    const waiting = this.lanes.get(lane)!.filter((place) => place.holder !== holder)
    if (waiting.length > 0) this.lanes.set(lane, waiting)
    else this.lanes.delete(lane)
    return true
  }

  /**
   * Whether the ones after it are to wait for it. No more once it went out and
   * got no answer for a while. It keeps its place: when it has to go out again,
   * they wait again.
   */
  setPassed(holder: string, passed: boolean) {
    const place = this.lanes.get(this.laneOf.get(holder) ?? "")?.find((one) => one.holder === holder)
    if (place) place.passed = passed
  }

  /** Whether everything before it is settled, or passed. One without a place waits for nothing. */
  isNext(holder: string): boolean {
    const lane = this.laneOf.get(holder)
    return lane === undefined || this.lanes.get(lane)!.find((place) => !place.passed || place.holder === holder)!.holder === holder
  }

  clear() {
    this.lanes.clear()
    this.laneOf.clear()
  }
}
