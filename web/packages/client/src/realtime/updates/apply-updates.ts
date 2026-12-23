import {
  Update,
  UserGroup,
  type Peer,
  type RpcResult,
  type UpdateSidecars,
} from "@inline-chat/protocol/core"
import {
  chatId as makeChatId,
  compareInlineIds,
  inlineId,
  messageId as makeMessageId,
  spaceId as makeSpaceId,
  userId as makeUserId,
  type ChatID,
  type MessageID,
} from "@inline/ids"
import type { Db } from "../../database"
import {
  DbObjectKind,
  messageKey,
  MessageSendingStatus,
  spaceMemberKey,
  type DbModels,
  type DeferredUpdate,
} from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import { updateBucketKey } from "../sync/update-bucket-key"
import { syncBucketId } from "../sync/sync-types"
import { countCleared, countDeleted, countTrimmed, readDialog, storedMessageCounts } from "./unread-count"
import {
  applySidecarDialog,
  getDialogId,
  listNewThread,
  threadAgent,
  upsertChat,
  upsertDialog,
  upsertMessage,
  upsertSpace,
  upsertUser,
} from "../transactions/mappers"
import {
  reactionUpdateSubject,
  reactionUpdateTargetKey,
  applyResidentReactionUpdate,
} from "./message-reaction-update"
import { messageChangeTargetKey, replayDeferredMessageUpdates } from "./deferred-message-updates"
import { applyResidentAckUpdate } from "./message-ack-update"
import { noteLiveMessageChange } from "./live-message-changes"
import {
  applyResidentMessageAttachmentUpdate,
  messageAttachmentUpdateTargetKey,
} from "./message-attachment-update"
import { accountUserId, changeRevision, noteChange } from "./account-context"
import {
  deleteParticipant,
  deleteParticipantGroup,
  purgeChat,
  purgePublicThreads,
  purgeSpace,
  purgeThreadIfAccessLost,
  putUserGroup,
  reconcileSpaceMember,
  rosterCovers,
  saveParticipant,
  saveParticipantGroup,
  spaceMemberModel,
} from "./membership"
import {
  applyUnreadActivity,
  changeDialog,
  dialogNotificationMode,
  dialogChangedSince,
  markAfterReplay,
  markDialog,
  putDialogFolder,
} from "./dialog-state"
import { applySpaceSettings, applyUserSettings } from "./settings"

const getPeerChatId = (peer: Peer | undefined) => {
  if (!peer || peer.type.oneofKind !== "chat") return undefined
  return makeChatId(peer.type.chat.chatId)
}

const getPeerUserId = (peer: Peer | undefined) => {
  if (!peer || peer.type.oneofKind !== "user") return undefined
  return makeUserId(peer.type.user.userId)
}

const getChatIdForPeer = (db: Db, peer: Peer | undefined) => {
  const chatId = getPeerChatId(peer)
  if (chatId != null) return chatId

  const peerUserId = getPeerUserId(peer)
  if (peerUserId == null) return undefined

  const matches = db.queryCollection(
    DbQueryPlanType.Objects,
    DbObjectKind.Dialog,
    (dialog) => dialog.peerUserId === peerUserId,
  )
  return matches[0]?.chatId
}

const dialogIdForPeer = (peer: Peer | undefined) => {
  const peerThreadId = getPeerChatId(peer)
  const peerUserId = getPeerUserId(peer)
  return peerThreadId != null
    ? getDialogId({ peerThreadId })
    : peerUserId != null
      ? getDialogId({ peerUserId })
      : undefined
}

const dialogForPeer = (
  db: Db,
  peer: Peer | undefined,
): DbModels[DbObjectKind.Dialog] | undefined => {
  const dialogId = dialogIdForPeer(peer)
  return dialogId == null ? undefined : db.get(db.ref(DbObjectKind.Dialog, dialogId))
}

/** What the server says is pinned: from here a pin made here that got no answer is not taken back. */
export const setPins = (db: Db, chatId: ChatID, pins: readonly bigint[]) => {
  const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
  if (!chat) return
  noteChange(db, `pins:${chatId}`)
  db.update({ ...chat, pinnedMessageIds: pins.map((id) => makeMessageId(id)) })
}

/** A pin is a mark on its message: it goes with it, and no update of its own says so. */
export const dropPins = (db: Db, chatId: ChatID, gone: (id: MessageID) => boolean) => {
  const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
  const kept = chat?.pinnedMessageIds?.filter((id) => !gone(id))
  if (chat && kept?.length !== chat.pinnedMessageIds?.length) db.replace({ ...chat, pinnedMessageIds: kept })
}

export type UpdateApplySource = "realtime" | "syncCatchup"

export type UpdateDisposition =
  | "applied"
  | "ephemeral"
  | "syncHint"
  | "deferred"

export type UpdateApplyReport = {
  applied: number
  ephemeral: number
  syncHint: number
  deferred: number
  failed: number
}

export class UpdateApplicationError extends Error {
  readonly updateType: string
  readonly updateIndex: number
  readonly report: UpdateApplyReport

  constructor(
    updateType: string,
    updateIndex: number,
    report: UpdateApplyReport,
    cause: unknown,
  ) {
    super(
      `Failed to apply Inline update ${updateType} at index ${updateIndex}`,
      { cause },
    )
    this.name = "UpdateApplicationError"
    this.updateType = updateType
    this.updateIndex = updateIndex
    this.report = report
  }
}

