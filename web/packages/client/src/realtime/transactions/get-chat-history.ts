import type { GetChatHistoryInput, InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import {
  GetChatHistoryMode,
  Method,
  Peer,
} from "@inline-chat/protocol/core"
import { chatId as makeChatId, type ChatID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import {
  DbObjectKind,
  messageKey,
  type MessageKey,
} from "../../database/models"
import {
  provenRanges,
  type HistoryPageRequest,
} from "../../database/history-coverage"
import { syncBucketId } from "../sync/sync-types"
import { dialogForPeer } from "./dialog-for-peer"
import { messageModel, upsertMessage } from "./mappers"
import { Query, type Transaction } from "./transaction"
import { toBigInt } from "./helpers"

export type GetChatHistoryContext = {
  peerId?: InputPeer
  limit?: number
  mode?: GetChatHistoryMode
  beforeId?: MessageID
  afterId?: MessageID
  anchorId?: MessageID
  beforeLimit?: number
  afterLimit?: number
  includeAnchor?: boolean
}

export class GetChatHistoryTransaction implements Transaction<GetChatHistoryContext> {
  readonly method = Method.GET_CHAT_HISTORY
  readonly kind = Query()
  readonly context: GetChatHistoryContext
  private messageWindowIntents = new Map<ChatID, number>()
  /** The chat's newest known message when the request was made. */
  private knownMaxId: MessageID | undefined
  /** The page was read before a change this device already holds: nothing of it was stored. */
  stale = false

  constructor(
    context: GetChatHistoryContext,
    private readonly acceptStale = false,
  ) {
    this.context = context
  }

  input(context: GetChatHistoryContext) {
    const payload: GetChatHistoryInput = {
      peerId: context.peerId,
      limit: context.limit,
      mode: context.mode,
      beforeId: toBigInt(context.beforeId),
      afterId: toBigInt(context.afterId),
      anchorId: toBigInt(context.anchorId),
      beforeLimit: context.beforeLimit,
      afterLimit: context.afterLimit,
      includeAnchor: context.includeAnchor,
    }

    const input: RpcCall["input"] = { oneofKind: "getChatHistory", getChatHistory: payload }
    return input
  }

  beforeExecute(db: Db) {
    this.messageWindowIntents = db.captureResidentMessageWindowIntents()
    const chatId = this.chatId(db)
    this.knownMaxId =
      chatId == null
        ? undefined
        : db.get(db.ref(DbObjectKind.Chat, chatId))?.lastMsgId
  }

  /**
   * Store the page's rows and admit the history it proves, in the commit the
   * transaction runs in: rows and coverage commit or roll back together
   * (invariant 5). A page that does not match its request stores its rows
   * but certifies nothing.
   */
  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "getChatHistory") {
      throw new Error("invalid")
    }

    this.stale = !this.acceptStale && this.isBehind(db, result.getChatHistory.seq)
    if (this.stale) return

    db.batch(() => {
      for (const message of result.getChatHistory.messages) {
        upsertMessage(db, message)
      }
      const chatId = this.chatId(db)
      if (chatId == null) return
      const returned = result.getChatHistory.messages
      if (returned.some((message) => String(message.chatId) !== chatId)) {
        return
      }
      const ranges = provenRanges(
        this.pageRequest(),
        returned.map((message) => message.id),
      )
      if (!ranges) return
      db.admitHistoryPage(
        chatId,
        ranges,
        returned.map((message) => messageModel(message).messageId),
        this.knownMaxId,
      )
    })
  }

  /** The server read the page at this chat sequence, and sync stored a later one since. */
  private isBehind(db: Db, seq: bigint | undefined) {
    const peer = this.context.peerId?.type
    if (seq == null || (peer?.oneofKind !== "chat" && peer?.oneofKind !== "user")) return false
    const bucket = syncBucketId({ kind: "chat", peer: Peer.create({ type: peer }) })
    const cursor = db.get(db.ref(DbObjectKind.SyncBucketState, bucket))
    return cursor != null && Number(seq) < cursor.seq
  }

  private chatId(db: Db): ChatID | undefined {
    const peer = this.context.peerId
    if (!peer) return undefined
    if (peer.type.oneofKind === "chat") {
      return makeChatId(peer.type.chat.chatId)
    }
    return dialogForPeer(db, peer)?.chatId
  }

  private pageRequest(): HistoryPageRequest {
    const context = this.context
    const mode =
      context.mode === GetChatHistoryMode.HISTORY_MODE_OLDER
        ? "older"
        : context.mode === GetChatHistoryMode.HISTORY_MODE_NEWER
          ? "newer"
          : context.mode === GetChatHistoryMode.HISTORY_MODE_AROUND
            ? "around"
            : "latest"
    return {
      mode,
      ...(context.limit != null ? { limit: context.limit } : {}),
      ...(context.beforeId != null ? { beforeId: BigInt(context.beforeId) } : {}),
      ...(context.afterId != null ? { afterId: BigInt(context.afterId) } : {}),
      ...(context.anchorId != null ? { anchorId: BigInt(context.anchorId) } : {}),
      ...(context.beforeLimit != null ? { beforeLimit: context.beforeLimit } : {}),
      ...(context.afterLimit != null ? { afterLimit: context.afterLimit } : {}),
      ...(context.includeAnchor != null
        ? { includeAnchor: context.includeAnchor }
        : {}),
    }
  }

  afterCommit(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "getChatHistory" || this.stale) return
    const keysByChat = new Map<ChatID, MessageKey[]>()
    for (const message of result.getChatHistory.messages) {
      const model = messageModel(message)
      const keys = keysByChat.get(model.chatId) ?? []
      keys.push(model.id)
      keysByChat.set(model.chatId, keys)
    }

    for (const [chatId, keys] of keysByChat) {
      const intentVersion = this.messageWindowIntents.get(chatId)
      if (intentVersion == null) continue
      if (
        this.context.mode == null ||
        this.context.mode ===
          GetChatHistoryMode.HISTORY_MODE_LATEST
      ) {
        db.replaceResidentMessageWindowWithLatest(
          chatId,
          keys,
          intentVersion,
        )
        continue
      }
      if (
        this.context.mode ===
        GetChatHistoryMode.HISTORY_MODE_AROUND
      ) {
        db.replaceResidentMessageWindow(
          chatId,
          keys,
          false,
          intentVersion,
        )
        db.settleResidentMessageWindow(chatId)
        continue
      }
      db.extendResidentMessageWindow(
        chatId,
        keys,
        intentVersion,
      )
      const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
      if (
        chat?.lastMsgId != null &&
        keys.includes(messageKey(chatId, chat.lastMsgId))
      ) {
        db.setResidentMessageWindowAtLatest(
          chatId,
          intentVersion,
        )
      }
    }
  }
}

export const getChatHistory = (context: GetChatHistoryContext) => new GetChatHistoryTransaction(context)

/** Reads of one page before it is taken as it is, as InlineKit's `fetchPageWithFreshAdmission` does. */
const PAGE_READS = 3

/**
 * Read a page and store it. A change can overtake its answer, which would
 * then undo the change for good (sync is past it): the page is read again. In
 * a chat that keeps changing the last read is stored; a message this device
 * has a newer copy of stays (`upsertMessage`).
 */
export const queryChatHistory = async (
  realtime: { query(transaction: Transaction): Promise<RpcResult["result"] | undefined> },
  context: GetChatHistoryContext,
) => {
  for (let read = 1; ; read += 1) {
    const page = new GetChatHistoryTransaction(context, read === PAGE_READS)
    const result = await realtime.query(page)
    if (!page.stale) return result
  }
}

export { GetChatHistoryMode }
