import { db } from "@in/server/db"
import { members, userNotDeleted, users, type DbChat, type DbMember } from "@in/server/db/schema"
import { getSpacePrivacyContext, type SpacePrivacyContext } from "@in/server/modules/privacy/spacePrivacy"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import type { Transaction } from "@in/server/db/types"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { and, eq, inArray } from "drizzle-orm"

export async function ensureCanCreateSpaceThread(input: {
  spaceId: number
  userId: number
  isPublic: boolean
  participantUserIds?: number[]
}): Promise<SpacePrivacyContext> {
  const privacy = await getSpacePrivacyContext(input.spaceId, input.userId)
  if (input.isPublic) {
    ensurePublicChatAccess(privacy.member)
    return privacy
  }

  await ensureSpaceMembers(input.spaceId, input.participantUserIds ?? [])
  return privacy
}

export async function ensureCanManageChatParticipants(
  chat: DbChat,
  userId: number,
  query?: Pick<Transaction, "select">,
): Promise<void> {
  if (chat.spaceId == null) {
    if (chat.createdBy !== userId) {
      throw RealtimeRpcError.PeerIdInvalid()
    }
    return
  }

  const privacy = await getSpacePrivacyContext(chat.spaceId, userId, { tx: query })
  if (chat.createdBy === userId || privacy.canManageMembers) {
    return
  }

  throw RealtimeRpcError.SpaceAdminRequired()
}

/**
 * Anyone who can already read a private thread may bring someone else in, so
 * sharing work doesn't wait on its creator. Public threads and removals keep
 * the creator/admin rule in `ensureCanManageChatParticipants`.
 */
export async function ensureCanAddChatParticipants(
  chat: DbChat,
  userId: number,
  query?: Pick<Transaction, "select">,
): Promise<void> {
  if (!chat.publicThread && (await AccessGuards.hasChatAccess(chat, userId, query))) {
    return
  }

  await ensureCanManageChatParticipants(chat, userId, query)
}

export async function ensureUserCanParticipateInChat(
  chat: DbChat,
  userId: number,
  query: Pick<Transaction, "select"> = db,
): Promise<void> {
  if (chat.spaceId == null) {
    return
  }

  const [row] = await query
    .select({ member: members })
    .from(members)
    .innerJoin(users, eq(members.userId, users.id))
    .where(and(eq(members.spaceId, chat.spaceId), eq(members.userId, userId), userNotDeleted()))
    .limit(1)
  const member = row?.member

  if (!member) {
    throw RealtimeRpcError.UserIdInvalid()
  }

  if (chat.publicThread) {
    ensurePublicChatAccess(member)
  }
}

export async function ensureSpaceMembers(spaceId: number, userIds: number[]): Promise<void> {
  const uniqueUserIds = [...new Set(userIds)]
  if (uniqueUserIds.length === 0) {
    return
  }

  const validMembers = await db
    .select({ userId: members.userId })
    .from(members)
    .innerJoin(users, eq(members.userId, users.id))
    .where(and(eq(members.spaceId, spaceId), inArray(members.userId, uniqueUserIds), userNotDeleted()))

  if (validMembers.length !== uniqueUserIds.length) {
    throw RealtimeRpcError.UserIdInvalid()
  }
}

function ensurePublicChatAccess(member: DbMember): void {
  if (member.canAccessPublicChats === false) {
    throw RealtimeRpcError.PeerIdInvalid()
  }
}
