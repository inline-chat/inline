import { db } from "@in/server/db"
import { eq } from "drizzle-orm"
import { members, type DbChat } from "@in/server/db/schema"
import { InlineError } from "@in/server/types/errors"
import { ChatModel, getChatFromPeer } from "@in/server/db/models/chats"
import { UsersModel } from "@in/server/db/models/users"
import { getEffectiveAccessUserIds } from "@in/server/modules/subthreads"

export type UpdateGroup =
  // Used for DMs and non-public threads
  | { type: "dmUsers"; userIds: number[] }
  // Used for public threads
  | { type: "threadUsers"; spaceId?: number; userIds: number[] }
  // Used for spaces
  | { type: "spaceUsers"; spaceId: number; userIds: number[] }

import type { TPeerInfo } from "@in/server/api-types"
import invariant from "tiny-invariant"
import type { InputPeer } from "@inline-chat/protocol/core"

/** Get the group of users that need to receive an update for an event in this chat */
export const getUpdateGroupForChat = async (chat: DbChat): Promise<UpdateGroup> => {
  if (chat.type === "private") {
    invariant(chat.minUserId && chat.maxUserId, "Private chat must have minUserId and maxUserId")
    // Saved messages have one user on both sides.
    const userIds = Array.from(new Set([chat.minUserId, chat.maxUserId]))
    return { type: "dmUsers", userIds: await UsersModel.getActiveUserIds(userIds) }
  } else if (chat.type === "thread") {
    const userIds = await getEffectiveAccessUserIds(chat)
    return chat.spaceId != null
      ? { type: "threadUsers", spaceId: chat.spaceId, userIds }
      : { type: "threadUsers", userIds }
  }

  throw new InlineError(InlineError.ApiError.PEER_INVALID)
}

export const getUpdateGroup = async (peerId: TPeerInfo, context: { currentUserId: number }): Promise<UpdateGroup> =>
  getUpdateGroupForChat(await getChatFromPeer(peerId, context))

export const getUpdateGroupFromInputPeer = async (
  inputPeer: InputPeer,
  context: { currentUserId: number },
): Promise<UpdateGroup> => getUpdateGroupForChat(await ChatModel.getChatFromInputPeerUnchecked(inputPeer, context))

export const getUpdateGroupForSpace = async (
  spaceId: number,
  _context: { currentUserId: number },
): Promise<UpdateGroup> => {
  const users = await db.select({ userId: members.userId }).from(members).where(eq(members.spaceId, spaceId))
  return { type: "spaceUsers", spaceId, userIds: await UsersModel.getActiveUserIds(users.map((user) => user.userId)) }
}
