import type { ChatAcknowledgement, GetChatHistoryResult, Update } from "@inline-chat/protocol/core"
import { chatId as makeChatId, messageId as makeMessageId, userId as makeUserId, type ChatID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, messageKey, type Message, type MessageAckState } from "../../database/models"
import { upsertUser } from "../transactions/mappers"

/*
 * "I've got this" on a message (InlineKit's `Acknowledgement`). Unlike a
 * reaction it is in the chat's history, and each state has a revision: the
 * sequence it was recorded at. Whatever order they come in, live, in a page or
 * from the disk, the highest revision is how it stands. One taken back stays
 * with its revision, or an older copy would bring it back.
 */

/**
 * The message an ack is of, and its state there. The rest of the update is one
 * marker per person and chat, for older apps; one stored before there were
 * more has only that.
 */
const stateOf = (ack: ChatAcknowledgement): { messageId: bigint; state: MessageAckState } | undefined => {
  const { messageId, userId, revision, cleared } = ack.messageAck ?? { ...ack, messageId: ack.maxId }
  if (ack.chatId <= 0n || messageId <= 0n || userId <= 0n || userId !== ack.userId || revision < 0n) return undefined
  return { messageId, state: { userId: makeUserId(userId), revision: Number(revision), cleared } }
}

export const ackUpdateTargetKey = ({ update }: Update): string | undefined => {
  if (update.oneofKind !== "acknowledgement") return undefined
  const about = stateOf(update.acknowledgement)
  return about && messageKey(makeChatId(update.acknowledgement.chatId), makeMessageId(about.messageId))
}

/** With these on top. People stay in the order of their IDs, as on the Mac, so nobody's face moves. */
const merged = (acks: readonly MessageAckState[], newer: readonly MessageAckState[]): MessageAckState[] => {
  const byUser = new Map(acks.map((ack) => [ack.userId, ack]))
  for (const ack of newer) {
    const here = byUser.get(ack.userId)
    if (!here || ack.revision > here.revision) byUser.set(ack.userId, ack)
  }
  return [...byUser.values()].sort((left, right) => (BigInt(left.userId) < BigInt(right.userId) ? -1 : 1))
}

const putAcks = (db: Db, message: Message, acks: MessageAckState[]) => {
  const before = message.acks ?? []
  const same = (ack: MessageAckState, index: number) => ack.userId === before[index]!.userId && ack.revision === before[index]!.revision
  if (acks.length === before.length && acks.every(same)) return
  db.replace({ ...message, acks: acks.length > 0 ? acks : undefined })
}

/** Idempotent, for a live update and one that waited for its message. */
export const applyResidentAckUpdate = (db: Db, { update }: Update): "applied" | "missingMessage" | "invalid" => {
  const about = update.oneofKind === "acknowledgement" ? stateOf(update.acknowledgement) : undefined
  if (!about || update.oneofKind !== "acknowledgement") return "invalid"
  const message = db.get(db.ref(DbObjectKind.Message, messageKey(makeChatId(update.acknowledgement.chatId), makeMessageId(about.messageId))))
  if (!message) return "missingMessage"
  putAcks(db, message, merged(message.acks ?? [], [about.state]))
  return "applied"
}

/**
 * A page has every ack of its messages, undone ones too, as of its sequence:
 * one it leaves out is none. What this device heard later stays. Who they are
 * comes along: they can be people this device has nothing else of.
 */
export const applyPageAcks = (
  db: Db,
  chatId: ChatID,
  { messages, messageAcks, seq }: Pick<GetChatHistoryResult, "messages" | "messageAcks" | "seq">,
) => {
  // An older server says nothing about them.
  if (!messageAcks || seq === undefined) return
  for (const user of messageAcks.users) upsertUser(db, user)
  const byMessage = new Map<bigint, MessageAckState[]>()
  for (const { messageId, userId, revision, cleared } of messageAcks.acks) {
    const states = byMessage.get(messageId) ?? []
    states.push({ userId: makeUserId(userId), revision: Number(revision), cleared })
    byMessage.set(messageId, states)
  }
  for (const { id } of messages) {
    const message = db.get(db.ref(DbObjectKind.Message, messageKey(chatId, makeMessageId(id))))
    if (!message) continue
    const later = (message.acks ?? []).filter(({ revision }) => revision > Number(seq))
    putAcks(db, message, merged(byMessage.get(id) ?? [], later))
  }
}
