import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { SpaceID } from "@inline/ids"
import type { Db } from "../../database"
import { changedSince } from "../updates/account-context"
import { applySpaceGroups } from "../updates/membership"
import { upsertUser } from "./mappers"
import { Query, type Transaction } from "./transaction"

export type GetUserGroupsContext = { spaceId: SpaceID }

/**
 * `GET_USER_GROUPS`: the space's groups as the server lists them for this
 * account. The list does not say how old it is, so one that a group was made,
 * changed or deleted after is read again (`readFresh`).
 */
export class GetUserGroupsTransaction implements Transaction<GetUserGroupsContext> {
  readonly method = Method.GET_USER_GROUPS
  readonly kind = Query()
  stale = false

  constructor(
    readonly context: GetUserGroupsContext,
    private readonly acceptStale = false,
  ) {}

  input(context: GetUserGroupsContext): RpcCall["input"] {
    return { oneofKind: "getUserGroups", getUserGroups: { spaceId: BigInt(context.spaceId) } }
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "getUserGroups") throw new Error("invalid")
    const { groups, users } = result.getUserGroups
    const { spaceId } = this.context
    this.stale = changedSince(db, `groups:${spaceId}`, asked) && !this.acceptStale
    db.batch(() => {
      for (const user of users) upsertUser(db, user)
      if (!this.stale) applySpaceGroups(db, spaceId, groups)
    })
  }
}