const emptyReport = (): UpdateApplyReport => ({
  applied: 0,
  ephemeral: 0,
  syncHint: 0,
  deferred: 0,
  failed: 0,
})

const safeProtocolDate = (
  value: bigint | undefined,
  field: string,
): number | undefined => {
  if (value == null) return undefined
  const date = Number(value)
  if (!Number.isSafeInteger(date)) {
    throw new RangeError(`Unsafe ${field}: ${String(value)}`)
  }
  return date
}

const fnv1a64 = (bytes: Uint8Array) => {
  let hash = 0xcbf29ce484222325n
  for (const byte of bytes) {
    hash ^= BigInt(byte)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, "0")
}

type DeferredPayloadInput = {
  bucketId: string
  seq?: number
  date?: number
  payloadType: "Update" | "UserGroup"
  updateType: string
  targetKey?: string
  payload: Uint8Array
  identity: string
  /** A later update about the same thing replaces this one. */
  subject?: string
}

/** What only the last of several updates says: whether a person's emoji is on a message, how an agent's work stands. */
const updateSubject = (update: Update): string | undefined => {
  const reaction = reactionUpdateSubject(update)
  if (reaction) return `reaction|${reaction}`
  const session = update.update.oneofKind === "agentSessionState" ? update.update.agentSessionState.agentSession?.id : undefined
  return session === undefined ? undefined : `agentSession|${session}`
}

const deferredRecord = (input: DeferredPayloadInput): DeferredUpdate => {
  const id = input.subject
    ? [input.bucketId, input.subject].join("|")
    : [
        input.bucketId,
        input.seq ?? "_",
        input.date ?? "_",
        input.updateType,
        input.identity,
        fnv1a64(input.payload),
      ].join("|")
  return {
    kind: DbObjectKind.DeferredUpdate,
    id,
    bucketId: input.bucketId,
    seq: input.seq,
    date: input.date,
    payloadType: input.payloadType,
    updateType: input.updateType,
    targetKey: input.targetKey,
    payload: input.payload,
  }
}

/**
 * The raw row an update is stored as when the client keeps it for replay
 * (invariant 7). Exported for replay tests and for the upgrade replay.
 */
export const deferredUpdateRecord = (update: Update): DeferredUpdate => {
  const updateType = update.update.oneofKind
  if (updateType === undefined) {
    throw new TypeError("Cannot defer an Inline update without a payload")
  }
  const key = updateBucketKey(update)
  return deferredRecord({
    bucketId: key ? syncBucketId(key) : "unbucketed",
    seq: update.seq,
    date: safeProtocolDate(update.date, "update.date"),
    payloadType: "Update",
    updateType,
    targetKey: messageChangeTargetKey(update),
    payload: Update.toBinary(update),
    identity: "update",
    subject: updateSubject(update),
  })
}

/**
 * Keep an update for later. Only a message's own are replayed while the app
 * runs (`replayDeferredMessageUpdates` goes through the resident ones for
 * every changed message); the rest, such as an agent's state, wait on disk.
 */
const deferUpdate = (db: Db, update: Update) => {
  const record = deferredUpdateRecord(update)
  if (record.targetKey) db.replace(record)
  else db.storeNonResidentObject(record)
}

/** The raw row a sidecar user group was stored as before schema version 4. */
export const deferredUserGroupRecord = (
  group: UpdateSidecars["userGroups"][number],
): DeferredUpdate => {
  const exactSpaceId = makeSpaceId(group.spaceId)
  const payload = UserGroup.toBinary(group)
  return deferredRecord({
    bucketId: syncBucketId({
      kind: "space",
      spaceId: exactSpaceId,
    }),
    date: safeProtocolDate(group.date, "userGroup.date"),
    payloadType: "UserGroup",
    updateType: "sidecarUserGroup",
    payload,
    identity: String(group.id),
  })
}

const assertNeverUpdate = (value: never): never => {
  throw new TypeError(`Unhandled Inline update: ${String(value)}`)
}

/**
 * What an update needs to know about where it came from and the rest of its
 * page: `fetched`, when the server answered with it, and `asked`, when it was
 * asked for (`changeRevision`); for each chat, the index of the page's last
 * update that grants the account access again. A removal followed by a grant
 * in the same page must not purge the chat (InlineKit's
 * `currentUserRegainsAccess`).
 */
type PageContext = {
  fetched: boolean
  asked: number | undefined
  index: number
  lastGrant: Map<string, number>
}

const grantsAccount = (db: Db, update: Update): string | undefined => {
  const self = accountUserId(db)
  switch (update.update.oneofKind) {
    case "userAddedToChat":
      return String(update.update.userAddedToChat.chatId)
    case "participantAdd":
      return self != null &&
        String(update.update.participantAdd.participant?.userId) === self
        ? String(update.update.participantAdd.chatId)
        : undefined
    case "participantGroupAdd": {
      const groupId = update.update.participantGroupAdd.groupParticipant?.groupId
      if (groupId == null || self == null) return undefined
      const group = db.get(db.ref(DbObjectKind.UserGroup, inlineId(groupId)))
      return group && (group.currentUserIsMember || group.userIds.includes(self))
        ? String(update.update.participantGroupAdd.chatId)
        : undefined
    }
    default:
      return undefined
  }
}

