export type TransactionError =
  | { kind: "rpc-error"; code?: number; message?: string; errorCode?: number }
  | { kind: "timeout" }
  | { kind: "invalid" }
  | { kind: "not-connected" }
  | { kind: "ambiguous-result" }
  | { kind: "dependency-failed" }
  | { kind: "stopped" }

export class TransactionFailure extends Error {
  readonly kind: TransactionError["kind"]
  readonly code?: number
  /** For `rpc-error`: the server's `RpcError.Code` and its message, kept out of `message`. */
  readonly errorCode?: number
  readonly rpcMessage?: string

  constructor(error: TransactionError, options?: ErrorOptions) {
    super(error.kind, options)
    this.name = `TransactionFailure:${error.kind}`
    this.kind = error.kind
    this.code = "code" in error ? error.code : undefined
    if (error.kind === "rpc-error") {
      this.errorCode = error.errorCode
      this.rpcMessage = error.message
    }
  }
}

export const TransactionErrors = {
  rpcError: (code?: number, message?: string, errorCode?: number): TransactionError => ({
    kind: "rpc-error",
    code,
    message,
    ...(errorCode !== undefined ? { errorCode } : {}),
  }),
  timeout: (): TransactionError => ({ kind: "timeout" }),
  invalid: (): TransactionError => ({ kind: "invalid" }),
  notConnected: (): TransactionError => ({ kind: "not-connected" }),
  ambiguousResult: (): TransactionError => ({ kind: "ambiguous-result" }),
  dependencyFailed: (): TransactionError => ({
    kind: "dependency-failed",
  }),
  stopped: (): TransactionError => ({ kind: "stopped" }),
}
