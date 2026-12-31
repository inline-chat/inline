import type { AgentThreadContext, Chat, Dialog, Message, Peer, Space, User } from "@inline-chat/protocol/core"
import type { ThreadAgent } from "@inline/core-protocol"
import {
  chatId,
  compareInlineIds,
  dialogId,
  messageId,
  photoId,
  spaceId,
  userId,
  type ChatID,
  type DialogID,
  type InlineIDInput,
  type MessageID,
  type UserID,
} from "@inline/ids"
import type { Db } from "../../database"
import {
  DbObjectKind,
  messageKey,
  type Chat as DbChat,
  type Dialog as DbDialog,
  type Message as DbMessage,
  MessageSendingStatus,
  type Space as DbSpace,
  type User as DbUser,
} from "../../database/models"
import {
  settleReadMessage,
  settleUpdatedMessage,
} from "../updates/deferred-message-updates"
import { unansweredDialogState } from "./dialog-intent"
import { settledAddress } from "./signed-address"
import { dialogSnapshotState, dialogStateSince, markIsNewer, type DialogState } from "../updates/dialog-state"
import { changedSince, noteChange } from "../updates/account-context"
import { heardRead } from "../updates/own-reads"
import { applyEarlyRead, chatCursor, countFromCopy, countOfNewChat, startCount } from "../updates/unread-count"

const toSafeNumber = (value: bigint | number | undefined) => {
  if (value == null) return undefined
  const number = typeof value === "bigint" ? Number(value) : value
  if (!Number.isSafeInteger(number)) {
    throw new RangeError(`Unsafe Inline numeric field: ${String(value)}`)
  }
  return number
}

const toId = <T>(
  value: bigint | number | undefined,
  convert: (input: InlineIDInput) => T,
) => (value == null ? undefined : convert(value))

const getPeerUserId = (peer?: Peer) => {
  if (!peer) return undefined
  if (peer.type.oneofKind === "user") {
    return userId(peer.type.user.userId)
  }
  return undefined
}

const getPeerChatId = (peer?: Peer) => {
  if (!peer) return undefined
  if (peer.type.oneofKind === "chat") {
    return chatId(peer.type.chat.chatId)
  }
  return undefined
}

const upsert = <K extends DbObjectKind, O extends DbUser | DbDialog | DbChat | DbMessage | DbSpace>(
  db: Db,
  object: O,
) => {
  const ref = db.ref(object.kind as K, object.id)
  const existing = db.get(ref)
  if (existing) {
    db.update(object)
  } else {
    db.insert(object)
  }
}

/**
 * What a whole (not `min`) user states by leaving it out: it was cleared
 * (InlineKit's `User.save`). Not the email: it is in some of a user's own
 * snapshots only.
 */
const CLEARABLE_USER_FIELDS = ["firstName", "lastName", "username", "pendingSetup", "bio", "timeZone", "profilePhoto"] as const

/** Drop these fields of a stored row where the incoming one has none: `update` keeps what is left out. */
const clearOmitted = <O extends DbUser | DbMessage | DbChat>(db: Db, stored: O, incoming: O, fields: readonly (keyof O)[]) => {
  const cleared = fields.filter((field) => stored[field] !== undefined && incoming[field] === undefined)
  if (cleared.length === 0) return
  const rest = { ...stored }
  for (const field of cleared) delete rest[field]
  db.replace(rest)
}