const pageContext = (db: Db, updates: readonly Update[]) => {
  const lastGrant = new Map<string, number>()
  updates.forEach((update, index) => {
    const chat = grantsAccount(db, update)
    if (chat != null) lastGrant.set(chat, index)
  })
  return lastGrant
}

const regainsAccess = (page: PageContext | undefined, chatId: bigint) =>
  page != null && (page.lastGrant.get(String(chatId)) ?? -1) > page.index

/**
 * Whether a removal in a chat's own history can have taken the account's
 * access. Not one the server answered with: it answers only who can reach the
 * chat, so the account was added back since, maybe on a later page.
 */
const canLoseAccess = (page: PageContext | undefined, chatId: bigint) => page?.fetched !== true && !regainsAccess(page, chatId)

/** Messages are gone: their rows, their pins, and their place as the chat's last. */
const deleteRows = (db: Db, chatId: ChatID, deletedIds: ReadonlySet<MessageID>) => {
  for (const id of deletedIds) {
    db.delete(
      db.ref(
        DbObjectKind.Message,
        messageKey(chatId, id),
      ),
    )
  }
  const chatRef = db.ref(DbObjectKind.Chat, chatId)
  dropPins(db, chatId, (id) => deletedIds.has(id))
  const chat = db.get(chatRef)
  if (chat?.lastMsgId != null && deletedIds.has(chat.lastMsgId)) {
    const previous = db
      .queryCollection(
        DbQueryPlanType.Objects,
        DbObjectKind.Message,
        (message) =>
          message.chatId === chatId &&
          !deletedIds.has(message.messageId),
      )
      .sort(
        (left, right) =>
          compareInlineIds(right.messageId, left.messageId),
      )
      .at(0)
    db.replace({
      ...chat,
      lastMsgId: previous?.messageId,
      date: previous?.date ?? chat.date,
    })
  }
}

