import { eq, sql, and, gt, ne, inArray } from "drizzle-orm"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { dialogs, messages } from "@in/server/db/schema"

export class DialogsModel {
  static async getUserIdsWeHavePrivateDialogsWith({ userId }: { userId: number }): Promise<number[]> {
    const dialogs_ = await db.select({ userId: dialogs.peerUserId }).from(dialogs).where(eq(dialogs.userId, userId))
    return dialogs_.map(({ userId }) => userId).filter((userId): userId is number => userId != null)
  }

  // Read counts and manual marks together, including dialogs with no unread messages.
  static async getBatchUnreadCounts({
    userId,
    chatIds,
    tx,
  }: {
    userId: number
    chatIds: number[]
    tx?: Transaction
  }) {
    const query = tx ?? db
    const unreadCounts = await query
      .select({
        chatId: dialogs.chatId,
        unreadCount: sql<number>`count(${messages.chatId})::int`,
        unreadMark: dialogs.unreadMark,
      })
      .from(dialogs)
      .leftJoin(
        messages,
        and(
          eq(messages.chatId, dialogs.chatId),
          gt(messages.messageId, sql`COALESCE(${dialogs.readInboxMaxId}, 0)`),
          ne(messages.fromId, userId),
          eq(messages.countsAsUnread, true),
        ),
      )
      .where(and(eq(dialogs.userId, userId), inArray(dialogs.chatId, chatIds)))
      .groupBy(dialogs.chatId, dialogs.unreadMark)

    const unreadByChatId = new Map(unreadCounts.map((row) => [row.chatId, row]))

    // Ensure we return 0 for chats with no unread messages
    return chatIds.map((chatId) => ({
      chatId,
      unreadCount: unreadByChatId.get(chatId)?.unreadCount ?? 0,
      unreadMark: unreadByChatId.get(chatId)?.unreadMark === true,
    }))
  }

  /** Same semantics as getBatchUnreadCounts for many users in one statement. */
  static async getBatchUnreadCountsForUsers({
    userIds,
    chatIds,
    tx,
  }: {
    userIds: number[]
    chatIds: number[]
    tx?: Transaction
  }) {
    if (userIds.length === 0 || chatIds.length === 0) return []
    const query = tx ?? db
    const unreadCounts = await query
      .select({
        userId: dialogs.userId,
        chatId: dialogs.chatId,
        unreadCount: sql<number>`count(${messages.chatId})::int`,
        unreadMark: dialogs.unreadMark,
      })
      .from(dialogs)
      .leftJoin(
        messages,
        and(
          eq(messages.chatId, dialogs.chatId),
          gt(messages.messageId, sql`COALESCE(${dialogs.readInboxMaxId}, 0)`),
          ne(messages.fromId, dialogs.userId),
          eq(messages.countsAsUnread, true),
        ),
      )
      .where(and(inArray(dialogs.userId, userIds), inArray(dialogs.chatId, chatIds)))
      .groupBy(dialogs.userId, dialogs.chatId, dialogs.unreadMark)

    const unreadByKey = new Map(unreadCounts.map((row) => [`${row.userId}:${row.chatId}`, row]))
    return userIds.flatMap((userId) => chatIds.map((chatId) => {
      const row = unreadByKey.get(`${userId}:${chatId}`)
      return { userId, chatId, unreadCount: row?.unreadCount ?? 0, unreadMark: row?.unreadMark === true }
    }))
  }

  static async getUnreadCount(chatId: number, userId: number, tx?: Transaction) {
    const query = tx ?? db
    const [result] = await query
      .select({
        count: sql<number>`count(*)::int`,
      })
      .from(messages)
      .innerJoin(dialogs, and(eq(dialogs.chatId, messages.chatId), eq(dialogs.userId, userId)))
      .where(
        and(
          eq(messages.chatId, chatId),
          gt(messages.messageId, sql`COALESCE(${dialogs.readInboxMaxId}, 0)`),
          ne(messages.fromId, userId),
          eq(messages.countsAsUnread, true),
        ),
      )
    return result?.count ?? 0
  }
}
