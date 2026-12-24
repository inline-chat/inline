import type { InputPeer, Update } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { ChatModel } from "@in/server/db/models/chats"
import { chats, dialogs } from "@in/server/db/schema"
import type { FunctionContext } from "@in/server/functions/_types"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { dialogOpenDefaultsForChat } from "@in/server/modules/dialogOpen"
import { currentChatSpaceId } from "@in/server/modules/dialogSpace"
import { isLinkedSubthread } from "@in/server/modules/subthreads"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import { lockUsersInOrder } from "@in/server/modules/users/lockUsersInOrder"
import type { ServerUpdate } from "@in/server/protocol/server"
import { encodePeerFromInputPeer } from "@in/server/realtime/encoders/encodePeer"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { and, eq, sql } from "drizzle-orm"

type Input = {
  peerId: InputPeer
  maxId?: bigint
}

type Output = {
  updates: Update[]
}

export const collapseHistory = async (input: Input, context: FunctionContext): Promise<Output> => {
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peerId, context)
  await AccessGuards.ensureChatAccess(chat, context.currentUserId)

  if (
    input.maxId !== undefined &&
    (input.maxId <= 0n || chat.lastMsgId === null || input.maxId > BigInt(chat.lastMsgId))
  ) {
    throw RealtimeRpcError.BadRequest()
  }

  const requestedMaxId = input.maxId === undefined ? null : Number(input.maxId)
  const peer = encodePeerFromInputPeer({ inputPeer: input.peerId, currentUserId: context.currentUserId })
  const peerUserId =
    chat.type === "private"
      ? chat.minUserId === context.currentUserId
        ? chat.maxUserId
        : chat.minUserId
      : null

  const { maxId: effectiveMaxId, stored } = await db.transaction(async (tx) => {
    // The person before their dialog, like reading. A new dialog also needs its chat, and a message being sent
    // holds the chat before it numbers its people, so the chat comes first.
    const [existing] = await tx
      .select({ id: dialogs.id })
      .from(dialogs)
      .where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, context.currentUserId)))
      .limit(1)
    if (!existing) await tx.select({ id: chats.id }).from(chats).where(eq(chats.id, chat.id)).for("key share")
    await lockUsersInOrder(tx, [context.currentUserId])
    const [dialog] = await tx
      .insert(dialogs)
      .values({
        chatId: chat.id,
        userId: context.currentUserId,
        peerUserId: peerUserId ?? null,
        spaceId: currentChatSpaceId(chat.id),
        collapsedMaxId: requestedMaxId,
        ...dialogOpenDefaultsForChat(chat),
        ...(isLinkedSubthread(chat) ? { chatListHidden: true } : {}),
      })
      .onConflictDoUpdate({
        target: [dialogs.chatId, dialogs.userId],
        set: {
          collapsedMaxId:
            requestedMaxId === null
              ? null
              : sql`GREATEST(COALESCE(${dialogs.collapsedMaxId}, 0), ${requestedMaxId})`,
        },
      })
      .returning({ collapsedMaxId: dialogs.collapsedMaxId })

    if (!dialog) {
      throw RealtimeRpcError.InternalError()
    }

    const maxId = dialog.collapsedMaxId === null ? undefined : BigInt(dialog.collapsedMaxId)
    const userUpdate: ServerUpdate["update"] = {
      oneofKind: "userDialogCollapsedMaxId",
      userDialogCollapsedMaxId: {
        peerId: peer,
        maxId,
      },
    }

    const stored = await UserBucketUpdates.enqueue(
      {
        userId: context.currentUserId,
        update: userUpdate,
      },
      { tx },
    )

    return { maxId, stored }
  })

  const update: Update = {
    seq: stored.seq,
    date: encodeDateStrict(stored.date),
    update: {
      oneofKind: "dialogCollapsedMaxId",
      dialogCollapsedMaxId: {
        peerId: peer,
        maxId: effectiveMaxId,
      },
    },
  }

  RealtimeUpdates.pushToUser(context.currentUserId, [update], {
    skipSessionId: context.currentSessionId,
  })

  return { updates: [update] }
}