const applyUpdate = (
  db: Db,
  update: Update,
  source: UpdateApplySource,
  page?: PageContext,
): UpdateDisposition => {
  switch (update.update.oneofKind) {
    case "newMessage": {
      const protocolMessage = update.update.newMessage.message
      if (!protocolMessage) {
        deferUpdate(db, update)
        return "deferred"
      }
      upsertMessage(db, protocolMessage, { fromUpdate: true })
      return "applied"
    }

    case "editMessage":
      if (!update.update.editMessage.message) {
        deferUpdate(db, update)
        return "deferred"
      }
      upsertMessage(db, update.update.editMessage.message, {
        fromUpdate: true,
        replaceBlockContent: true,
      })
      return "applied"

    case "deleteMessages": {
      const chatId = getChatIdForPeer(
        db,
        update.update.deleteMessages.peerId,
      )
      if (chatId == null) {
        deferUpdate(db, update)
        return "deferred"
      }
      const deletedIds = new Set(update.update.deleteMessages.messageIds.map(makeMessageId))
      countDeleted(db, chatId, update.seq, deletedIds)
      deleteRows(db, chatId, deletedIds)
      return "applied"
    }

    case "updateMessageId": {
      const messageId = makeMessageId(
        update.update.updateMessageId.messageId,
      )
      const randomId = update.update.updateMessageId.randomId
      const existing = db
        .queryCollection(
          DbQueryPlanType.Objects,
          DbObjectKind.Message,
          (message) => message.randomId === randomId,
        )
        .at(0)

      // A message this device is not sending: the account's other device did, or it went with its chat.
      if (!existing) return "ephemeral"
      if (existing.messageId === messageId) return "applied"

      const nextMessageKey = messageKey(existing.chatId, messageId)
      // The answer to a retry only names the message, and the catch-up may have brought it first: that copy is
      // the newer one (edits, reactions), so it stays.
      const stored = db.get(db.ref(DbObjectKind.Message, nextMessageKey))
      db.delete(db.ref(DbObjectKind.Message, existing.id))
      if (!stored) {
        db.insert({
          ...existing,
          id: nextMessageKey,
          messageId,
          randomId: undefined,
          status: MessageSendingStatus.Sent,
        })
      }
      db.migrateResidentMessageWindowKey(
        existing.chatId,
        existing.id,
        nextMessageKey,
      )
      const chatRef = db.ref(DbObjectKind.Chat, existing.chatId)
      const chat = db.get(chatRef)
      if (chat?.lastMsgId === existing.messageId) {
        db.update({
          ...chat,
          lastMsgId: messageId,
        })
      }
      return "applied"
    }

    case "newChat": {
      const { chat, user } = update.update.newChat
      if (chat) {
        upsertChat(db, chat)
        listNewThread(db, chat)
      }
      if (user) upsertUser(db, user)
      if (!chat && !user) {
        deferUpdate(db, update)
        return "deferred"
      }
      return "applied"
    }

    case "deleteChat": {
      const chatId = getChatIdForPeer(
        db,
        update.update.deleteChat.peerId,
      )
      if (chatId == null) {
        deferUpdate(db, update)
        return "deferred"
      }
      // InlineKit `UpdateDeleteChat` -> `deleteLocalChatData`: the same
      // purge as an access loss (messages, dialogs, grants, the chat and
      // its cursor; drafts stay).
      purgeChat(db, chatId)
      return "applied"
    }

    case "chatOpen": {
      const { user, chat, dialog } = update.update.chatOpen
      // The person and the chat are as they were when it opened, and a replay brings them as they were then. What
      // happened to the chat since comes with its own updates (InlineKit's `saveMissingSidecarChat`).
      if (user && (source === "realtime" || !db.get(db.ref(DbObjectKind.User, makeUserId(user.id))))) upsertUser(db, user)
      if (chat && !db.get(db.ref(DbObjectKind.Chat, makeChatId(chat.id)))) upsertChat(db, chat)
      if (dialog) upsertDialog(db, dialog, chat, { inOrder: true })
      if (!user && !chat && !dialog) {
        deferUpdate(db, update)
        return "deferred"
      }
      return "applied"
    }

    case "chatMoved": {
      const { chat: moved } = update.update.chatMoved
      if (!moved) {
        deferUpdate(db, update)
        return "deferred"
      }
      upsertChat(db, moved)
      listNewThread(db, moved)
      return "applied"
    }

    case "joinSpace": {
      const { space, member } = update.update.joinSpace
      if (!space && !member) {
        deferUpdate(db, update)
        return "deferred"
      }
      if (space) upsertSpace(db, space)
      // The user journal embeds the membership at join time; the space
      // journal may already have moved it on. Keep a stored row, restore a
      // missing one (InlineKit `UpdateJoinSpace.apply`).
      if (member) {
        const model = spaceMemberModel(member)
        if (!db.get(db.ref(DbObjectKind.SpaceMember, model.id))) {
          db.replace(model)
        }
      }
      return "applied"
    }

    case "updatedUser":
      if (!update.update.updatedUser.user) {
        deferUpdate(db, update)
        return "deferred"
      }
      upsertUser(db, update.update.updatedUser.user)
      return "applied"

    case "spaceMemberAdd": {
      const { member, user } = update.update.spaceMemberAdd
      if (!member) {
        deferUpdate(db, update)
        return "deferred"
      }
      if (rosterCovers(db, makeSpaceId(member.spaceId), update.seq)) {
        return "applied"
      }
      if (user) upsertUser(db, user)
      reconcileSpaceMember(db, member)
      return "applied"
    }

    case "spaceMemberUpdate": {
      const member = update.update.spaceMemberUpdate.member
      if (!member) {
        deferUpdate(db, update)
        return "deferred"
      }
      const exactSpaceId = makeSpaceId(member.spaceId)
      if (rosterCovers(db, exactSpaceId, update.seq)) return "applied"
      const write = reconcileSpaceMember(db, member)
      if (
        write.applied &&
        String(member.userId) === accountUserId(db) &&
        (write.previous?.canAccessPublicChats ?? true) &&
        !member.canAccessPublicChats
      ) {
        purgePublicThreads(db, exactSpaceId)
      }
      return "applied"
    }

    case "spaceMemberDelete": {
      const removal = update.update.spaceMemberDelete
      const exactSpaceId = makeSpaceId(removal.spaceId)
      const exactUserId = makeUserId(removal.userId)
      const self = exactUserId === accountUserId(db)
      // A user-bucket copy of the account's own removal carries a user
      // sequence, so the space roster's sequence says nothing about it.
      if (!self && rosterCovers(db, exactSpaceId, update.seq)) return "applied"
      const existing = db.get(
        db.ref(DbObjectKind.SpaceMember, spaceMemberKey(exactSpaceId, exactUserId)),
      )
      if (existing) {
        // A removal of an older membership generation must not remove a
        // later one. Without a member ID, an event older than the stored
        // membership's join date proves the same.
        if (removal.memberId != null) {
          if (String(removal.memberId) !== String(existing.memberId)) return "applied"
        } else {
          const date = safeProtocolDate(update.date, "update.date")
          if (date != null && existing.date > date) return "applied"
        }
        db.delete(db.ref(DbObjectKind.SpaceMember, existing.id))
      }
      if (self) purgeSpace(db, exactSpaceId)
      return "applied"
    }

    case "participantAdd": {
      const { chatId, participant } = update.update.participantAdd
      if (participant) saveParticipant(db, makeChatId(chatId), participant)
      return "applied"
    }

    case "participantDelete": {
      const { chatId, userId } = update.update.participantDelete
      const exactChatId = makeChatId(chatId)
      deleteParticipant(db, exactChatId, makeUserId(userId))
      if (
        String(userId) === accountUserId(db) &&
        canLoseAccess(page, chatId)
      ) {
        purgeThreadIfAccessLost(db, exactChatId)
      }
      return "applied"
    }

    case "participantGroupAdd": {
      const { chatId, groupParticipant } = update.update.participantGroupAdd
      if (groupParticipant) {
        saveParticipantGroup(db, makeChatId(chatId), groupParticipant)
      }
      return "applied"
    }

    case "participantGroupDelete": {
      const { chatId, groupId } = update.update.participantGroupDelete
      const exactChatId = makeChatId(chatId)
      // Only a grant this replica held can be the one the account lost.
      if (
        deleteParticipantGroup(db, exactChatId, inlineId(groupId)) &&
        canLoseAccess(page, chatId)
      ) {
        purgeThreadIfAccessLost(db, exactChatId)
      }
      return "applied"
    }

    case "userAddedToChat": {
      const { chatId, participant, group } = update.update.userAddedToChat
      if (chatId <= 0n) return "applied"
      const exactChatId = makeChatId(chatId)
      if (participant) saveParticipant(db, exactChatId, participant)
      if (group) saveParticipantGroup(db, exactChatId, group)
      return "applied"
    }

    case "userRemovedFromChat": {
      const { chatId } = update.update.userRemovedFromChat
      if (chatId > 0n && !regainsAccess(page, chatId)) purgeChat(db, makeChatId(chatId))
      return "applied"
    }

    case "dialogNotificationSettings": {
      const dialog = dialogForPeer(db, update.update.dialogNotificationSettings.peerId)
      // A dialog not stored yet arrives as a snapshot carrying its settings.
      if (dialog) {
        changeDialog(db, dialog, {
          notificationMode: dialogNotificationMode(
            update.update.dialogNotificationSettings.notificationSettings,
          ),
        })
      }
      return "applied"
    }

    case "dialogTranslation": {
      const dialog = dialogForPeer(db, update.update.dialogTranslation.peerId)
      if (dialog) changeDialog(db, dialog, { translationEnabled: update.update.dialogTranslation.enabled })
      return "applied"
    }

    case "dialogFolder": {
      const change = update.update.dialogFolder
      if (change.folderChange.oneofKind === "folder") {
        putDialogFolder(db, change.folderChange.folder)
      }
      // Complete snapshots of every dialog the folder change moved.
      for (const dialog of change.dialogs) upsertDialog(db, dialog, undefined, { inOrder: true })
      if (change.folderChange.oneofKind === "deletedFolderId") {
        const ref = db.ref(
          DbObjectKind.DialogFolder,
          inlineId(change.folderChange.deletedFolderId),
        )
        if (db.get(ref)) db.delete(ref)
      }
      return "applied"
    }

    case "unreadActivity": {
      const dialog = dialogForPeer(db, update.update.unreadActivity.peerId)
      if (dialog) applyUnreadActivity(db, dialog, update.update.unreadActivity)
      return "applied"
    }

    case "updateUserSettings":
      if (!update.update.updateUserSettings.settings) {
        deferUpdate(db, update)
        return "deferred"
      }
      applyUserSettings(db, update.update.updateUserSettings.settings)
      return "applied"

    case "spaceSettings":
      if (update.update.spaceSettings.settings) {
        applySpaceSettings(db, {
          ...update.update.spaceSettings.settings,
          spaceId: update.update.spaceSettings.spaceId,
        })
      }
      return "applied"

    case "spaceProfile": {
      const profile = update.update.spaceProfile
      const ref = db.ref(DbObjectKind.Space, makeSpaceId(profile.spaceId))
      const space = db.get(ref)
      const seq = update.seq ?? 0
      // A profile at or below the stored snapshot's sequence is already in
      // it (InlineKit applies it only when `space.seq <= update.seq`).
      if (space && (space.seq ?? 0) <= seq) {
        db.replace({
          ...space,
          photoFileUniqueId: profile.photoFileUniqueId,
          photoUrl: profile.photoUrl,
          isPro: profile.isPro,
          ...(seq > 0 ? { seq } : {}),
        })
      }
      return "applied"
    }

    case "chatVisibility": {
      const chatId = makeChatId(update.update.chatVisibility.chatId)
      const ref = db.ref(DbObjectKind.Chat, chatId)
      const existing = db.get(ref)
      if (!existing) {
        deferUpdate(db, update)
        return "deferred"
      }
      db.replace({
        ...existing,
        isPublic: update.update.chatVisibility.isPublic,
      })
      return "applied"
    }

    case "chatInfo": {
      const chatId = makeChatId(update.update.chatInfo.chatId)
      const ref = db.ref(DbObjectKind.Chat, chatId)
      const existing = db.get(ref)
      if (!existing) {
        deferUpdate(db, update)
        return "deferred"
      }
      const nextTitle = update.update.chatInfo.title
      const nextEmoji = update.update.chatInfo.emoji
      const nextPeriod = update.update.chatInfo.autoDeletePeriod
      db.replace({
        ...existing,
        title: nextTitle ?? existing.title,
        emoji:
          nextEmoji !== undefined
            ? nextEmoji.length > 0
              ? nextEmoji
              : undefined
            : existing.emoji,
        untitled: update.update.chatInfo.untitled ?? existing.untitled,
        ...(update.update.chatInfo.agentContext ? { agent: threadAgent(update.update.chatInfo.agentContext) } : {}),
        // 0 turns it off.
        autoDeletePeriod: nextPeriod !== undefined ? nextPeriod || undefined : existing.autoDeletePeriod,
      })
      return "applied"
    }

    case "chatPermissions": {
      const chatId = makeChatId(update.update.chatPermissions.chatId)
      const ref = db.ref(DbObjectKind.Chat, chatId)
      const existing = db.get(ref)
      if (!existing) {
        deferUpdate(db, update)
        return "deferred"
      }
      db.replace({
        ...existing,
        canUpdateInfo:
          update.update.chatPermissions.permissions?.canUpdateInfo ??
          existing.canUpdateInfo,
      })
      return "applied"
    }

    case "pinnedMessages": {
      const chatId = getChatIdForPeer(
        db,
        update.update.pinnedMessages.peerId,
      )
      if (chatId == null) {
        deferUpdate(db, update)
        return "deferred"
      }
      if (!db.get(db.ref(DbObjectKind.Chat, chatId))) {
        deferUpdate(db, update)
        return "deferred"
      }
      setPins(db, chatId, update.update.pinnedMessages.messageIds)
      return "applied"
    }

    case "updateReadMaxId": {
      const { peerId, readMaxId, unreadCount } = update.update.updateReadMaxId
      const id = dialogIdForPeer(peerId)
      if (id != null) {
        readDialog(db, id, makeMessageId(readMaxId), unreadCount, source === "syncCatchup" ? { asked: page?.asked } : undefined)
      }
      return "applied"
    }

    case "markAsUnread": {
      const { peerId, unreadMark } = update.update.markAsUnread
      const dialog = dialogForPeer(db, peerId)
      if (!dialog) {
        deferUpdate(db, update)
        return "deferred"
      }
      if (source === "realtime") {
        markDialog(db, dialog, unreadMark)
      } else {
        noteChange(db, `replay:${dialog.id}`)
        db.replace({ ...dialog, unreadMark: markAfterReplay(db, dialog, unreadMark, page?.asked) })
      }
      return "applied"
    }

    case "dialogArchived": {
      const dialog = dialogForPeer(db, update.update.dialogArchived.peerId)
      if (!dialog) {
        deferUpdate(db, update)
        return "deferred"
      }
      changeDialog(db, dialog, { archived: update.update.dialogArchived.archived })
      return "applied"
    }

    case "dialogFollowMode": {
      const { peerId, followMode } = update.update.dialogFollowMode
      const dialog = dialogForPeer(db, peerId)
      if (!dialog) {
        deferUpdate(db, update)
        return "deferred"
      }
      changeDialog(db, dialog, { followMode })
      return "applied"
    }

    case "dialogCollapsedMaxId": {
      const { peerId, maxId } = update.update.dialogCollapsedMaxId
      const dialog = dialogForPeer(db, peerId)
      if (!dialog) {
        deferUpdate(db, update)
        return "deferred"
      }
      changeDialog(db, dialog, { collapsedMaxId: maxId === undefined ? undefined : makeMessageId(maxId) })
      return "applied"
    }

    case "clearChatHistory": {
      if (
        update.update.clearChatHistory.target.oneofKind !==
        "peerId"
      ) {
        deferUpdate(db, update)
        return "deferred"
      }
      const chatId = getChatIdForPeer(
        db,
        update.update.clearChatHistory.target.peerId,
      )
      if (chatId == null) {
        deferUpdate(db, update)
        return "deferred"
      }
      const beforeDate = Number(update.update.clearChatHistory.beforeDate ?? 0n)
      if (beforeDate > 0) {
        // The last days were kept: the newest messages, and the chat's last message, stay.
        countTrimmed(db, chatId, update.seq, beforeDate)
        dropPins(db, chatId, (id) => (db.get(db.ref(DbObjectKind.Message, messageKey(chatId, id)))?.date ?? beforeDate) < beforeDate)
        db.clearMessagesBefore(chatId, beforeDate)
        if (db.get(db.ref(DbObjectKind.Chat, chatId))?.lastMsgId == null) countCleared(db, chatId, update.seq)
        return "applied"
      }
      // Everything went, up to the clear. It can come late, after messages written since (one sent on the way back
      // online), and those stay. Dates are in seconds: one from the very second of the clear returns with its own update.
      const clearedAt = Number(update.date ?? 0n)
      db.clearMessagesBefore(chatId, clearedAt > 0 ? clearedAt + 1 : Number.MAX_SAFE_INTEGER)
      dropPins(db, chatId, () => true)
      countCleared(db, chatId, update.seq)
      return "applied"
    }

    case "updateReaction": {
      const targetKey = reactionUpdateTargetKey(update)
      if (!targetKey) {
        deferUpdate(db, update)
        return "deferred"
      }
      noteLiveMessageChange(db, targetKey, update)
      replayDeferredMessageUpdates(db, targetKey)
      if (
        applyResidentReactionUpdate(db, update) !== "applied"
      ) {
        deferUpdate(db, update)
        return "deferred"
      }
      return "applied"
    }

    case "deleteReaction": {
      const targetKey = reactionUpdateTargetKey(update)
      if (!targetKey) {
        deferUpdate(db, update)
        return "deferred"
      }
      noteLiveMessageChange(db, targetKey, update)
      replayDeferredMessageUpdates(db, targetKey)
      if (
        applyResidentReactionUpdate(db, update) !== "applied"
      ) {
        deferUpdate(db, update)
        return "deferred"
      }
      return "applied"
    }

    case "messageAttachment": {
      const targetKey = messageAttachmentUpdateTargetKey(update)
      if (!targetKey) {
        deferUpdate(db, update)
        return "deferred"
      }
      noteLiveMessageChange(db, targetKey, update)
      replayDeferredMessageUpdates(db, targetKey)
      if (
        applyResidentMessageAttachmentUpdate(db, update) !==
        "applied"
      ) {
        deferUpdate(db, update)
        return "deferred"
      }
      return "applied"
    }
    case "acknowledgement": {
      // Its order is its revision's, so nothing has to be put back on top of a read (`live-message-changes.ts`).
      const { user, userId, cleared } = update.update.acknowledgement
      if (user?.id === userId && !cleared) upsertUser(db, user)
      if (applyResidentAckUpdate(db, update) === "applied") return "applied"
      deferUpdate(db, update)
      return "deferred"
    }

    // Agent state the web client does not show yet.
    case "agentSessionState":
    case "agentParticipation":
    case "agentGrant":
    case "agentRuntime":
    case "agentSettings":
    case "agentSessionControl":
      deferUpdate(db, update)
      return "deferred"

    case "updateComposeAction":
    case "composeSuggestion":
    case "updateUserStatus":
    case "newMessageNotification":
    case "messageActionInvoked":
    case "messageActionAnswered":
    case "botPresence":
    // The web app has no sticker library or saved GIFs yet.
    case "stickers":
    case "savedGifs":
      return "ephemeral"

    case "chatSkipPts":
    case "chatHasNewUpdates":
    case "spaceHasNewUpdates":
    case "userHasNewUpdates":
      return "syncHint"

    case undefined:
      throw new TypeError("Inline update is missing its oneof payload")

    default:
      return assertNeverUpdate(update.update)
  }
}

