import { sql } from "drizzle-orm"
import { db } from "@in/server/db"
import { ACTIVITY_KIND_MENTION, ACTIVITY_KIND_REPLY } from "@in/server/db/schema"

/**
 * The iOS app icon badge: how many chats the chat list shows in blue. A prominent unread chat
 * (DM, private chat or followed thread, not muted), or any chat with an unseen mention or reply.
 * Mirrors `Dialog.appBadgeSQL` on Apple clients, which keep the badge while the app is active.
 *
 * A chat the user was removed from keeps its row in the list and its unseen mentions here, but not on
 * the clients, so only chats they can still open count. This is a number, not a permission: it reads the
 * stored access, once that table is complete.
 *
 * A muted dialog's settings blob starts with field 1 = MODE_NONE (`08 03`), as the clients read it.
 */
export async function getAppBadgeCount(userId: number): Promise<number> {
  const [row] = await db.execute<{ count: number | string }>(sql`
    SELECT count(*)::int AS count
    FROM dialogs d
    JOIN chats c ON c.id = d.chat_id
    WHERE d.user_id = ${userId}
      AND d.archived IS NOT TRUE
      -- Clients read a missing flag from the legacy sidebar column.
      AND COALESCE(d.chat_list_hidden, NOT d.sidebar_visible) IS NOT TRUE
      AND (
        (
          (d.peer_user_id IS NOT NULL OR d.follow_mode = 'following' OR c.type = 'private')
          AND COALESCE(substring(d.notification_settings FROM 1 FOR 2) <> decode('0803', 'hex'), true)
          AND (
            d.unread_mark IS TRUE
            OR EXISTS (
              SELECT 1 FROM messages m
              WHERE m.chat_id = d.chat_id
                AND m.message_id > COALESCE(d.read_inbox_max_id, 0)
                AND m.from_id <> ${userId}
                AND m.counts_as_unread
            )
          )
        )
        OR EXISTS (
          SELECT 1 FROM activity_items a
          WHERE a.user_id = ${userId}
            AND a.chat_id = d.chat_id
            AND a.kind IN (${ACTIVITY_KIND_MENTION}, ${ACTIVITY_KIND_REPLY})
            AND a.read_at IS NULL
        )
      )
      AND (
        EXISTS (SELECT 1 FROM chat_access ca WHERE ca.chat_id = d.chat_id AND ca.user_id = ${userId})
        OR NOT EXISTS (SELECT 1 FROM chat_access_state)
      )
  `)
  return Number(row?.count ?? 0)
}

/**
 * Whose badge may count these chats, or only these messages in them, asked before they are deleted: unread by
 * them, or with a mention they haven't seen.
 */
export async function getUsersCounting(
  chatIds: readonly number[],
  options: { messageIds?: readonly number[]; query?: Pick<typeof db, "execute"> } = {},
): Promise<number[]> {
  const { messageIds, query = db } = options
  if (chatIds.length === 0 || messageIds?.length === 0) return []
  const list = (ids: readonly number[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `)
  const rows = await query.execute<{ userId: number }>(sql`
    SELECT d.user_id AS "userId"
    FROM dialogs d
    WHERE d.chat_id IN (${list(chatIds)})
      AND (d.peer_user_id IS NOT NULL OR d.follow_mode = 'following')
      AND (
        ${messageIds ? sql`false` : sql`d.unread_mark IS TRUE`}
        OR EXISTS (
          SELECT 1 FROM messages m
          WHERE m.chat_id = d.chat_id
            ${messageIds ? sql`AND m.message_id IN (${list(messageIds)})` : sql``}
            AND m.message_id > COALESCE(d.read_inbox_max_id, 0)
            AND m.from_id <> d.user_id
            AND m.counts_as_unread
        )
      )
    UNION
    SELECT a.user_id
    FROM activity_items a
    WHERE a.chat_id IN (${list(chatIds)})
      ${messageIds ? sql`AND a.message_id IN (${list(messageIds)})` : sql``}
      AND a.kind IN (${ACTIVITY_KIND_MENTION}, ${ACTIVITY_KIND_REPLY})
      AND a.read_at IS NULL
  `)
  return rows.map(({ userId }) => userId)
}