export const upsertUser = (db: Db, user: User) => {
  const id = userId(user.id)
  const model: DbUser = {
    kind: DbObjectKind.User,
    id,
    firstName: user.firstName ?? undefined,
    lastName: user.lastName ?? undefined,
    username: user.username ?? undefined,
    email: user.email ?? undefined,
    min: user.min ?? undefined,
    pendingSetup: user.pendingSetup ?? undefined,
    bot: user.bot ?? undefined,
    bio: user.bio || undefined,
    timeZone: user.timeZone || undefined,
    profilePhoto: user.profilePhoto
      ? {
          photoId: toId(user.profilePhoto.photoId, photoId),
          fileUniqueId: user.profilePhoto.fileUniqueId ?? undefined,
          cdnUrl: user.profilePhoto.cdnUrl ?? undefined,
          strippedThumb:
            user.profilePhoto.strippedThumb ?? undefined,
          transparent: user.profilePhoto.transparent ?? undefined,
        }
      : undefined,
  }
  const existing = db.get(db.ref(DbObjectKind.User, id))
  const photo = model.profilePhoto
  const shown = existing?.profilePhoto
  if (photo && shown) {
    // A copy may name the photo and leave the address out: the same photo is still at the one that is known.
    const same = photo.photoId !== undefined && photo.photoId === shown.photoId
    photo.cdnUrl = settledAddress(shown.cdnUrl, photo.cdnUrl) ?? (same ? shown.cdnUrl : undefined)
  }
  if (existing && !user.min) clearOmitted(db, existing, model, CLEARABLE_USER_FIELDS)
  upsert(db, model)
}

/** The same for a chat: a copy of it is always whole (InlineKit's `Chat(from:)`), and the server has made what it gives a copy of (`createState`). */
const CLEARABLE_CHAT_FIELDS = [
  "emoji",
  "description",
  "untitled",
  "spaceId",
  "parentChatId",
  "parentMessageId",
  "autoDeletePeriod",
  "createState",
  "agent",
] as const

/**
 * A chat's last message once a copy of the chat is here, and the date of its
 * row, which lists order by: that message's, or the day the chat was made
 * (the Mac's `lastUpdatedAt`). The copy only has the latter.
 */
const lastMessageAfterCopy = (db: Db, id: ChatID, chat: Chat, existing: DbChat | undefined): Pick<DbChat, "lastMsgId" | "date"> => {
  const stored = (message: MessageID | undefined) =>
    message == null ? undefined : db.get(db.ref(DbObjectKind.Message, messageKey(id, message)))
  const copied = toId(chat.lastMsgId, messageId)
  const copy = stored(copied)
  const here = stored(existing?.lastMsgId)
  if (here && copied !== here.messageId) {
    // It came after the copy was made: its answer overtook it, or it is still being sent. Had it been deleted, sync says so.
    const later =
      BigInt(here.messageId) < 0n
        ? copied == null || (copy != null && (copy.date ?? 0) <= (here.date ?? 0))
        : copied == null || compareInlineIds(here.messageId, copied) > 0
    if (later) return { lastMsgId: here.messageId, date: here.date }
  }
  // One that is not here yet brings its own date (`upsertMessage`).
  return { lastMsgId: copied, date: copy?.date ?? (copied == null ? undefined : existing?.date) ?? toSafeNumber(chat.date) }
}

/** The agent a thread was made for, and what was chosen for it. */
export const threadAgent = ({ botUserId, agentId, configuration }: AgentThreadContext): ThreadAgent => ({
  botUserId: userId(botUserId),
  ...(agentId ? { agentId: String(agentId) } : {}),
  ...(configuration?.projectId ? { projectId: configuration.projectId } : {}),
  ...(configuration?.modelId ? { modelId: configuration.modelId } : {}),
  ...(configuration?.reasoningEffortId ? { reasoningId: configuration.reasoningEffortId } : {}),
})

/**
 * Store a copy of a chat. Its dialog, which the lists go by, is in the same
 * space (the server allows no other), so a moved chat takes it along
 * (InlineKit's `UpdateChatMoved.apply`).
 */