/**
 * Before these updates apply: read the unread messages one deletes, which say
 * whether they counted, and, when it deletes a chat's last message, the newest
 * stored ones, so the one before it becomes the last. Memory has few of either
 * for a chat that is not open. For cleared older history, the same, and the
 * chat's pins, whose dates say which of them go.
 */
export const hydrateDeletedMessages = async (db: Db, updates: readonly Update[]) => {
  for (const { update } of updates) {
    if (update.oneofKind === "clearChatHistory") {
      const { target } = update.clearChatHistory
      if (target.oneofKind === "peerId") await hydrateTrimmed(db, target.peerId, Number(update.clearChatHistory.beforeDate ?? 0n))
      continue
    }
    if (update.oneofKind !== "deleteMessages") continue
    const { peerId } = update.deleteMessages
    const chatId = getChatIdForPeer(db, peerId)
    if (!chatId) continue
    const messageIds = update.deleteMessages.messageIds.map(makeMessageId)
    const read = dialogForPeer(db, peerId)?.readMaxId
    const unread = messageIds.filter((id) => read == null || compareInlineIds(id, read) > 0)
    if (unread.length > 0) await db.hydrateObjects(DbObjectKind.Message, unread.map((id) => messageKey(chatId, id)))
    const last = db.get(db.ref(DbObjectKind.Chat, chatId))?.lastMsgId
    if (last != null && messageIds.includes(last)) await db.hydrateNewestMessages(chatId, messageIds.length + 1)
  }
}

