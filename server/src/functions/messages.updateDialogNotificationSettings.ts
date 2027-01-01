import {
  DialogFollowMode,
  DialogNotificationSettings_Mode,
  type DialogNotificationSettings,
  type InputPeer,
  type Update,
} from "@inline-chat/protocol/core"
import type { FunctionContext } from "@in/server/functions/_types"
import { ChatModel } from "@in/server/db/models/chats"
import { db } from "@in/server/db"
import { dialogs, users } from "@in/server/db/schema"
import { and, eq } from "drizzle-orm"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import {
  encodeDialogNotificationSettings,
  isValidDialogNotificationMode,
} from "@in/server/modules/notifications/dialogNotificationSettings"
import { Notifications } from "@in/server/modules/notifications/notifications"
import { encodePeerFromInputPeer } from "@in/server/realtime/encoders/encodePeer"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import type { ServerUpdate } from "@in/server/protocol/server"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { isLinkedSubthread } from "@in/server/modules/subthreads"
import { dialogOpenDefaultsForChat } from "@in/server/modules/dialogOpen"
import { currentChatSpaceId } from "@in/server/modules/dialogSpace"
import { canUseThreadFollowMode } from "@in/server/modules/threadAutoFollow"
import { updateDialogFollowMode } from "@in/server/functions/messages.updateDialogFollowMode"

type Input = {
  peerId: InputPeer
  notificationSettings?: DialogNotificationSettings
}

type Output = {
  updates: Update[]
}

const bytesEqual = (left: Uint8Array | null | undefined, right: Uint8Array | null): boolean => {
  if (!left && !right) {
    return true
  }

  if (!left || !right) {
    return false
  }

  if (left.length !== right.length) {
    return false
  }

  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false
    }
  }

  return true
}

export const updateDialogNotificationSettings = async (input: Input, context: FunctionContext): Promise<Output> => {
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peerId, context)
  await AccessGuards.ensureChatAccess(chat, context.currentUserId)

  const hasDialogSettings = input.notificationSettings !== undefined
  if (hasDialogSettings && !isValidDialogNotificationMode(input.notificationSettings?.mode)) {
    throw RealtimeRpcError.BadRequest()
  }

  const normalizedSettings = hasDialogSettings
    ? ({
        mode: input.notificationSettings!.mode,
      } satisfies DialogNotificationSettings)
    : undefined
  const nextBinary = encodeDialogNotificationSettings(normalizedSettings)
  const nextDbBinary = nextBinary ? Buffer.from(nextBinary) : null
  const peer = encodePeerFromInputPeer({ inputPeer: input.peerId, currentUserId: context.currentUserId })

  const stored = await db.transaction(async (tx) => {
    // User-bucket sequence allocation updates the user row. Acquire it before
    // the dialog row, matching read/unread and dialog-order mutations so two
    // mixed operations cannot form dialogs->users / users->dialogs deadlocks.
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, context.currentUserId))
      .for("no key update")
      .limit(1)

    const existing = await tx
      .select({
        id: dialogs.id,
        notificationSettings: dialogs.notificationSettings,
      })
      .from(dialogs)
      .where(and(eq(dialogs.chatId, chat.id), eq(dialogs.userId, context.currentUserId)))
      .for("update")
      .limit(1)
      .then((rows) => rows[0])

    if (!existing) {
      if (!nextDbBinary) {
        return undefined
      }

      const peerUserId =
        chat.type === "private"
          ? chat.minUserId === context.currentUserId
            ? chat.maxUserId
            : chat.minUserId
          : null

      await tx.insert(dialogs).values({
        chatId: chat.id,
        userId: context.currentUserId,
        peerUserId: peerUserId ?? null,
        spaceId: currentChatSpaceId(chat.id),
        notificationSettings: nextDbBinary,
        ...dialogOpenDefaultsForChat(chat),
        ...(isLinkedSubthread(chat) ? { chatListHidden: true } : {}),
      }).onConflictDoUpdate({
        target: [dialogs.chatId, dialogs.userId],
        set: { notificationSettings: nextDbBinary },
      })
    } else if (bytesEqual(existing.notificationSettings, nextDbBinary)) {
      return undefined
    } else {
      await tx
        .update(dialogs)
        .set({
          notificationSettings: nextDbBinary,
        })
        .where(eq(dialogs.id, existing.id))
    }

    const userUpdate: ServerUpdate["update"] = {
      oneofKind: "userDialogNotificationSettings",
      userDialogNotificationSettings: {
        peerId: peer,
        notificationSettings: normalizedSettings,
      },
    }

    return UserBucketUpdates.enqueue(
      {
        userId: context.currentUserId,
        update: userUpdate,
      },
      { tx },
    )
  })

  const updates: Update[] = stored
    ? [{
        seq: stored.seq,
        date: encodeDateStrict(stored.date),
        update: {
          oneofKind: "dialogNotificationSettings",
          dialogNotificationSettings: {
            peerId: peer,
            notificationSettings: normalizedSettings,
          },
        },
      }]
    : []
  if (updates.length > 0) {
    // Before the follow step, which stores and sends its own updates after this one.
    RealtimeUpdates.pushToUser(context.currentUserId, updates, { skipSessionId: context.currentSessionId })
  }

  // Keep this outside the notification no-op guard so a retry repairs a follow step that previously failed.
  const followUpdates =
    normalizedSettings?.mode === DialogNotificationSettings_Mode.ALL && canUseThreadFollowMode(chat)
      ? (
          await updateDialogFollowMode(
            { peerId: input.peerId, followMode: DialogFollowMode.FOLLOWING },
            context,
          )
        ).updates
      : []

  // Muting takes the chat out of the number on their iPhone, and unmuting puts it back.
  if (updates.length > 0) Notifications.refreshBadge([context.currentUserId], chat.id)

  return { updates: [...updates, ...followUpdates] }
}
