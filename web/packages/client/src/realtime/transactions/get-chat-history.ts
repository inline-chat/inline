import type { GetChatHistoryInput, InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import {
  GetChatHistoryMode,
  Method,
  Peer,
} from "@inline-chat/protocol/core"
import type { ChatID, MessageID } from "@inline/ids"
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
import { lostSince, readFresh } from "./asked"
import { chatIdForPeer } from "./dialog-for-peer"
import { applyPageAcks } from "../updates/message-ack-update"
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
  /** The row at the end of the window an older or newer page was asked for. */
  private besideRow: MessageKey | undefined
  /** The chat's newest known message when the request was made. */
  private knownMaxId: bigint | undefined
  /** The page was read before a change this device already holds: nothing of it was stored. */
  stale = false

  constructor(
    context: GetChatHistoryContext,
    private readonly acceptStale = false,
    /** Asked again for this one: it is for the place the window was at then. */
    private readonly before?: GetChatHistoryTransaction,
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
    this.messageWindowIntents = this.before?.messageWindowIntents ?? db.captureResidentMessageWindowIntents()
    const chatId = chatIdForPeer(db, this.context.peerId)
    this.knownMaxId =
      chatId == null
        ? undefined
        : db.newestKnownMessage(chatId)
    const { mode } = this.context
    const edge = mode === GetChatHistoryMode.HISTORY_MODE_OLDER ? "oldest" : mode === GetChatHistoryMode.HISTORY_MODE_NEWER ? "newest" : undefined
    this.besideRow = this.before?.besideRow ?? (chatId && edge && db.messageWindowEdge(chatId, edge))
  }

  /**
   * Store the page's rows and admit the history it proves, in the commit the
   * transaction runs in: rows and coverage commit or roll back together
   * (invariant 5). A page that does not match its request stores its rows
   * but certifies nothing.
   */
  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "getChatHistory") {
      throw new Error("invalid")
    }

    this.stale = lostSince(db, this.context.peerId, asked) || (!this.acceptStale && this.isBehind(db, result.getChatHistory.seq))
    if (this.stale) return

    db.batch(() => {
      for (const message of result.getChatHistory.messages) {
        upsertMessage(db, message)
      }
      const chatId = chatIdForPeer(db, this.context.peerId)
      if (chatId == null) return
      const returned = result.getChatHistory.messages
      if (returned.some((message) => String(message.chatId) !== chatId)) {
        return
      }
      applyPageAcks(db, chatId, result.getChatHistory)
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
      // The window went elsewhere meanwhile (a jump, a trim): next to the rows it has now, these would leave a hole.
      if (this.besideRow && !db.fullChatWindows.contains(chatId, this.besideRow)) continue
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

/** Read a page and store it. A message this device has a newer copy of stays (`upsertMessage`). */
export const queryChatHistory = (
  realtime: { query(transaction: Transaction): Promise<RpcResult["result"] | undefined> },
  context: GetChatHistoryContext,
) => {
  let page: GetChatHistoryTransaction | undefined
  return readFresh(
    (last) => (page = new GetChatHistoryTransaction(context, last, page)),
    (read) => realtime.query(read),
  )
}

export { GetChatHistoryMode }
