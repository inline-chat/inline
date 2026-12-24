/**
 * Removing a message that never left this device (a cancelled or failed
 * send): the chat's last message becomes the newest one before it.
 */

import { compareInlineIds, type ChatID, type MessageID } from "@inline/ids"
import type { Db } from "."
import { DbObjectKind, messageKey } from "./models"
import { DbQueryPlanType } from "./types"

/**
 * Await before the commit that removes it: memory has few messages of a chat
 * that is not open, so read the newest stored ones. Two: one can be the message itself.
 */
export const readBeforeRemoval = async (db: Db, chatId: ChatID, messageId: MessageID): Promise<void> => {
  if (db.get(db.ref(DbObjectKind.Chat, chatId))?.lastMsgId !== messageId) return
  await db.hydrateNewestMessages(chatId, 2)
}

/** Call in the commit. */
export const removeLocalMessage = (db: Db, chatId: ChatID, messageId: MessageID): void => {
  db.delete(db.ref(DbObjectKind.Message, messageKey(chatId, messageId)))
  const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
  if (chat?.lastMsgId !== messageId) return
  const previous = db
    .queryCollection(
      DbQueryPlanType.Objects,
      DbObjectKind.Message,
      (message) => message.chatId === chatId && message.messageId !== messageId,
    )
    .sort((left, right) => (left.date ?? 0) - (right.date ?? 0) || compareInlineIds(left.messageId, right.messageId))
    .at(-1)
  // `replace`: with none left the chat has no last message, and `update` would keep the removed one.
  db.replace({ ...chat, lastMsgId: previous?.messageId, date: previous?.date ?? chat.date })
}
