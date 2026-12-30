import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import { chatId, type ChatID, type UserID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { wasPurgedSince } from "../updates/account-context"
import { chatBucketId } from "../updates/membership"
import { upsertChat, upsertDialog } from "./mappers"
import { Query, type Transaction } from "./transaction"

/** The threads started in a chat, or those the account shares with a person. Each page names where the next one starts. */
export type GetRelatedThreadsContext =
  | { kind: "startedIn"; chatId: ChatID; limit: number; offset?: RelatedThreadsOffset }
  | { kind: "sharedWith"; userId: UserID; limit: number; offset?: RelatedThreadsOffset }

/** Of a chat's threads: `id` of the last link. Of a person's: the last chat and its activity. */
export type RelatedThreadsOffset = { id: bigint; date?: bigint }

type Payload = Extract<RpcResult["result"], { oneofKind: "getThreadSubthreads" | "getCommonChats" }>

/**
 * `GET_THREAD_SUBTHREADS` and `GET_COMMON_CHATS`: a page of threads, with the
 * account's dialogs of them. A query: sent once, nothing to undo. Their spaces
 * are not stored: one the account is no member of would join its spaces.
 */
export class GetRelatedThreadsTransaction implements Transaction<GetRelatedThreadsContext> {
  readonly kind = Query()
  readonly method: Method
  /** The page's threads in the server's order, and where the next page starts, once applied. */
  page: { chatIds: ChatID[]; next: RelatedThreadsOffset | undefined } | undefined
  /** Those of them this device did not have. */
  added: ReadonlySet<ChatID> = new Set()

  constructor(readonly context: GetRelatedThreadsContext) {
    this.method = context.kind === "startedIn" ? Method.GET_THREAD_SUBTHREADS : Method.GET_COMMON_CHATS
  }

  input(context: GetRelatedThreadsContext): RpcCall["input"] {
    const { offset, limit } = context
    if (context.kind === "startedIn") {
      return {
        oneofKind: "getThreadSubthreads",
        getThreadSubthreads: { chatId: BigInt(context.chatId), limit, ...(offset ? { offsetId: offset.id } : {}) },
      }
    }
    return {
      oneofKind: "getCommonChats",
      getCommonChats: {
        userId: BigInt(context.userId),
        limit,
        ...(offset ? { offset: { chatId: offset.id, ...(offset.date != null ? { date: offset.date } : {}) } } : {}),
      },
    }
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    const payload = result as Payload | undefined
    if (payload?.oneofKind === "getThreadSubthreads" && this.context.kind === "startedIn") {
      const { items, chats, dialogs } = payload.getThreadSubthreads
      this.store(db, chats, dialogs, asked)
      const last = items.at(-1)
      this.page = {
        chatIds: items.map((item) => chatId(item.toChatId)),
        next: last && items.length >= this.context.limit ? { id: last.id } : undefined,
      }
      return
    }
    if (payload?.oneofKind === "getCommonChats" && this.context.kind === "sharedWith") {
      const { chats, dialogs, nextOffset } = payload.getCommonChats
      this.store(db, chats, dialogs, asked)
      this.page = {
        chatIds: chats.map((chat) => chatId(chat.id)),
        next: nextOffset ? { id: nextOffset.chatId, ...(nextOffset.date != null ? { date: nextOffset.date } : {}) } : undefined,
      }
      return
    }
    throw new Error("invalid")
  }

  private store(db: Db, chats: Parameters<typeof upsertChat>[1][], dialogs: Parameters<typeof upsertDialog>[1][], asked: number | undefined) {
    // One the account lost since is not stored again.
    const kept = new Map(chats.filter((chat) => !wasPurgedSince(db, chatBucketId(chatId(chat.id)), asked)).map((chat) => [chat.id, chat]))
    this.added = new Set(Array.from(kept.keys(), chatId).filter((id) => !db.get(db.ref(DbObjectKind.Chat, id))))
    db.batch(() => {
      for (const chat of kept.values()) upsertChat(db, chat)
      for (const dialog of dialogs) {
        const chat = kept.get(dialog.chatId ?? 0n)
        if (chat) upsertDialog(db, dialog, chat, { asked })
      }
    })
  }
}

export const getRelatedThreads = (context: GetRelatedThreadsContext) => new GetRelatedThreadsTransaction(context)