const hydrateTrimmed = async (db: Db, peer: Peer, before: number) => {
  const chatId = getChatIdForPeer(db, peer)
  if (!chatId || before <= 0) return
  const pins = db.get(db.ref(DbObjectKind.Chat, chatId))?.pinnedMessageIds ?? []
  if (pins.length > 0) await db.hydrateObjects(DbObjectKind.Message, pins.map((id) => messageKey(chatId, id)))
  const { unreadCount = 0, readMaxId } = dialogForPeer(db, peer) ?? {}
  if (unreadCount === 0) return
  // A chat numbers its messages one after another: no more than these came after the last one read.
  const unread = Number((db.newestKnownMessage(chatId) ?? 0n) - BigInt(readMaxId ?? 0))
  await db.scanChatMessages(
    chatId,
    (message) =>
      (message.date ?? before) < before &&
      (readMaxId == null || compareInlineIds(message.messageId, readMaxId) > 0) &&
      storedMessageCounts(message),
    { limit: unreadCount, maxScanned: unread },
  )
}

/** Sync is past a numbered update: what it says is here, and what came after it. */
const isPast = (db: Db, update: Update) => {
  const key = updateBucketKey(update)
  const cursor = key && db.get(db.ref(DbObjectKind.SyncBucketState, syncBucketId(key)))?.seq
  return !!update.seq && cursor != null && cursor >= update.seq
}

