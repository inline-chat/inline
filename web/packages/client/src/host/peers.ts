import type { InputPeer, Peer } from "@inline-chat/protocol/core"
import { chatId as makeChatId, userId as makeUserId, type ChatID, type UserID } from "@inline/ids"
import type { Db } from "../database"
import { DbObjectKind, type Dialog } from "../database/models"
import { DbQueryPlanType } from "../database/types"

export const dialogForChat = (db: Db, chatId: ChatID): Dialog | undefined =>
  db
    .queryCollection<DbObjectKind.Dialog, Dialog, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.Dialog,
      (dialog) => dialog.chatId === chatId,
    )
    .at(0)

/** The viewer's chat with a person, when it is on this device. */
export const directChatWith = (db: Db, userId: UserID): ChatID | undefined =>
  db
    .queryCollection<DbObjectKind.Dialog, Dialog, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.Dialog,
      (dialog) => dialog.peerUserId === userId,
    )
    .at(0)?.chatId

/** The peer user of a direct message chat, from the chat or its dialog. */
export const peerUserForChat = (db: Db, chatId: ChatID): UserID | undefined =>
  db.get(db.ref(DbObjectKind.Chat, chatId))?.peerUserId ?? dialogForChat(db, chatId)?.peerUserId

export type PeerContext = {
  userId: UserID
  /** The chat of a direct-message peer user, from the replica. */
  chatForUser: (userId: UserID) => ChatID | undefined
}

/** The chat a live update from `sender` is about. */
export const chatOfPeer = (peer: Peer | undefined, sender: UserID, context: PeerContext): ChatID | undefined => {
  const type = peer?.type
  if (type?.oneofKind === "chat") return makeChatId(type.chat.chatId)
  if (type?.oneofKind !== "user") return undefined
  // In a direct chat the peer is the other side: the sender, as seen from here.
  const other = makeUserId(type.user.userId)
  return context.chatForUser(other === context.userId ? sender : other)
}

/** The protocol peer the server expects for a chat: the user for a DM, else the chat. */
export const inputPeerForChat = (db: Db, chatId: ChatID): InputPeer => {
  const peerUserId = peerUserForChat(db, chatId)
  return peerUserId
    ? { type: { oneofKind: "user", user: { userId: BigInt(peerUserId) } } }
    : { type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } }
}
