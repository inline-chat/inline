/**
 * A thread made here opens before the server has made it, under an ID the
 * server reserved for this device (`ReservedChatIDPool`): what a new thread
 * (`create-chat.ts`) and a reply thread (`create-subthread.ts`) share.
 */
import type { ChatID } from "@inline/ids"
import type { Db } from "../../database"
import { HISTORY_TOP } from "../../database/history-coverage"
import { DbObjectKind, messageDraftKey, type Chat, type Dialog } from "../../database/models"
import { purgeChat } from "../updates/membership"
import { getDialogId } from "./mappers"

/** Take the ID in the commit that stores the thread: no other one gets it. */
export const claimReservedChatId = (db: Db, chatId: ChatID) => {
  const ref = db.ref(DbObjectKind.ReservedChatID, chatId)
  const reservation = db.get(ref)
  if (!reservation || reservation.chatId !== chatId || reservation.expiresAt <= Math.floor(Date.now() / 1_000)) {
    throw new Error("Reserved chat ID is unavailable or expired")
  }
  db.delete(ref)
}

/** Store it, and its place in the lists. After a restart it is here already, with what was written in it: then nothing. */
export const insertPendingThread = (
  db: Db,
  chat: Omit<Chat, "kind" | "date" | "createState">,
  place: Pick<Dialog, "chatListHidden" | "followMode"> = {},
) => {
  const stored = db.get(db.ref(DbObjectKind.Chat, chat.id))
  if (stored) {
    // Refused before, and asked for once more.
    if (stored.createState === "failed") db.replace({ ...stored, createState: "pending" })
    return
  }
  db.insert({ kind: DbObjectKind.Chat, ...chat, date: Math.floor(Date.now() / 1_000), createState: "pending" })
  // Nobody has written in it: there is no history to ask for.
  db.admitHistoryPage(chat.id, [[1n, HISTORY_TOP]], [])
  const id = getDialogId({ peerThreadId: chat.id })
  if (db.get(db.ref(DbObjectKind.Dialog, id))) return
  db.insert({ kind: DbObjectKind.Dialog, id, chatId: chat.id, peerThreadId: chat.id, spaceId: chat.spaceId, open: false, ...place })
}

/**
 * The server will not make it. What was written in it stays, to be copied or
 * taken away; without that, nothing is left of it. Whether it stayed.
 */
export const refusePendingThread = (db: Db, chatId: ChatID): boolean => {
  const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
  if (!chat) return false
  const draft = db.get(db.ref(DbObjectKind.MessageDraft, messageDraftKey({ peerKind: "chat", peerThreadId: chatId })))
  if (chat.lastMsgId == null && !draft?.text) {
    purgeChat(db, chatId)
    return false
  }
  db.replace({ ...chat, createState: "failed" })
  return true
}
