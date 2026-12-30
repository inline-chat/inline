/**
 * The feed behind the `newReactions` query: reactions to the account's own
 * messages that arrived live, for notifications, after the Mac's
 * `MacNotifications.scheduleReactionNotification`.
 *
 * Reactions are pushed and never replayed by catch-up, so `noteDelivered`
 * sees only live ones; what a fresh read of a message brings never passes
 * through it. One joins the feed when it is somebody else's, at most
 * `maxAgeSeconds` old, not on the message already, and the message is the
 * account's and on the device (memory or disk; the server is never asked: a
 * busy chat's reactions are pushed for everybody's messages). One that is
 * taken back leaves again. The rest is as in `new-messages.ts`.
 */
import type { Reaction, Update } from "@inline-chat/protocol/core"
import { NEW_MESSAGES_RULE, type NewReaction } from "@inline/core-protocol"
import { chatId as makeChatId, messageId as makeMessageId, userId as makeUserId, type UserID } from "@inline/ids"
import { messageKey, type Message, type MessageKey } from "../database/models"

export type NewReactionFeedOptions = {
  userId: UserID
  /** Milliseconds since the epoch. */
  now: () => number
  /** A message in memory. */
  message: (key: MessageKey) => Message | undefined
  /** Read messages from disk into memory. */
  hydrate: (keys: MessageKey[]) => Promise<unknown>
  onChange: () => void
}

type Entry = { readonly reaction: NewReaction; readonly seq: number; readonly arrivedAt: number }

const { limit, maxAgeSeconds, retainSeconds } = NEW_MESSAGES_RULE

export class NewReactionFeed {
  private entries: Entry[] = []
  /** Reactions whose message is being read from disk, until taken back. */
  private readonly reading = new Set<NewReaction>()
  private seq = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false

  constructor(private readonly options: NewReactionFeedOptions) {}

  /** The sequence a new subscription starts after. */
  get cursor() {
    return this.seq
  }

  /** Reactions after `since`, oldest first. */
  since(since: number): NewReaction[] {
    return this.entries.filter((entry) => entry.seq > since).map((entry) => entry.reaction)
  }

  /** Updates about to apply from a push. */
  noteDelivered(updates: readonly Update[]) {
    if (this.stopped) return
    for (const { update } of updates) {
      if (update.oneofKind === "updateReaction" && update.updateReaction.reaction) this.arrived(update.updateReaction.reaction)
      if (update.oneofKind === "deleteReaction") this.takenBack(reactionOf(update.deleteReaction))
    }
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.entries = []
    this.reading.clear()
  }

  private arrived(update: Reaction) {
    const reaction = reactionOf(update)
    if (reaction.userId === this.options.userId) return
    if (this.options.now() / 1_000 - Number(update.date) > maxAgeSeconds) return
    const message = this.message(reaction)
    if (message) return this.add(reaction, message)
    this.reading.add(reaction)
    void this.options
      .hydrate([messageKey(reaction.chatId, reaction.messageId)])
      .catch(() => undefined)
      .then(() => {
        if (this.reading.delete(reaction)) this.add(reaction, this.message(reaction), true)
      })
  }

  /** `applied`: the message was read after the update arrived, so having the reaction says nothing. */
  private add(reaction: NewReaction, message: Message | undefined, applied = false) {
    if (message?.fromId !== this.options.userId) return
    if (!applied && hasReaction(message, reaction)) return
    this.entries.push({ reaction, seq: ++this.seq, arrivedAt: this.options.now() })
    if (this.entries.length > limit) this.entries.splice(0, this.entries.length - limit)
    this.schedule()
    this.options.onChange()
  }

  private takenBack(reaction: NewReaction) {
    for (const reading of this.reading) if (same(reading, reaction)) this.reading.delete(reading)
    this.keep((entry) => !same(entry.reaction, reaction))
  }

  private message({ chatId, messageId }: NewReaction) {
    return this.options.message(messageKey(chatId, messageId))
  }

  private keep(match: (entry: Entry) => boolean) {
    const before = this.entries.length
    this.entries = this.entries.filter(match)
    if (this.entries.length !== before) this.options.onChange()
  }

  private schedule() {
    const head = this.entries[0]
    if (this.timer || this.stopped || !head) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const now = this.options.now()
      this.keep((entry) => now - entry.arrivedAt < retainSeconds * 1_000)
      this.schedule()
    }, Math.max(0, head.arrivedAt + retainSeconds * 1_000 - this.options.now()))
  }
}

const reactionOf = (update: Pick<Reaction, "chatId" | "messageId" | "userId" | "emoji">): NewReaction => ({
  chatId: makeChatId(update.chatId),
  messageId: makeMessageId(update.messageId),
  userId: makeUserId(update.userId),
  emoji: update.emoji,
})

const same = (left: NewReaction, right: NewReaction) =>
  left.chatId === right.chatId && left.messageId === right.messageId && left.userId === right.userId && left.emoji === right.emoji

const hasReaction = (message: Message, { userId, emoji }: NewReaction): boolean =>
  message.reactions?.reactions.some((held) => makeUserId(held.userId) === userId && held.emoji === emoji) ?? false
