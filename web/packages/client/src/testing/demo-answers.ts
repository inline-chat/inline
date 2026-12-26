import { RpcError_Code, type Update } from "@inline-chat/protocol/core"
import type { RpcOutcome } from "./server-model"

/** How the demo's handlers refuse a call. */
export const fail = (code: RpcError_Code, message: string): RpcOutcome => ({ error: { code, message } })
export const badRequest = (what: string) => fail(RpcError_Code.BAD_REQUEST, what)

/** Updates as the server puts them in an answer that carries no place in the journal. */
export const unsequenced = (updates: Update[]): Update[] =>
  updates.map((update) => {
    const copy = { ...update }
    delete copy.seq
    delete copy.date
    return copy
  })
