import { DialogFollowMode, Method, type CreateSubthreadInput, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import { chatId, protocolId, type ChatID, type MessageID, type UserID } from "@inline/ids"
import type { AuthStore } from "../../auth"
import type { Db } from "../../database"
import { DbObjectKind, messageKey, type MessageKey } from "../../database/models"
import { getDialogId, upsertChat, upsertDialog, upsertMessage } from "./mappers"
import { claimReservedChatId, insertPendingThread, refusePendingThread } from "./pending-thread"
import { Mutation, type Transaction, type TransactionKind } from "./transaction"

export type CreateSubthreadContext = {
  parentChatId: ChatID
  parentMessageId?: MessageID
  title?: string
  description?: string
  emoji?: string
  participants?: readonly UserID[]
  /** It opens here under this ID, before the server has made it. */
  reservedChatId?: ChatID
  /** Set only inside the atomic outbox recipe before context is persisted. */
  reservationClaimed?: boolean
}

/** What the server names a thread nobody named: after its message (`buildDefaultReplyThreadTitle`). */
const titleAfter = (text: string | undefined) => {
  const line = (text ?? "").replaceAll("\0", "\uFFFD").trim().replace(/\s+/g, " ")
  return Array.from(line).slice(0, 60).join("").trim() || "Message"
}

/**
 * A thread under a message, or a plain one inside a chat.
 *
 * The server keeps one thread per message and gives that one whoever asks, so
 * asking again is safe. When somebody else started it first, it is under
 * another ID than the one reserved here (`movedBy`).
 */
export class CreateSubthreadTransaction implements Transaction<CreateSubthreadContext> {
  readonly method = Method.CREATE_SUBTHREAD
  readonly kind: TransactionKind
  readonly persistence?: { type: "create_subthread"; replayPolicy: "idempotent" }
  readonly context: CreateSubthreadContext

  constructor(context: CreateSubthreadContext, options: { restored?: boolean } = {}) {
    const participants = context.participants ?? []
    if (
      BigInt(context.parentChatId) <= 0n ||
      (context.parentMessageId != null && BigInt(context.parentMessageId) <= 0n) ||
      participants.length > 100 ||
      participants.some((id) => BigInt(id) <= 0n) ||
      (context.title?.length ?? 0) > 1_024 ||
      (context.description?.length ?? 0) > 10_000 ||
      (context.emoji?.length ?? 0) > 64
    ) {
      throw new TypeError("Invalid Inline subthread request")
    }
    this.context = {
      ...context,
      participants: [...participants],
      ...(options.restored ? {} : { reservationClaimed: undefined }),
    }
    this.kind =
      context.parentMessageId == null
        ? Mutation({ transient: true })
        : Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })
    if (context.reservedChatId != null) this.persistence = { type: "create_subthread", replayPolicy: "idempotent" }
  }

  /** The message it is about: it leads to the thread. */
  get reads(): readonly MessageKey[] {
    const { parentChatId, parentMessageId } = this.context
    return parentMessageId == null ? [] : [messageKey(parentChatId, parentMessageId)]
  }

  input(context: CreateSubthreadContext) {
    const payload: CreateSubthreadInput = {
      parentChatId: protocolId(context.parentChatId),
      parentMessageId: context.parentMessageId == null ? undefined : protocolId(context.parentMessageId),
      title: context.title?.trim() || undefined,
      description: context.description?.trim() || undefined,
      emoji: context.emoji?.trim() || undefined,
      participants: (context.participants ?? []).map((userId) => ({ userId: protocolId(userId) })),
      ...(context.reservedChatId != null ? { reservedChatId: protocolId(context.reservedChatId) } : {}),
    }
    const input: RpcCall["input"] = { oneofKind: "createSubthread", createSubthread: payload }
    return input
  }

  prepare(db: Db) {
    const { reservedChatId, reservationClaimed } = this.context
    if (reservedChatId == null || reservationClaimed === true) return
    claimReservedChatId(db, reservedChatId)
    this.context.reservationClaimed = true
  }

  optimistic(db: Db, auth: AuthStore) {
    const { reservedChatId, parentChatId, parentMessageId, description, emoji } = this.context
    if (reservedChatId == null) return
    const parent = db.get(db.ref(DbObjectKind.Chat, parentChatId))
    const title = this.context.title?.trim()
    insertPendingThread(
      db,
      {
        id: reservedChatId,
        title: title || titleAfter(this.message(db)?.message),
        untitled: title ? undefined : true,
        description,
        emoji,
        spaceId: parent?.spaceId,
        isPublic: parent?.isPublic,
        parentChatId,
        parentMessageId,
        createdBy: auth.getState().currentUserId ?? undefined,
      },
      // The message leads to it, not a list. Its maker follows it.
      { chatListHidden: true, followMode: DialogFollowMode.FOLLOWING },
    )
    this.lead(db, undefined, reservedChatId)
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    const id = this.createdChatId(result)
    const { chat, dialog, anchorMessage } = (result as Extract<RpcResult["result"], { oneofKind: "createSubthread" }>).createSubthread
    upsertChat(db, chat!)
    if (dialog) upsertDialog(db, dialog, chat, { asked })
    if (anchorMessage) upsertMessage(db, anchorMessage)
    const { reservedChatId } = this.context
    if (reservedChatId == null) return
    const stored = db.get(db.ref(DbObjectKind.Chat, id))
    if (stored?.createState) db.replace({ ...stored, createState: undefined })
    if (id !== reservedChatId) this.lead(db, reservedChatId, id)
  }

  failed(_error: unknown, db: Db) {
    const { reservedChatId, reservationClaimed } = this.context
    if (reservedChatId == null || reservationClaimed !== true) return
    this.lead(db, reservedChatId, undefined)
    if (!refusePendingThread(db, reservedChatId)) return
    // Its message leads to it no more: the sidebar does, for what was written in it.
    const dialog = db.get(db.ref(DbObjectKind.Dialog, getDialogId({ peerThreadId: reservedChatId })))
    if (dialog) db.replace({ ...dialog, open: true, chatListHidden: undefined })
  }

  createdChatId(result: RpcResult["result"] | undefined): ChatID {
    if (result?.oneofKind !== "createSubthread" || !result.createSubthread.chat) throw new Error("invalid")
    return chatId(result.createSubthread.chat.id)
  }

  /** The answer names another thread than the one made here. */
  movedBy(result: RpcResult["result"] | undefined): { readonly from: ChatID; readonly to: ChatID } | undefined {
    const { reservedChatId: from } = this.context
    const to = this.createdChatId(result)
    return from == null || from === to ? undefined : { from, to }
  }

  private message(db: Db) {
    const [key] = this.reads
    return key && db.get(db.ref(DbObjectKind.Message, key))
  }

  /** The message that led to `from` (undefined: to no thread) leads to `to`. */
  private lead(db: Db, from: ChatID | undefined, to: ChatID | undefined) {
    const message = this.message(db)
    if (!message || message.subthread) return
    if ((message.replies && chatId(message.replies.chatId)) !== from) return
    const replies = to === undefined ? undefined : { chatId: protocolId(to), replyCount: 0, hasUnread: false, recentReplierUserIds: [] }
    db.replace({ ...message, replies })
  }
}

export const createSubthread = (context: CreateSubthreadContext) => new CreateSubthreadTransaction(context)
