import { Method, type RpcCall, type RpcResult, type SearchMessagesGlobalResult } from "@inline-chat/protocol/core"
import { Query, type Transaction } from "./transaction"

export type SearchMessagesGlobalContext = { query: string; limit: number; cursor?: string }

/** `SEARCH_MESSAGES_GLOBAL`: messages of every chat of the account, archived ones too. Read only: nothing is stored. */
export class SearchMessagesGlobalTransaction implements Transaction<SearchMessagesGlobalContext> {
  readonly method = Method.SEARCH_MESSAGES_GLOBAL
  readonly kind = Query()
  result: SearchMessagesGlobalResult | undefined

  constructor(readonly context: SearchMessagesGlobalContext) {}

  input({ query, limit, cursor }: SearchMessagesGlobalContext): RpcCall["input"] {
    return {
      oneofKind: "searchMessagesGlobal",
      searchMessagesGlobal: { query, limit, includeArchived: true, ...(cursor ? { cursor } : {}) },
    }
  }

  apply(result: RpcResult["result"] | undefined) {
    if (!result || result.oneofKind !== "searchMessagesGlobal") throw new Error("invalid")
    this.result = result.searchMessagesGlobal
  }
}

export const searchMessagesGlobal = (context: SearchMessagesGlobalContext) => new SearchMessagesGlobalTransaction(context)
