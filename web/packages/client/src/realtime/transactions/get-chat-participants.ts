import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { ChatID } from "@inline/ids"
import type { Db } from "../../database"
import { changedSince } from "../updates/account-context"
import { applyChatRoster, markRosterIncomplete, putUserGroup } from "../updates/membership"
import { upsertUser } from "./mappers"
import { Query, type Transaction } from "./transaction"

export type GetChatParticipantsContext = { chatId: ChatID }

/**
 * `GET_CHAT_PARTICIPANTS`: the chat's direct and group grants, with their
 * users and groups. It replaces the stored roster and marks it complete. The
 * list does not say how old it is, so one that somebody joined or left while
 * it was on its way is read again (`readFresh`), or not complete.
 */
export class GetChatParticipantsTransaction
  implements Transaction<GetChatParticipantsContext>
{
  readonly method = Method.GET_CHAT_PARTICIPANTS
  readonly kind = Query()
  stale = false

  constructor(
    readonly context: GetChatParticipantsContext,
    private readonly acceptStale = false,
  ) {}

  input(context: GetChatParticipantsContext): RpcCall["input"] {
    return {
      oneofKind: "getChatParticipants",
      getChatParticipants: { chatId: BigInt(context.chatId) },
    }
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "getChatParticipants") {
      throw new Error("invalid")
    }
    const { participants, users, groupParticipants, groups } =
      result.getChatParticipants
    const { chatId } = this.context
    const overtaken = changedSince(db, `people:${chatId}`, asked)
    this.stale = overtaken && !this.acceptStale
    db.batch(() => {
      for (const user of users) upsertUser(db, user)
      for (const group of groups) putUserGroup(db, group)
      if (this.stale) return
      applyChatRoster(db, chatId, participants, groupParticipants)
      if (overtaken) markRosterIncomplete(db, chatId)
    })
  }
}

export const getChatParticipants = (context: GetChatParticipantsContext) =>
  new GetChatParticipantsTransaction(context)
