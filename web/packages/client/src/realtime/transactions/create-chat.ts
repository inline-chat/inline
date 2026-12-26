import type { CreateChatInput, InputChatParticipant, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import {
  parseInlineId,
  type ChatID,
  type SpaceID,
} from "@inline/ids"
import type { AuthStore } from "../../auth"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { upsertChat, upsertDialog } from "./mappers"
import { claimReservedChatId, insertPendingThread, refusePendingThread } from "./pending-thread"
import {
  Mutation,
  type Transaction,
  type TransactionKind,
} from "./transaction"
import { toBigInt } from "./helpers"

export type CreateChatContext = {
  title?: string
  placeholderTitle?: string
  spaceId?: SpaceID
  description?: string
  emoji?: string
  isPublic: boolean
  participants?: InputChatParticipant[]
  reservedChatId?: ChatID
  /** Set only inside the atomic outbox recipe before context is persisted. */
  reservationClaimed?: boolean
}

export class CreateChatTransaction implements Transaction<CreateChatContext> {
  readonly method = Method.CREATE_CHAT
  readonly kind: TransactionKind
  readonly persistence?: {
    type: "create_chat"
    replayPolicy: "idempotent"
  }
  readonly context: CreateChatContext

  constructor(
    context: CreateChatContext,
    options: { restored?: boolean } = {},
  ) {
    this.context = options.restored
      ? context
      : { ...context, reservationClaimed: undefined }
    if (this.context.reservedChatId != null) {
      this.kind = Mutation({
        retryAfterTransportLoss: true,
        retryAfterAck: true,
      })
      this.persistence = {
        type: "create_chat",
        replayPolicy: "idempotent",
      }
    } else {
      this.kind = Mutation()
    }
  }

  input(context: CreateChatContext) {
    const title = context.title?.trim() || undefined
    const payload: CreateChatInput = {
      title,
      placeholderTitle: title ? undefined : context.placeholderTitle?.trim() || undefined,
      spaceId: toBigInt(context.spaceId),
      description: context.description,
      emoji: context.emoji,
      isPublic: context.isPublic,
      participants: context.participants ?? [],
      ...(context.reservedChatId != null
        ? { reservedChatId: toBigInt(context.reservedChatId) }
        : {}),
    }

    const input: RpcCall["input"] = { oneofKind: "createChat", createChat: payload }
    return input
  }

  prepare(db: Db) {
    const { reservedChatId, reservationClaimed } = this.context
    if (reservedChatId == null || reservationClaimed === true) return
    claimReservedChatId(db, reservedChatId)
    this.context.reservationClaimed = true
  }

  optimistic(db: Db, auth: AuthStore) {
    const { reservedChatId, spaceId, description, emoji, isPublic } = this.context
    if (reservedChatId == null) return
    const title = this.context.title?.trim() || undefined
    insertPendingThread(db, {
      id: reservedChatId,
      title: title ?? (this.context.placeholderTitle?.trim() || undefined),
      spaceId,
      description,
      emoji,
      isPublic,
      createdBy: auth.getState().currentUserId ?? undefined,
      untitled: title == null ? true : undefined,
    })
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "createChat") {
      throw new Error("invalid")
    }

    const { chat, dialog } = result.createChat
    if (
      !chat ||
      !dialog ||
      dialog.chatId !== chat.id ||
      dialog.peer?.type.oneofKind !== "chat" ||
      dialog.peer.type.chat.chatId !== chat.id
    ) {
      throw new Error("invalid")
    }

    const exactChatId = parseInlineId<"chat">(chat.id, {
      positive: true,
    })
    if (exactChatId == null) throw new Error("invalid")
    if (
      this.context.reservedChatId != null &&
      exactChatId !== this.context.reservedChatId
    ) {
      throw new Error("invalid")
    }

    upsertChat(db, chat)
    upsertDialog(db, dialog, chat, { asked })
    if (this.context.reservedChatId != null) {
      const stored = db.get(db.ref(DbObjectKind.Chat, exactChatId))
      if (!stored) throw new Error("invalid")
      db.replace({ ...stored, createState: undefined })
    }
  }

  failed(_error: unknown, db: Db) {
    const { reservedChatId, reservationClaimed } = this.context
    if (reservedChatId != null && reservationClaimed === true) refusePendingThread(db, reservedChatId)
  }
}

export const createChat = (context: CreateChatContext) => new CreateChatTransaction(context)