export const upsertChat = (db: Db, chat: Chat) => {
  const id = chatId(chat.id)
  const ref = db.ref(DbObjectKind.Chat, id)
  const existing = db.get(ref) as DbChat | undefined
  // An answer that sync overtook on its way: what is here is newer. At 0 nothing had changed in it yet.
  if (existing && chat.seq != null && chat.seq < chatCursor(db, id)) return
  if (existing) startCount(db, id)
  const model: DbChat = {
    kind: DbObjectKind.Chat,
    id,
    title: chat.title ?? undefined,
    spaceId: toId(chat.spaceId, spaceId),
    description: chat.description ?? undefined,
    emoji: chat.emoji ?? undefined,
    isPublic: chat.isPublic ?? undefined,
    ...lastMessageAfterCopy(db, id, chat, existing),
    createdBy: toId(chat.createdBy, userId),
    peerUserId: getPeerUserId(chat.peerId),
    parentChatId: toId(chat.parentChatId, chatId),
    parentMessageId: toId(chat.parentMessageId, messageId),
    untitled: chat.untitled ?? undefined,
    number: chat.number ?? undefined,
    canUpdateInfo: chat.permissions?.canUpdateInfo,
    pinnedMessageIds: existing?.pinnedMessageIds,
    agent: chat.agentContext && threadAgent(chat.agentContext),
    autoDeletePeriod: chat.autoDeletePeriod || undefined,
  }
  if (existing) {
    if (chat.lastMsgId != null) db.markHistoryMissing(id, messageId(chat.lastMsgId))
    clearOmitted(db, existing, model, CLEARABLE_CHAT_FIELDS)
    db.update(model)
  } else {
    db.insert(model)
  }
  const dialog = db.get(
    db.ref(DbObjectKind.Dialog, getDialogId(model.peerUserId != null ? { peerUserId: model.peerUserId } : { peerThreadId: id })),
  )
  if (dialog && dialog.spaceId !== model.spaceId) db.replace({ ...dialog, spaceId: model.spaceId })
}

export const getDialogId = (
  props: { peerUserId: UserID } | { peerThreadId: ChatID },
): DialogID => {
  if ("peerUserId" in props) {
    return dialogId(props.peerUserId)
  }
  const peerThreadId = BigInt(props.peerThreadId)
  return dialogId(peerThreadId < 500n ? peerThreadId : -peerThreadId)
}

const dialogIdentity = (dialog: Dialog) => {
  const exactChatId =
    toId(dialog.chatId, chatId) ?? getPeerChatId(dialog.peer)
  if (exactChatId == null) return undefined
  const peerUserId = getPeerUserId(dialog.peer)
  const peerThreadId = getPeerChatId(dialog.peer)
  const id =
    peerUserId != null
      ? getDialogId({ peerUserId })
      : getDialogId({ peerThreadId: peerThreadId ?? exactChatId })
  return { chatId: exactChatId, id, peerUserId, peerThreadId }
}

/**
 * Where an incoming read frontier stands against the stored one: below it
 * (stale), at it, or past it. A missing frontier is the oldest.
 */
const readFrontierOrder = (
  incoming: DbDialog["readMaxId"],
  stored: DbDialog["readMaxId"],
): -1 | 0 | 1 => {
  if (stored == null) return incoming == null ? 0 : 1
  if (incoming == null) return -1
  const order = compareInlineIds(incoming, stored)
  return order < 0 ? -1 : order > 0 ? 1 : 0
}

/**
 * Apply a dialog delivered as a sync sidecar. The sidecar describes the
 * dialog as of the server's current chat sequence (from `chat`, beside it),
 * not as of the page.
 *
 * - A dialog not stored yet is saved whole.
 * - For a stored one, as in InlineKit's `applyDialogSidecarCounts`, only the
 *   read state is taken, never fields the user bucket owns (archive, pin,
 *   order, open). The read frontier only moves forward: a sidecar behind the
 *   stored frontier is ignored; at it, its count is taken; past it, both.
 *   `asked`: when the page was asked for. A mark as unread made since stays.
 */
