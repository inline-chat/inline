import { RpcError_Code } from "@inline-chat/protocol/core"
import { ProtocolClientError } from "./client/protocol-client"
import { TransactionFailure } from "./transactions/transaction-errors"

/**
 * The server's answer about a chat or space the account cannot reach. It is
 * the same for one it was removed from, one it was never in and one that is
 * gone. Asking again gives the same answer until the account is added.
 */
export const isRefused = (error: unknown): boolean => {
  if (!(error instanceof ProtocolClientError) && !(error instanceof TransactionFailure)) return false
  switch (error.errorCode) {
    case RpcError_Code.PEER_ID_INVALID:
    case RpcError_Code.CHAT_ID_INVALID:
    case RpcError_Code.SPACE_ID_INVALID:
      return true
    default:
      return false
  }
}
