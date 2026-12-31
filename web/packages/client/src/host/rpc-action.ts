import type { Method, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import type { ChatID } from "@inline/ids"
import type { Db } from "../database"
import { Mutation, Query, type Transaction } from "../realtime/transactions/transaction"

/**
 * One RPC whose result is applied in the commit that settles it. Transient:
 * the realtime client refuses it offline and never replays it. The context
 * names the chat it is about, so that one still being made is made first.
 */
export class RpcActionTransaction implements Transaction<{ readonly chatId?: ChatID }> {
  readonly kind = Mutation({ transient: true })
  constructor(
    readonly method: Method,
    private readonly rpcInput: RpcCall["input"],
    private readonly applyResult: (result: RpcResult["result"] | undefined, db: Db, asked?: number) => void = () => undefined,
    readonly context: { readonly chatId?: ChatID } = {},
  ) {}
  input(): RpcCall["input"] {
    return this.rpcInput
  }
  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    this.applyResult(result, db, asked)
  }
}

/** A read the server answers without side effects (an invite link). */
export class RpcQueryTransaction extends RpcActionTransaction {
  override readonly kind = Query()
}