export const applySidecarDialog = (db: Db, dialog: Dialog, chat: Chat | undefined, asked?: number) => {
  const identity = dialogIdentity(dialog)
  if (!identity) return
  const existing = db.get(db.ref(DbObjectKind.Dialog, identity.id))
  if (!existing) {
    upsertDialog(db, dialog, chat)
    return
  }
  const incomingRead = toId(dialog.readMaxId, messageId)
  heardRead(db, identity.id, incomingRead, dialog.unreadCount)
  const order = readFrontierOrder(incomingRead, existing.readMaxId)
  if (order < 0 || dialog.unreadCount == null) return
  const marked = markIsNewer(db, identity.id, asked)
  db.replace({
    ...existing,
    ...(order > 0
      ? { readMaxId: incomingRead, unreadMark: marked ? existing.unreadMark : dialog.unreadMark ?? false }
      : {}),
    unreadCount: countAfterCopy(db, identity.chatId, dialog, chat, existing),
  })
}

/**
 * The unread count once a copy of a dialog is in, for a read state that is not
 * behind the stored one. A copy that is too old to be counted on from, or says
 * nothing of its age, leaves the count of a dialog read up to the same message.
 */
const countAfterCopy = (
  db: Db,
  id: ChatID,
  dialog: Dialog,
  chat: Chat | undefined,
  existing: DbDialog | undefined,
): number | undefined => {
  const { unreadCount } = dialog
  const readMaxId = toId(dialog.readMaxId, messageId)
  const count = unreadCount == null ? undefined : countFromCopy(db, id, chat, { unreadCount, readMaxId })
  if (count !== undefined) return count
  return existing && readFrontierOrder(readMaxId, existing.readMaxId) === 0 ? existing.unreadCount : unreadCount
}

/**
 * Store a copy of a dialog. `chat` is the chat that came with it, which says
 * how far the chat was when the server counted its unread messages.
 *
 * - `inOrder`: the copy is a record of the account's, as old as its place
 *   there. A mark as unread has its own record, and is sent ahead of it with
 *   no place, so one that is here stays.
 * - `asked`: the copy is an answer, as old as the question at most. What
 *   changed of the dialog since stays, and all but the read state when a
 *   record of the whole dialog came.
 * - `repair`: the answer stands for the account's records up to it, which are
 *   gone. Unless something stayed, it counts as one of them: an answer that is
 *   as old and comes later must not undo it, for nothing would do it again.
 *
 * What this device changed and is still to be answered stays. A record of the
 * account's sets all but the mark: the answer is left out then, and the record
 * of the change is still to come.
 *
 * True when something stayed that is, or may be, otherwise in the copy.
 */
