import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { ChatID } from "@inline/ids"
import type { Db } from "../../database"
import { deleteParticipant, deleteParticipantGroup, markRosterIncomplete } from "../updates/membership"
import type { ChatParticipantTarget } from "./add-chat-participant"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type RemoveChatParticipantContext = { chatId: ChatID } & ChatParticipantTarget

/**
 * `REMOVE_CHAT_PARTICIPANT` for one person or one user group. The target
 * state is "not a participant", so it is retried after a lost acknowledgement;
 * the server refuses a second removal ("not a participant"), which then
 * settles as a refusal although the person is gone. Not in the realtime
 * outbox's registry: the core host keeps it durable (`host/participants.ts`).
 *
 * Optimistic: the grant row goes. A refusal does not put it back (the server
 * may have removed it after all); it marks the chat's roster incomplete, so
 * the server's list is fetched where it is shown.
 */
export class RemoveChatParticipantTransaction implements Transaction<RemoveChatParticipantContext> {
  readonly method = Method.REMOVE_CHAT_PARTICIPANT
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })

  constructor(readonly context: RemoveChatParticipantContext) {}

  get lane() {
    return lanes.participant(this.context)
  }

  get recordedIn() {
    return this.context.chatId
  }

  input(context: RemoveChatParticipantContext): RpcCall["input"] {
    return {
      oneofKind: "removeChatParticipant",
      removeChatParticipant: {
        chatId: BigInt(context.chatId),
        ...(context.userId != null ? { userId: BigInt(context.userId) } : {}),
        ...(context.groupId != null ? { groupId: BigInt(context.groupId) } : {}),
      },
    }
  }

  optimistic(db: Db) {
    const { chatId, userId, groupId } = this.context
    if (userId != null) deleteParticipant(db, chatId, userId)
    else deleteParticipantGroup(db, chatId, groupId!)
  }

  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "removeChatParticipant") throw new Error("invalid")
    // Once more: a list read just before the removal may have come since. The
    // chat bucket's `participantDelete` follows through sync.
    this.optimistic(db)
  }

  failed(_error: unknown, db: Db) {
    markRosterIncomplete(db, this.context.chatId)
  }
}

export const removeChatParticipant = (context: RemoveChatParticipantContext) =>
  new RemoveChatParticipantTransaction(context)