/** What an answer says has changed; none for a call that changes nothing. */
export const updatesOfAnswer = (result: RpcResult["result"]): Update[] => {
  const answer: unknown = Object.entries(result).find(([key]) => key === result.oneofKind)?.[1]
  return typeof answer === "object" && answer !== null && "updates" in answer ? (answer.updates as Update[]) : []
}

/** The updates in the answer to a change. It can be late: what sync is past would undo what came after it. */
export const applyAnswer = (db: Db, updates: readonly Update[]): UpdateApplyReport =>
  applyUpdates(db, updates.filter((update) => !isPast(db, update)))

/**
 * The messages in a send's answer that sync may have had already, as they are
 * now or deleted again: a retry's answer only names the message, and a late one
 * has it as it was.
 */
const namedMessages = (db: Db, updates: readonly Update[]): { chatId: ChatID; messageId: MessageID }[] => {
  const brought = updates.flatMap((update) =>
    update.update.oneofKind === "newMessage" && update.update.newMessage.message
      ? [{ message: update.update.newMessage.message, past: isPast(db, update) }]
      : [],
  )
  return [
    ...brought.flatMap(({ message, past }) =>
      past ? [{ chatId: makeChatId(message.chatId), messageId: makeMessageId(message.id) }] : [],
    ),
    ...updates.flatMap(({ update }) => {
      if (update.oneofKind !== "updateMessageId") return []
      const { messageId, randomId } = update.updateMessageId
      if (brought.some(({ message }) => message.id === messageId)) return []
      const [local] = db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Message, (message) => message.randomId === randomId)
      return local ? [{ chatId: local.chatId, messageId: makeMessageId(messageId) }] : []
    }),
  ]
}