export const upsertDialog = (
  db: Db,
  dialog: Dialog,
  chat: Chat | undefined,
  { inOrder = false, asked, repair = false }: { inOrder?: boolean; asked?: number | undefined; repair?: boolean } = {},
): boolean => {
  const identity = dialogIdentity(dialog)
  if (!identity) return false
  const { chatId: exactChatId, id, peerUserId, peerThreadId } = identity
  const existing = db.get(db.ref(DbObjectKind.Dialog, id))
  if (existing && changedSince(db, `dialog:${id}`, asked)) {
    applySidecarDialog(db, dialog, chat, asked)
    return true
  }
  if (inOrder) noteChange(db, `dialog:${id}`)
  // The read frontier never moves back: an older snapshot keeps the stored
  // frontier together with the count that belongs to it.
  const incomingRead = toId(dialog.readMaxId, messageId)
  heardRead(db, id, incomingRead, dialog.unreadCount)
  const keepStoredRead =
    existing != null &&
    readFrontierOrder(incomingRead, existing.readMaxId) < 0
  const keepStoredMark =
    existing != null &&
    (keepStoredRead ||
      (inOrder && readFrontierOrder(incomingRead, existing.readMaxId) === 0) ||
      markIsNewer(db, id, asked) ||
      changedSince(db, `replay:${id}`, asked))
  const open = dialog.open !== undefined ? dialog.open : existing?.open
  // The space is the chat's: a dialog can be a copy from before the chat moved.
  const here = db.get(db.ref(DbObjectKind.Chat, exactChatId))
  const chatListHidden =
    dialog.chatListHidden !== undefined
      ? dialog.chatListHidden
      : dialog.sidebarVisible !== undefined
        ? !dialog.sidebarVisible
        : existing?.chatListHidden

  const model: DbDialog = {
    kind: DbObjectKind.Dialog,
    id,
    chatId: exactChatId,
    peerUserId,
    peerThreadId,
    spaceId: here ? here.spaceId : toId(dialog.spaceId, spaceId),
    archived: dialog.archived ?? undefined,
    pinned: dialog.pinned ?? undefined,
    readMaxId: keepStoredRead ? existing.readMaxId : incomingRead,
    unreadCount: keepStoredRead
      ? existing.unreadCount
      : countAfterCopy(db, exactChatId, dialog, chat, existing),
    unreadMark: keepStoredMark
      ? existing.unreadMark
      : dialog.unreadMark ?? undefined,
    open,
    order:
      dialog.open === false
        ? undefined
        : dialog.order ?? existing?.order,
    pinnedOrder: dialog.pinnedOrder ?? existing?.pinnedOrder,
    chatListHidden,
    followMode: dialog.followMode ?? existing?.followMode,
    collapsedMaxId:
      dialog.collapsedMaxId === undefined
        ? undefined
        : toId(dialog.collapsedMaxId, messageId),
    ...dialogSnapshotState(dialog, existing),
  }
  const kept: DialogState =
    !existing || inOrder ? {} : { ...dialogStateSince(db, existing, asked), ...unansweredDialogState(db, existing) }
  if (existing) {
    db.replace({ ...model, ...kept })
  } else {
    db.insert(model)
    applyEarlyRead(db, id)
  }
  const stayed =
    existing !== undefined &&
    ((Object.keys(kept) as (keyof DialogState)[]).some((field) => kept[field] !== model[field]) ||
      (markIsNewer(db, id, asked) && (existing.unreadMark ?? false) !== (dialog.unreadMark ?? false)))
  if (repair && !stayed) {
    noteChange(db, `dialog:${id}`)
    noteChange(db, `replay:${id}`)
  }
  return stayed
}

/**
 * A thread somebody made has its place in the lists at once (InlineKit's
 * `UpdateNewChat`): the server makes its dialog when the account next reads
 * its list, and sends none. A reply thread is not listed. Nor is this for a
 * direct chat, which the server opens: that dialog is asked for
 * (`AccountCore.wantDirectChats`).
 */
export const listNewThread = (db: Db, chat: Chat) => {
  if (getPeerChatId(chat.peerId) == null || chat.parentChatId != null) return
  const peerThreadId = chatId(chat.id)
  const id = getDialogId({ peerThreadId })
  if (db.get(db.ref(DbObjectKind.Dialog, id))) return
  db.insert({
    kind: DbObjectKind.Dialog,
    id,
    chatId: peerThreadId,
    peerThreadId,
    spaceId: toId(chat.spaceId, spaceId),
    unreadCount: countOfNewChat(db, peerThreadId),
  })
  applyEarlyRead(db, id)
}

export const upsertSpace = (db: Db, space: Space) => {
  const id = spaceId(space.id)
  const date = toSafeNumber(space.date)
  if (date == null) return

  const existing = db.get(db.ref(DbObjectKind.Space, id))
  upsert(db, {
    kind: DbObjectKind.Space,
    id,
    name: space.name,
    creator: space.creator,
    date,
    isPublic: space.isPublic,
    handle: space.handle,
    // The snapshot is the space at the bucket's current sequence; it never
    // moves the stored sequence back.
    seq:
      space.seq == null
        ? undefined
        : Math.max(space.seq, existing?.seq ?? 0),
    photoFileUniqueId: space.photoFileUniqueId,
    photoUrl: space.photoUrl,
    isPro: space.isPro,
  })
}

