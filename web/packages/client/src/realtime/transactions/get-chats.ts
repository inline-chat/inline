import { GetChatsInput, Method, type RpcResult } from "@inline-chat/protocol/core"
import type { Db } from "../../database"
import { DbObjectKind, messageKey } from "../../database/models"
import { chatId, messageId } from "@inline/ids"
import type { Message } from "@inline-chat/protocol/core"
import { DbQueryPlanType } from "../../database/types"
import { Query } from "./transaction"
import type { Transaction } from "./transaction"
import { upsertChat, upsertDialog, upsertMessage, upsertSpace, upsertUser } from "./mappers"
import { putDialogFolder } from "../updates/dialog-state"

const protocolMessageKey = (message: Message) => messageKey(chatId(message.chatId), messageId(message.id))

export type GetChatsContext = {
  /**
   * Install only what the replica lacks: chats, dialogs and messages that are
   * not stored yet (users and spaces are refreshed). The session's catalog
   * read (`AccountCore.ensureCatalog`) uses it, because updates applied while
   * the read was in flight are newer than its snapshot; InlineKit's
   * `GetChatsTransaction` likewise keeps warm chats' rows. A repair replaces.
   */
  fill?: boolean
}

export class GetChatsTransaction implements Transaction<GetChatsContext> {
  readonly method = Method.GET_CHATS
  readonly kind = Query()
  readonly context: GetChatsContext

  constructor(context: GetChatsContext = {}) {
    this.context = context
  }

  input(_context: GetChatsContext): { oneofKind: "getChats"; getChats: GetChatsInput } {
    return { oneofKind: "getChats", getChats: GetChatsInput.create() }
  }

  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "getChats") {
      throw new Error("invalid")
    }

    const payload = result.getChats
    if (this.context.fill) {
      applyMissing(payload, db)
      return
    }

    db.batch(() => {
      for (const user of payload.users) {
        upsertUser(db, user)
      }

      for (const chat of payload.chats) {
        upsertChat(db, chat)
      }

      const chats = new Map(payload.chats.map((chat) => [chat.id, chat]))
      for (const dialog of payload.dialogs) {
        upsertDialog(db, dialog, chats.get(dialog.chatId ?? 0n))
      }

      for (const space of payload.spaces) {
        upsertSpace(db, space)
      }

      // Personal folders: the list is complete, so folders not in it are gone.
      const folderIds = new Set(payload.folders.map((folder) => String(folder.id)))
      for (const stored of db.queryCollection(
        DbQueryPlanType.Objects,
        DbObjectKind.DialogFolder,
        (folder) => !folderIds.has(folder.id),
      )) {
        db.delete(db.ref(DbObjectKind.DialogFolder, stored.id))
      }
      for (const folder of payload.folders) {
        putDialogFolder(db, folder)
      }

      for (const message of payload.messages) {
        upsertMessage(db, message, { withoutAttachments: true })
      }
    })
  }
}

export const getChats = (context: GetChatsContext = {}) => new GetChatsTransaction(context)

const applyMissing = (payload: Extract<RpcResult["result"], { oneofKind: "getChats" }>["getChats"], db: Db) => {
  db.batch(() => {
    for (const user of payload.users) upsertUser(db, user)
    for (const space of payload.spaces) upsertSpace(db, space)
    for (const chat of payload.chats) {
      if (!db.get(db.ref(DbObjectKind.Chat, chatId(chat.id)))) upsertChat(db, chat)
    }
    const storedDialogChats = new Set(
      db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Dialog, () => true).map((dialog) => String(dialog.chatId)),
    )
    const chats = new Map(payload.chats.map((chat) => [chat.id, chat]))
    for (const dialog of payload.dialogs) {
      if (!storedDialogChats.has(String(dialog.chatId))) upsertDialog(db, dialog, chats.get(dialog.chatId ?? 0n))
    }
    for (const message of payload.messages) {
      if (!db.get(db.ref(DbObjectKind.Message, protocolMessageKey(message)))) {
        upsertMessage(db, message, { withoutAttachments: true })
      }
    }
  })
}
