import type { MessageEntities } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { dialogs, type DbChat, type DbDialog } from "@in/server/db/schema"
import { MessageModel } from "@in/server/db/models/messages"
import {
  DIALOG_FOLLOWING,
  getFollowingDialogUserIds,
  getUnfollowedDialogUserIds,
  setDialogFollowModeForUsers,
} from "@in/server/modules/dialogFollow"
import { setDialogOpenForUsers } from "@in/server/modules/dialogOpen"
import { announceUnarchived, unarchiveIfNeeded } from "@in/server/modules/message/unarchiveIfNeeded"
import {
  emitChatListOpenUpdates,
  isLinkedSubthread,
  isReplyThread,
  promoteLinkedSubthreadDialogsToChatList,
  showAndOpenLinkedSubthreadDialogs,
} from "@in/server/modules/subthreads"
import { getAddressedUserIds, resolveThreadAutoFollowUserIds } from "@in/server/modules/threadAutoFollow"
import type { UpdateGroup } from "@in/server/modules/updates"
import { and, eq, gte, inArray } from "drizzle-orm"
import type { DeliverySteps } from "./steps"

export type DialogDelivery = {
  chat: DbChat
  senderUserId: number
  senderIsBot: boolean | undefined
  messageId: number
  replyToMessageId: number | undefined
  mentionedUserIds: ReadonlySet<number>
  text: string | undefined
  entities: MessageEntities | undefined
  audience: UpdateGroup
}

/**
 * Puts the chat where its recipients will see the message: opens it in the sidebar and takes it out of
 * the archive. `followed` are the dialogs `followThread` changed. These steps take row locks other sends
 * hold, so each is repeated on its own when it fails. A later step reads what an earlier one stored, so
 * they run in order.
 */
export async function openRecipientDialogs(
  input: DialogDelivery,
  followed: DbDialog[],
  steps: DeliverySteps,
): Promise<void> {
  const { chat } = input
  await announceOpenChats(chat, followed, steps)

  const openUserIds = await steps.retry("find who to open the chat for", () => userIdsToOpenFor(input))
  if (openUserIds && openUserIds.length > 0) {
    const opened = await steps.retry("open the chat", async (attempt) => {
      const userIds = attempt === 0 ? openUserIds : await withoutReaders(input, openUserIds)
      const { dialogs, changedDialogs } = await openDialogs(chat, userIds)
      // An earlier attempt may have stored part of this without announcing it.
      return attempt === 0 ? changedDialogs : dialogs
    })
    await announceOpenChats(chat, opened ?? [], steps)
  }

  // A reply thread leaves the archive only for the people it opens for.
  const unarchiveUserIds = isReplyThread(chat) ? openUserIds ?? [] : input.audience.userIds
  const unarchived = await steps.retry("unarchive the chat", async (attempt) =>
    unarchiveIfNeeded({
      chat,
      updateGroup: input.audience,
      senderUserId: input.senderUserId,
      userIds: attempt === 0 ? unarchiveUserIds : await withoutReaders(input, unarchiveUserIds),
    }),
  )
  if (!unarchived || unarchived.length === 0) return
  steps.start("announce the unarchived chat", () => announceUnarchived(chat, unarchived))
  if (isLinkedSubthread(chat)) {
    const shown = await steps.retry("show the thread in the chat list", () =>
      promoteLinkedSubthreadDialogsToChatList({ chat, userIds: unarchived }),
    )
    await announceOpenChats(chat, shown?.activatedDialogs ?? [], steps)
  }
}

/**
 * By the time a step is repeated the message has usually arrived. Someone who has read it decides for
 * themselves whether the chat stays open.
 */
async function withoutReaders({ chat, messageId }: DialogDelivery, userIds: number[]): Promise<number[]> {
  if (userIds.length === 0) return userIds
  const readers = await db
    .select({ userId: dialogs.userId })
    .from(dialogs)
    .where(and(eq(dialogs.chatId, chat.id), inArray(dialogs.userId, userIds), gte(dialogs.readInboxMaxId, messageId)))
  const read = new Set(readers.map((reader) => reader.userId))
  return userIds.filter((userId) => !read.has(userId))
}

/** Its own step: the dialogs are stored by now, so a repeat of the change would find nothing to announce. */
async function announceOpenChats(chat: DbChat, dialogs: DbDialog[], steps: DeliverySteps): Promise<void> {
  if (dialogs.length === 0) return
  await steps.retry("announce the open chat", () => emitChatListOpenUpdates({ chat, dialogs }))
}

function openDialogs(chat: DbChat, userIds: number[]) {
  return isLinkedSubthread(chat)
    ? showAndOpenLinkedSubthreadDialogs({ chat, userIds, leaveOpenChatsAlone: true })
    : setDialogOpenForUsers({ chat, userIds, open: true, showInChatList: true, leaveOpenChatsAlone: true })
}

/** Follows the thread for the people and bots this message brings into it. Answers the dialogs to announce. */
export async function followThread(input: DialogDelivery): Promise<DbDialog[]> {
  const { chat, senderUserId } = input
  const candidateUserIds = await resolveThreadAutoFollowUserIds({
    chat,
    currentUserId: senderUserId,
    eligibleUserIds: new Set(input.audience.userIds),
    newMessageId: input.messageId,
    addressedUserIds: getAddressedUserIds(input.text, input.entities),
    senderIsBot: input.senderIsBot,
  })
  if (candidateUserIds.length === 0) return []

  const unfollowedUserIds = new Set(await getUnfollowedDialogUserIds({ chatId: chat.id, userIds: candidateUserIds }))
  const userIds = candidateUserIds.filter((userId) => !unfollowedUserIds.has(userId))
  if (userIds.length === 0) return []

  const { changedDialogs, unhiddenDialogs } = await setDialogFollowModeForUsers({
    chat,
    userIds,
    followMode: DIALOG_FOLLOWING,
    showInChatList: true,
  })
  const unhiddenUserIds = new Set(unhiddenDialogs.map((dialog) => dialog.userId))
  return changedDialogs.filter(
    (dialog) =>
      dialog.userId === senderUserId ||
      (unhiddenUserIds.has(dialog.userId) && dialog.open === true && dialog.order != null && dialog.archived !== true),
  )
}

/** Everyone in a DM; in a thread, the people mentioned, replied to or following it. */
async function userIdsToOpenFor(input: DialogDelivery): Promise<number[]> {
  const { chat, audience } = input
  const recipientUserIds = audience.userIds.filter((userId) => userId !== input.senderUserId)
  if (audience.type === "dmUsers") return recipientUserIds

  const [repliedToUserId, followingUserIds] = await Promise.all([
    input.replyToMessageId === undefined
      ? undefined
      : MessageModel.getSenderIdForMessage({ chatId: chat.id, messageId: input.replyToMessageId }),
    getFollowingDialogUserIds({ chatId: chat.id, userIds: recipientUserIds }),
  ])
  const following = new Set(followingUserIds)
  return recipientUserIds.filter(
    (userId) => userId === repliedToUserId || input.mentionedUserIds.has(userId) || following.has(userId),
  )
}
