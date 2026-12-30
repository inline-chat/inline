import {
  MessageSendMode,
  type Chat,
  type Dialog,
  type DialogNotificationSettings_Mode,
  type InputPeer,
  type Message,
  type MessageMedia,
  type Peer,
  type User,
} from "@inline-chat/protocol/core"

/** Wire shapes the server model produces, kept in one place. */

export const chatPeer = (chatId: bigint): Peer => ({
  type: { oneofKind: "chat", chat: { chatId } },
})

export const chatInputPeer = (chatId: bigint): InputPeer => ({
  type: { oneofKind: "chat", chat: { chatId } },
})

/** The chat ID an input peer names, if it names a thread. */
export const inputPeerChatId = (peer: InputPeer | undefined): bigint | undefined =>
  peer?.type.oneofKind === "chat" ? peer.type.chat.chatId : undefined

export type ModelUser = {
  id: bigint
  firstName: string
}

export type ModelReaction = {
  userId: bigint
  emoji: string
  date: bigint
}

export type ModelAck = { userId: bigint; revision: number; cleared: boolean }

export type ModelMessage = {
  id: bigint
  chatId: bigint
  fromId: bigint
  text: string
  date: bigint
  editDate?: bigint
  /** Edits so far (`Message.rev`). */
  rev?: bigint
  /** Set for messages the model's own user sent through `sendMessage`. */
  randomId?: bigint
  replyToMsgId?: bigint
  /** The messages of one album share it. */
  groupedId?: bigint
  reactions: ModelReaction[]
  /** Who has said "I've got this", undone ones too: they keep their revision, which is the chat's sequence. */
  acks?: ModelAck[]
  /** Photo, video, document or voice, as the wire carries it (`SEARCH_MESSAGES` filters on it). */
  media?: MessageMedia
  /** The text holds a link (`FILTER_LINKS`). */
  hasLink?: boolean
  /** The thread that answers it. */
  replies?: bigint
  /** Sent without a badge (`countsAsUnread: false`: a bot's silent message, a thread's backlink). */
  quiet?: boolean
}

export type ModelChat = {
  id: bigint
  title: string
  /** When the chat was made, which is the date the server sends for it (`Chat.date`), not its last message's. */
  createdAt: bigint
  spaceId?: bigint
  /** A reply thread: the message it answers. The account's chat list leaves it out until it is in the sidebar. */
  parent?: { chatId: bigint; messageId: bigint }
  participants: bigint[]
  nextMessageId: bigint
  messages: Map<bigint, ModelMessage>
  /** Pinned messages, the newest pin first. A deleted message's pin goes with it, and no update says so. */
  pins?: bigint[]
}

export type ModelDialog = {
  chatId: bigint
  readMaxId: bigint
  /** In the account's sidebar. A message from somebody else opens a closed one. Absent: never opened, and no message does. */
  open?: boolean
  /** The server has no row for it yet: it makes one when the account asks for the chat or its list, or mutes it, or when the chat opens. */
  unmade?: boolean
  /** Marked as unread by the account, until it reads the chat. */
  unreadMark?: boolean
  /** Put away by the account. A message from somebody else brings it back. */
  archived?: boolean
  /** Per-chat notification mode; absent follows the global settings. */
  notificationMode?: DialogNotificationSettings_Mode
}

export const encodeUser = (user: ModelUser): User => ({
  id: user.id,
  firstName: user.firstName,
  min: true,
})

/** A message as the model's own user sees it right now. */
export const encodeMessage = (message: ModelMessage, selfUserId: bigint): Message => ({
  id: message.id,
  fromId: message.fromId,
  chatId: message.chatId,
  peerId: chatPeer(message.chatId),
  message: message.text,
  out: message.fromId === selfUserId,
  date: message.date,
  rev: message.rev ?? 0n,
  ...(message.editDate != null ? { editDate: message.editDate } : {}),
  ...(message.replyToMsgId != null ? { replyToMsgId: message.replyToMsgId } : {}),
  ...(message.groupedId != null ? { groupedId: message.groupedId } : {}),
  ...(message.media ? { media: message.media } : {}),
  ...(message.hasLink ? { hasLink: true } : {}),
  ...(message.replies != null ? { replies: { chatId: message.replies, replyCount: 0, hasUnread: false, recentReplierUserIds: [] } } : {}),
  ...(message.quiet ? { countsAsUnread: false, sendMode: MessageSendMode.MODE_SILENT } : {}),
  ...(message.reactions.length > 0
    ? {
        reactions: {
          reactions: message.reactions.map((reaction) => ({
            emoji: reaction.emoji,
            userId: reaction.userId,
            messageId: message.id,
            chatId: message.chatId,
            date: reaction.date,
          })),
        },
      }
    : {}),
})

export const latestMessage = (chat: ModelChat): ModelMessage | undefined => {
  let latest: ModelMessage | undefined
  for (const message of chat.messages.values()) {
    if (!latest || message.id > latest.id) latest = message
  }
  return latest
}

export const encodeChat = (chat: ModelChat): Chat => {
  const latest = latestMessage(chat)
  return {
    id: chat.id,
    title: chat.title,
    peerId: chatPeer(chat.id),
    ...(chat.spaceId != null ? { spaceId: chat.spaceId } : {}),
    ...(chat.parent ? { parentChatId: chat.parent.chatId, parentMessageId: chat.parent.messageId } : {}),
    ...(latest ? { lastMsgId: latest.id } : {}),
    date: chat.createdAt,
  }
}

export const encodeDialog = (
  chat: ModelChat,
  dialog: ModelDialog,
  unreadCount: number,
): Dialog => ({
  peer: chatPeer(chat.id),
  chatId: chat.id,
  ...(chat.spaceId != null ? { spaceId: chat.spaceId } : {}),
  readMaxId: dialog.readMaxId,
  unreadCount,
  unreadMark: dialog.unreadMark ?? false,
  archived: dialog.archived ?? false,
  ...(dialog.open != null ? { open: dialog.open } : {}),
  ...(dialog.notificationMode != null
    ? { notificationSettings: { mode: dialog.notificationMode } }
    : {}),
})
