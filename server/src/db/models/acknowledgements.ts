import { preparedShape } from "@in/server/db/preparedQueries"
import type { ChatAcknowledgement, MessageAck, MessageAcks } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { acknowledgements, messageAcknowledgements } from "@in/server/db/schema"
import { UsersModel } from "@in/server/db/models/users"
import { encodeUser } from "@in/server/realtime/encoders/encodeUser"
import { and, asc, eq, inArray } from "drizzle-orm"
import type { Transaction } from "@in/server/db/types"

export function encodeMessageAck(
  row: Pick<typeof messageAcknowledgements.$inferSelect, "messageId" | "userId" | "revision" | "cleared">,
): MessageAck {
  return {
    messageId: BigInt(row.messageId), userId: BigInt(row.userId),
    revision: BigInt(row.revision), cleared: row.cleared,
  }
}

/** The page and all ACK states share the caller's repeatable-read snapshot. */
export async function getMessageAcknowledgements(
  tx: Transaction, chatId: number, messageIds: number[],
): Promise<MessageAcks> {
  if (!messageIds.length) return { acks: [], users: [] }
  const rows = await tx.select().from(messageAcknowledgements).where(and(
    eq(messageAcknowledgements.chatId, chatId), inArray(messageAcknowledgements.messageId, messageIds),
  )).orderBy(asc(messageAcknowledgements.messageId), asc(messageAcknowledgements.userId))
  const ids = [...new Set(rows.filter(row => !row.cleared).map(row => row.userId))]
  const actors = ids.length ? await UsersModel.getUsersWithPhotos(ids, { tx }) : []
  return {
    acks: rows.map(encodeMessageAck),
    users: actors.map(({ user, photoFile }) => encodeUser({ user, photoFile, min: true })),
  }
}

/** Batched snapshot projection of one durable cursor state for each actor and chat. */
export async function getChatAcknowledgements(
  chatIds: number[],
  options?: { tx?: Transaction },
): Promise<Map<number, ChatAcknowledgement[]>> {
  const result = new Map<number, ChatAcknowledgement[]>()
  if (chatIds.length === 0) return result
  const query = options?.tx ?? db
  const select = query.select({
    chatId: acknowledgements.chatId,
    userId: acknowledgements.userId,
    maxId: acknowledgements.maxId,
    revision: acknowledgements.revision,
    cleared: acknowledgements.cleared,
  }).from(acknowledgements)
    .where(inArray(acknowledgements.chatId, chatIds))
    .orderBy(asc(acknowledgements.chatId), asc(acknowledgements.userId))
  // The single-chat read (every chat encode and open) is the hot shape; longer
  // lists stay unnamed rather than adding one prepared statement per length.
  const rows = await (chatIds.length === 1 ? preparedShape("acknowledgements.byChat", select) : select)
  if (rows.length === 0) return result

  // Tombstones need no avatar sidecar; active markers hydrate before first render.
  const activeUserIds = [...new Set(rows.filter(row => !row.cleared).map(row => row.userId))]
  const actors = activeUserIds.length > 0 ? await UsersModel.getUsersWithPhotos(activeUserIds, options) : []
  const users = new Map(actors.map(row => [row.user.id, encodeUser({ user: row.user, photoFile: row.photoFile, min: true })]))
  for (const row of rows) {
    const cursors = result.get(row.chatId) ?? []
    cursors.push({
      chatId: BigInt(row.chatId),
      userId: BigInt(row.userId),
      maxId: BigInt(row.maxId),
      revision: BigInt(row.revision),
      cleared: row.cleared,
      messageAck: encodeMessageAck({ ...row, messageId: row.maxId }),
      user: row.cleared ? undefined : users.get(row.userId),
    })
    result.set(row.chatId, cursors)
  }
  return result
}
