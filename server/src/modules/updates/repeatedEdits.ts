import type { Update } from "@inline-chat/protocol/core"

/**
 * A message's edits are stored one by one, but each replays the message as it is now. Agents stream by
 * editing, so a client that was away got the same long answer once per edit. Only the last edit of a
 * message in a page keeps it; earlier ones just move the client past their sequence.
 *
 * Give this the page that is really sent. Dropping copies before the page is cut to size could cut off
 * the only one left.
 */
export function skipRepeatedEdits(updates: Update[], chatId: number): Update[] {
  const lastEdit = new Map<bigint, Update>()
  for (const update of updates) {
    const messageId = editedMessageId(update)
    if (messageId !== undefined) lastEdit.set(messageId, update)
  }
  return updates.map((update) => {
    const messageId = editedMessageId(update)
    if (messageId === undefined || lastEdit.get(messageId) === update) return update
    return {
      seq: update.seq,
      date: update.date,
      update: { oneofKind: "chatSkipPts", chatSkipPts: { chatId: BigInt(chatId) } },
    }
  })
}

const editedMessageId = ({ update }: Update): bigint | undefined =>
  update.oneofKind === "editMessage" ? update.editMessage.message?.id : undefined
