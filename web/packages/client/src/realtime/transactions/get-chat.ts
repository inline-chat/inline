import type { GetChatInput, GetChatResult, InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import { chatId } from "@inline/ids"
import type { Db } from "../../database"
import { setPins } from "../updates"
import { chatCursor } from "../updates/unread-count"
import { lostSince } from "./asked"
import { upsertChat, upsertDialog, upsertMessage, upsertUser } from "./mappers"
import { Query, type Transaction } from "./transaction"

export type GetChatContext = {
  peerId?: InputPeer
  /** Only read what the server says (`result`); nothing is stored. */
  readOnly?: boolean
}

/**
 * `GET_CHAT`: the chat, the account's dialog with it and its pinned messages.
 * What changed here while the answer was on its way is newer and stays.
 */
export class GetChatTransaction implements Transaction<GetChatContext> {
  readonly method = Method.GET_CHAT
  readonly kind = Query()
  readonly context: GetChatContext
  result: GetChatResult | undefined

  constructor(context: GetChatContext) {
    this.context = context
  }

  input(context: GetChatContext) {
    const payload: GetChatInput = {
      peerId: context.peerId,
      includeRecentMessages: false,
    }

    const input: RpcCall["input"] = { oneofKind: "getChat", getChat: payload }
    return input
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "getChat") {
      throw new Error("invalid")
    }
    this.result = result.getChat
    if (this.context.readOnly) return
    if (lostSince(db, this.context.peerId, asked)) return

    const { chat, dialog, user, anchorMessage } = result.getChat
    if (user) upsertUser(db, user)
    if (chat) upsertChat(db, chat)
    if (dialog) upsertDialog(db, dialog, chat, { asked })
    // The message a reply thread answers.
    if (anchorMessage) upsertMessage(db, anchorMessage)

    if (!chat) return
    const id = chatId(chat.id)
    // The pins are as old as the chat they came with.
    if (chat.seq == null || chat.seq >= chatCursor(db, id)) setPins(db, id, result.getChat.pinnedMessageIds)
  }
}

export const getChat = (context: GetChatContext) => new GetChatTransaction(context)