/** Before a send's answer applies: the copy sync stored is read into memory, and wins over the one typed here. */
export const hydrateNamedMessages = async (db: Db, updates: readonly Update[]) => {
  const keys = namedMessages(db, updates).map(({ chatId, messageId }) => messageKey(chatId, messageId))
  if (keys.length > 0) await db.hydrateObjects(DbObjectKind.Message, keys)
}

/** As a send's answer applies: the ones sync did not store. Whether they are there still, only the server can say (`RealtimeClient.confirmSent`). */
export const unsureMessages = (db: Db, updates: readonly Update[]) =>
  namedMessages(db, updates).filter(({ chatId, messageId }) => !db.get(db.ref(DbObjectKind.Message, messageKey(chatId, messageId))))

/**
 * The updates a send's own answer carries. They run ahead of the chat's sync:
 * what others sent before them may not be here yet, so the history between is
 * marked missing first.
 */
export const applySentUpdates = (db: Db, updates: Update[]): UpdateApplyReport => {
  let report = emptyReport()
  db.batch(() => {
    for (const { update } of updates) {
      const message = update.oneofKind === "newMessage" ? update.newMessage.message : undefined
      if (message) db.markHistoryMissing(makeChatId(message.chatId), makeMessageId(message.id))
    }
    report = applyUpdates(db, updates)
  })
  return report
}

/** The dialogs a record of the account's history sets something in. */
const recordedDialogs = ({ update }: Update): (Peer | undefined)[] => {
  switch (update.oneofKind) {
    case "updateReadMaxId":
      return [update.updateReadMaxId.peerId]
    case "markAsUnread":
      return [update.markAsUnread.peerId]
    case "dialogArchived":
      return [update.dialogArchived.peerId]
    case "dialogFollowMode":
      return [update.dialogFollowMode.peerId]
    case "dialogCollapsedMaxId":
      return [update.dialogCollapsedMaxId.peerId]
    case "dialogNotificationSettings":
      return [update.dialogNotificationSettings.peerId]
    case "dialogTranslation":
      return [update.dialogTranslation.peerId]
    case "unreadActivity":
      return [update.unreadActivity.peerId]
    case "chatOpen":
      return [update.chatOpen.dialog?.peer]
    case "dialogFolder":
      return update.dialogFolder.dialogs.map(({ peer }) => peer)
    default:
      return []
  }
}

/**
 * Whether a page of the account's history sets something in a dialog that
 * changed here after it was asked for. Which of the two is newer it does not
 * say; what the server recorded after it does. (Settings need no such care: a
 * change of them is answered with its number.)
 */
export const isOvertaken = (db: Db, updates: readonly Update[], asked: number) =>
  changeRevision(db) > asked &&
  updates.flatMap(recordedDialogs).some((peer) => {
    const id = dialogIdForPeer(peer)
    return id != null && dialogChangedSince(db, id, asked)
  })

/** `asked`: for a fetched page, the changes there were here when it was asked for (`changeRevision`). */
export const applyUpdates = (
  db: Db,
  updates: Update[],
  source: UpdateApplySource = "realtime",
  asked?: number,
): UpdateApplyReport => {
  const report = emptyReport()
  db.batch(() => {
    const lastGrant = pageContext(db, updates)
    for (const [index, update] of updates.entries()) {
      const updateType = update.update.oneofKind ?? "undefined"
      try {
        const disposition = applyUpdate(db, update, source, {
          fetched: source === "syncCatchup",
          asked,
          index,
          lastGrant,
        })
        report[disposition] += 1
      } catch (cause) {
        report.failed += 1
        throw new UpdateApplicationError(
          updateType,
          index,
          { ...report },
          cause,
        )
      }
    }
  })
  return report
}

export const applyUpdateSidecars = (
  db: Db,
  sidecars?: UpdateSidecars,
  asked?: number,
): UpdateApplyReport => {
  const report = emptyReport()
  if (!sidecars) return report

  db.batch(() => {
    for (const user of sidecars.users) {
      upsertUser(db, user)
      report.applied += 1
    }
    for (const chat of sidecars.chats) {
      upsertChat(db, chat)
      report.applied += 1
    }
    const chats = new Map(sidecars.chats.map((chat) => [chat.id, chat]))
    for (const dialog of sidecars.dialogs) {
      applySidecarDialog(db, dialog, chats.get(dialog.chatId ?? 0n), asked)
      report.applied += 1
    }
    for (const space of sidecars.spaces) {
      upsertSpace(db, space)
      report.applied += 1
    }
    for (const group of sidecars.userGroups) {
      putUserGroup(db, group)
      report.applied += 1
    }
  })
  return report
}
