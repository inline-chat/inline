import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { SpaceID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { applySpaceRoster, spaceBucketId } from "../updates/membership"
import { upsertUser } from "./mappers"
import { Query, type Transaction } from "./transaction"

export type GetSpaceMembersContext = { spaceId: SpaceID }

/**
 * `GET_SPACE_MEMBERS`: the space's whole roster, covering the space bucket
 * through the result's `seq`. It replaces the stored roster; member events
 * at or below that sequence are then already applied. One that sync is past
 * would undo a change for good: it is read again (`readFresh`), or not
 * complete.
 */
export class GetSpaceMembersTransaction
  implements Transaction<GetSpaceMembersContext>
{
  readonly method = Method.GET_SPACE_MEMBERS
  readonly kind = Query()
  stale = false

  constructor(
    readonly context: GetSpaceMembersContext,
    private readonly acceptStale = false,
  ) {}

  input(context: GetSpaceMembersContext): RpcCall["input"] {
    return {
      oneofKind: "getSpaceMembers",
      getSpaceMembers: { spaceId: BigInt(context.spaceId) },
    }
  }

  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "getSpaceMembers") {
      throw new Error("invalid")
    }
    const { members, users, seq } = result.getSpaceMembers
    const { spaceId } = this.context
    const cursor = db.get(db.ref(DbObjectKind.SyncBucketState, spaceBucketId(spaceId)))
    const overtaken = seq != null && cursor != null && seq < cursor.seq
    this.stale = overtaken && !this.acceptStale
    db.batch(() => {
      for (const user of users) upsertUser(db, user)
      if (!this.stale) applySpaceRoster(db, spaceId, members, seq, !overtaken)
    })
  }
}

export const getSpaceMembers = (context: GetSpaceMembersContext) =>
  new GetSpaceMembersTransaction(context)
