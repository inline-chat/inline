import type { Update } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { UpdatesModel } from "@in/server/db/models/updates"
import { preparedShape } from "@in/server/db/preparedQueries"
import { chats, dialogs, UpdateBucket, users, type DbChat } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { chatAgentContext } from "@in/server/modules/agentConfiguration"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { and, eq, inArray } from "drizzle-orm"

type ChatForFollowing = Pick<DbChat, "id" | "type" | "createdBy" | "agentContext">

/** Who takes a thread's messages changed. `seq` is the thread's own, so it is told after what came before it. */
export type FollowingBotsChange = { chat: DbChat; seq: number; update: Update }

/**
 * The bots that take every message in each thread without being named, in id order: those that follow it, and
 * those it was made by or is bound to unless they stopped following. The bridge decides by the same facts
 * (`cli/src/bridge/v2/runtime.rs`). Threads have an entry, empty or not; DMs have none.
 */
export async function getFollowingBotUserIds(
  inputChats: readonly ChatForFollowing[],
  options?: { tx?: Transaction | undefined },
): Promise<Map<number, number[]>> {
  const query = options?.tx ?? db
  const candidates = await botsTakingMessages(inputChats, query)
  const withBots = Array.from(candidates).filter(([, botUserIds]) => botUserIds.size > 0)
  // A bot taken out of a thread keeps its dialog there, so what it followed doesn't say it can still read it.
  const access = await getEffectiveChatAccessUserIds(
    query,
    withBots.map(([chatId]) => chatId),
    { userIds: withBots.flatMap(([, botUserIds]) => Array.from(botUserIds)) },
  )
  return new Map(
    Array.from(candidates, ([chatId, botUserIds]) => [
      chatId,
      Array.from(botUserIds)
        .filter((botUserId) => access.get(chatId)?.has(botUserId) === true)
        .sort((a, b) => a - b),
    ]),
  )
}

/** As above, whether or not each bot can still open the thread. */
async function botsTakingMessages(
  inputChats: readonly ChatForFollowing[],
  query: typeof db | Transaction,
): Promise<Map<number, Set<number>>> {
  const threads = inputChats.filter((chat) => chat.type === "thread")
  const result = new Map(threads.map((chat) => [chat.id, new Set<number>()]))
  if (threads.length === 0) return result

  const select = query
    .select({ chatId: dialogs.chatId, userId: dialogs.userId, followMode: dialogs.followMode })
    .from(dialogs)
    .innerJoin(users, eq(users.id, dialogs.userId))
    .where(and(inArray(dialogs.chatId, Array.from(result.keys())), eq(users.bot, true)))
  const rows = await (result.size === 1 ? preparedShape("dialogs.botsByChat", select) : select)
  const rowsByChatId = Map.groupBy(rows, (row) => row.chatId)

  for (const chat of threads) {
    const botUserIds = result.get(chat.id)!
    const botRows = rowsByChatId.get(chat.id) ?? []
    // Whoever makes a thread gets its dialog with it, so a bot that made this one is among the rows.
    for (const { userId, followMode } of botRows) {
      if (followMode === "following" || (followMode === null && userId === chat.createdBy)) botUserIds.add(userId)
    }
    const boundBotUserId = Number(chatAgentContext(chat)?.botUserId ?? 0n)
    const hasStopped = botRows.some((row) => row.userId === boundBotUserId && row.followMode === "unfollowed")
    if (boundBotUserId > 0 && !hasStopped) botUserIds.add(boundBotUserId)
  }
  return result
}

/** Stores the thread's list as it is now among its updates. The caller holds the thread's row for update. */
export async function recordFollowingBots(tx: Transaction, chat: DbChat): Promise<FollowingBotsChange> {
  const userIds = (await getFollowingBotUserIds([chat], { tx })).get(chat.id) ?? []
  const chatInfo = { chatId: BigInt(chat.id), followingBots: { userIds: userIds.map(BigInt) } }
  const { seq, date } = await UpdatesModel.insertUpdate(tx, {
    update: { oneofKind: "chatInfo", chatInfo },
    bucket: UpdateBucket.Chat,
    entity: chat,
  })
  await tx.update(chats).set({ updateSeq: seq, lastUpdateDate: date }).where(eq(chats.id, chat.id))
  return {
    chat: { ...chat, updateSeq: seq, lastUpdateDate: date },
    seq,
    update: { seq, date: encodeDateStrict(date), update: { oneofKind: "chatInfo", chatInfo } },
  }
}

/** A bot that took this thread's messages lost or regained it. Nothing to tell when it only answered by name. */
export async function recordBotAccessChange(chatId: number, userId: number): Promise<FollowingBotsChange | undefined> {
  return db.transaction(async (tx) => {
    const [bot] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, userId), eq(users.bot, true)))
    if (!bot) return undefined
    const [chat] = await tx.select().from(chats).where(eq(chats.id, chatId)).for("update")
    if (!chat || !(await botsTakingMessages([chat], tx)).get(chat.id)?.has(userId)) return undefined
    return recordFollowingBots(tx, chat)
  })
}
