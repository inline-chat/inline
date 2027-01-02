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
import { announceUnarchived, unarchiveIfNeeded, type Unarchived } from "@in/server/modules/message/unarchiveIfNeeded"
import {
  emitChatListOpenUpdates,
  isLinkedSubthread,
  isReplyThread,
  promoteLinkedSubthreadDialogsToChatList,
  showAndOpenLinkedSubthreadDialogs,
} from "@in/server/modules/subthreads"
import type { FollowingBotsChange } from "@in/server/modules/followingBots"
import { getAddressedUserIds, getBotUserIds, resolveThreadAutoFollowUserIds } from "@in/server/modules/threadAutoFollow"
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
 * the archive. `followed` are the dialogs to announce for the thread's new followers. These steps take row
 * locks other sends hold, so each is repeated on its own when it fails. A later step reads what an earlier
 * one stored, so they run in order.
 */
export async function openRecipientDialogs(
  input: DialogDelivery,
  followed: DbDialog[],
  steps: DeliverySteps,
): Promise<void> {
  const { chat } = input
  await announceOpenChats(chat, followed, steps)

  const openUserIds = await userIdsToOpenFor(input, steps)
  await steps.retryForEach("open the chat", openUserIds, async (userIds, isRepeat) => {
    const { dialogs, changedDialogs } = await openDialogs(chat, isRepeat ? await withoutReaders(input, userIds) : userIds)
    // An earlier attempt may have stored part of this without announcing it.
    await announceOpenChats(chat, isRepeat ? dialogs : changedDialogs, steps)
  })

  // A reply thread leaves the archive only for the people it opens for.
  const unarchiveUserIds = isReplyThread(chat) ? openUserIds : input.audience.userIds
  await steps.retryForEach("unarchive the chat", unarchiveUserIds, async (userIds, isRepeat) => {
    const unarchived = await unarchiveIfNeeded({
      chat,
      updateGroup: input.audience,
      senderUserId: input.senderUserId,
      userIds: isRepeat ? await withoutReaders(input, userIds) : userIds,
    })
    await announceUnarchivedChats(chat, unarchived, steps)
  })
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

async function announceUnarchivedChats(chat: DbChat, unarchived: Unarchived[], steps: DeliverySteps): Promise<void> {
  if (unarchived.length === 0) return
  steps.start("announce the unarchived chat", () => announceUnarchived(chat, unarchived))
  if (!isLinkedSubthread(chat)) return
  const shown = await steps.retry("show the thread in the chat list", () =>
    promoteLinkedSubthreadDialogsToChatList({ chat, userIds: unarchived.map(({ userId }) => userId) }),
  )
  await announceOpenChats(chat, shown?.activatedDialogs ?? [], steps)
}

function openDialogs(chat: DbChat, userIds: number[]) {
  return isLinkedSubthread(chat)
    ? showAndOpenLinkedSubthreadDialogs({ chat, userIds, leaveOpenChatsAlone: true })
    : setDialogOpenForUsers({ chat, userIds, open: true, showInChatList: true, leaveOpenChatsAlone: true })
}

export type ThreadFollowing = {
  /** Every follow is stored or given up. Answers the dialogs to announce. */
  finished: Promise<DbDialog[]>
  /**
   * Who may only have the message once their follow is stored: the bots that don't follow yet, the sender
   * aside. While bots can't be told from people, everyone who doesn't follow yet.
   */
  mustFollowFirst: () => Promise<number[]>
  /** Another round for whoever's follow isn't stored yet, bot or not. Does nothing when all are. */
  finishLate: () => Promise<void>
  /** Changes to the thread's following bots stored since the last call. They come after the message. */
  takeBotChanges: () => FollowingBotsChange[]
}

/** Follows the thread for the people and bots this message brings into it. */
export function followThread(input: DialogDelivery, steps: DeliverySteps): ThreadFollowing {
  // Anyone may turn out to follow, until that is looked up.
  const waiting = new Set(input.audience.userIds)
  const botChanges: FollowingBotsChange[] = []
  const waitingRecipientIds = () => Array.from(waiting).filter((userId) => userId !== input.senderUserId)
  const finished = storeFollows(input, steps, waiting, botChanges)
  return {
    finished,
    mustFollowFirst: async () => {
      const botIds = await steps.retry("find the bots still to follow", () => getBotUserIds(waitingRecipientIds()))
      // Too early, a bot never answers. Too late, a person only has the message a little later.
      return botIds ? Array.from(botIds) : waitingRecipientIds()
    },
    finishLate: async () => {
      await finished
      if (waiting.size > 0) await announceOpenChats(input.chat, await storeFollows(input, steps, waiting, botChanges), steps)
    },
    takeBotChanges: () => botChanges.splice(0),
  }
}

/** `waiting` holds those whose follow isn't stored yet: everyone, as long as nobody knows who follows. */
async function storeFollows(
  input: DialogDelivery,
  steps: DeliverySteps,
  waiting: Set<number>,
  botChanges: FollowingBotsChange[],
): Promise<DbDialog[]> {
  const { chat, senderUserId } = input
  const followUserIds = await steps.retry("find who follows the thread", () => userIdsToFollow(input))
  if (!followUserIds) return []
  waiting.clear()
  followUserIds.forEach((userId) => waiting.add(userId))
  const followed: DbDialog[] = []
  await steps.retryForEach("follow the thread", followUserIds, async (userIds) => {
    const { changedDialogs, unhiddenDialogs, followingBots } = await setDialogFollowModeForUsers({
      chat,
      userIds,
      followMode: DIALOG_FOLLOWING,
      showInChatList: true,
    })
    userIds.forEach((userId) => waiting.delete(userId))
    if (followingBots) botChanges.push(followingBots)
    const unhiddenUserIds = new Set(unhiddenDialogs.map((dialog) => dialog.userId))
    followed.push(
      ...changedDialogs.filter(
        (dialog) =>
          dialog.userId === senderUserId ||
          (unhiddenUserIds.has(dialog.userId) && dialog.open === true && dialog.order != null && dialog.archived !== true),
      ),
    )
  })
  return followed
}

async function userIdsToFollow(input: DialogDelivery): Promise<number[]> {
  const { chat } = input
  const candidateUserIds = await resolveThreadAutoFollowUserIds({
    chat,
    currentUserId: input.senderUserId,
    eligibleUserIds: new Set(input.audience.userIds),
    newMessageId: input.messageId,
    addressedUserIds: getAddressedUserIds(input.text, input.entities),
    senderIsBot: input.senderIsBot,
  })
  if (candidateUserIds.length === 0) return []
  const unfollowedUserIds = new Set(await getUnfollowedDialogUserIds({ chatId: chat.id, userIds: candidateUserIds }))
  return candidateUserIds.filter((userId) => !unfollowedUserIds.has(userId))
}

/**
 * Everyone in a DM; in a thread, the people mentioned, replied to or following it. A lookup that keeps
 * failing leaves out only the people it was for.
 */
async function userIdsToOpenFor(input: DialogDelivery, steps: DeliverySteps): Promise<number[]> {
  const { chat, audience } = input
  const recipientUserIds = audience.userIds.filter((userId) => userId !== input.senderUserId)
  if (audience.type === "dmUsers") return recipientUserIds

  const { replyToMessageId } = input
  const [repliedToUserId, followingUserIds] = await Promise.all([
    replyToMessageId === undefined
      ? undefined
      : steps.retry("find who the message replies to", () =>
          MessageModel.getSenderIdForMessage({ chatId: chat.id, messageId: replyToMessageId }),
        ),
    steps.retry("find who follows the thread already", () =>
      getFollowingDialogUserIds({ chatId: chat.id, userIds: recipientUserIds }),
    ),
  ])
  const following = new Set(followingUserIds ?? [])
  return recipientUserIds.filter(
    (userId) => userId === repliedToUserId || input.mentionedUserIds.has(userId) || following.has(userId),
  )
}