export const messageModel = (message: Message): DbMessage => {
  const exactMessageId = messageId(message.id)
  const exactChatId = chatId(message.chatId)
  return {
    kind: DbObjectKind.Message,
    id: messageKey(exactChatId, exactMessageId),
    messageId: exactMessageId,
    fromId: userId(message.fromId),
    peerUserId: getPeerUserId(message.peerId),
    chatId: exactChatId,
    message: message.message ?? undefined,
    out: message.out,
    date: toSafeNumber(message.date),
    mentioned: message.mentioned ?? undefined,
    replyToMsgId: toId(message.replyToMsgId, messageId),
    groupedId: message.groupedId,
    editDate: toSafeNumber(message.editDate),
    isSticker: message.isSticker ?? undefined,
    hasLink: message.hasLink ?? undefined,
    rev: message.rev,
    media: message.media,
    attachments: message.attachments,
    reactions: message.reactions,
    entities: message.entities,
    sendMode: message.sendMode,
    fwdFrom: message.fwdFrom,
    replies: message.replies,
    actions: message.actions,
    serviceMessage: message.serviceMessage,
    blockContent: message.blockContent,
    replyQuote: message.replyQuote,
    via: message.via,
    subthread: message.subthread,
    status: message.out ? MessageSendingStatus.Sent : undefined,
  }
}

/**
 * Store a message the server sent. A copy older than the stored one (`rev`)
 * changes nothing, as in InlineKit's `protocolSaveDisposition`.
 */
export const upsertMessage = (
  db: Db,
  message: Message,
  options: {
    /**
     * The message is an edit: its block content replaces the stored one,
     * and an edit without blocks clears them (InlineKit's edit path saves
     * with `preserveExistingBlockContentWhenMissing: false`). Other
     * snapshots keep stored blocks they leave out. `via`, `subthread` and
     * `replyQuote` are always kept when omitted; the text, its entities and
     * the buttons never are.
     */
    replaceBlockContent?: boolean
    /**
     * An update brought it. Anything else (a page, a search hit, a chat
     * list) is a read: it can be ahead of sync, so messages before it may be
     * missing, and it has the message's reactions and attachments, so what
     * it leaves out is gone. Updates never say those.
     */
    fromUpdate?: boolean
    /** A read that comes without attachments (the chat list's last messages): it says nothing about them. */
    withoutAttachments?: boolean
  } = {},
) => {
  const model = messageModel(message)
  const existing = db.get(
    db.ref(DbObjectKind.Message, model.id),
  )
  if (existing && (model.rev ?? 0n) < (existing.rev ?? 0n)) return
  if (existing?.reactionIntents?.length) {
    model.reactionIntents = existing.reactionIntents
  }
  if (existing?.ackIntents?.length) model.ackIntents = existing.ackIntents
  const attachments = !options.withoutAttachments
  if (existing) {
    clearOmitted(db, existing, model, [
      "message",
      "entities",
      "actions",
      ...(options.replaceBlockContent ? (["blockContent"] as const) : []),
      ...(options.fromUpdate ? [] : (["reactions"] as const)),
      ...(options.fromUpdate || !attachments ? [] : (["attachments"] as const)),
    ])
  }
  upsert(db, model)
  if (options.fromUpdate) settleUpdatedMessage(db, model.id)
  else settleReadMessage(db, model, { attachments })

  const chatRef = db.ref(DbObjectKind.Chat, model.chatId)
  const chat = db.get(chatRef)
  if (
    chat &&
    (chat.lastMsgId == null ||
      compareInlineIds(model.messageId, chat.lastMsgId) >= 0)
  ) {
    if (!options.fromUpdate) {
      db.markHistoryMissing(model.chatId, model.messageId)
    }
    db.certifyLastMessage(model.chatId, model.messageId)
    // A message being sent, or that failed, stays the last one until a later one comes (InlineKit's
    // `shouldAdvanceLastMessage`): any server ID is above its temporary one.
    const last = db.get(db.ref(DbObjectKind.Message, messageKey(model.chatId, chat.lastMsgId ?? model.messageId)))
    const behindSend = last != null && BigInt(last.messageId) < 0n && (model.date ?? 0) <= (last.date ?? 0)
    if (!behindSend) {
      startCount(db, model.chatId)
      db.update({
        ...chat,
        lastMsgId: model.messageId,
        date: model.date ?? chat.date,
      })
    }
  }
  db.includeMessageInActiveLatestWindow(model)
}
