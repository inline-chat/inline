import { db } from "@in/server/db"
import { dialogs } from "@in/server/db/schema"
import type { DbChat } from "@in/server/db/schema"
import type { UpdateGroup } from "@in/server/modules/updates"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import { encodeOutputPeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { and, eq, inArray } from "drizzle-orm"
import { RealtimeUpdates } from "@in/server/realtime/message"

type UnarchiveIfNeededInput = {
  chat: DbChat
  updateGroup: UpdateGroup
  senderUserId: number
  userIds?: number[]
}

/** Takes the chat out of the archive for its recipients. Answers whose dialogs changed, for `announceUnarchived`. */
export const unarchiveIfNeeded = async (input: UnarchiveIfNeededInput): Promise<number[]> => {
  const { chat, updateGroup, senderUserId } = input
  const candidateUserIds = (input.userIds ?? updateGroup.userIds).filter((userId) => userId !== senderUserId)
  if (candidateUserIds.length === 0) {
    return []
  }

  const archivedRows = await db
    .select({ userId: dialogs.userId })
    .from(dialogs)
    .where(
      and(
        eq(dialogs.chatId, chat.id),
        inArray(dialogs.userId, candidateUserIds),
        eq(dialogs.archived, true),
      ),
    )

  if (archivedRows.length === 0) {
    return []
  }

  const targets = archivedRows.map((row) => ({
    userId: row.userId,
    peerId: encodeOutputPeerFromChat(chat, { currentUserId: row.userId }),
  }))

  await db.transaction(async (tx) => {
    await tx
      .update(dialogs)
      .set({ archived: false })
      .where(
        and(
          eq(dialogs.chatId, chat.id),
          inArray(
            dialogs.userId,
            targets.map((target) => target.userId),
          ),
          eq(dialogs.archived, true),
        ),
      )

    await UserBucketUpdates.enqueueMany(
      targets.map((target) => ({
        userId: target.userId,
        update: {
          oneofKind: "userDialogArchived",
          userDialogArchived: {
            peerId: target.peerId,
            archived: false,
          },
        },
      })),
      { tx },
    )
  })

  return targets.map((target) => target.userId)
}

export function announceUnarchived(chat: DbChat, userIds: number[]): void {
  for (const userId of userIds) {
    const peerId = encodeOutputPeerFromChat(chat, { currentUserId: userId })
    void RealtimeUpdates.pushToUser(userId, [
      { update: { oneofKind: "dialogArchived", dialogArchived: { peerId, archived: false } } },
    ])
  }
}
