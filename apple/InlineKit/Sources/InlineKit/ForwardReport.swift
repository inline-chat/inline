import Foundation
import RealtimeV2

/// What forwarding to one or more chats came to, and what to tell the person when some of it didn't work.
public struct ForwardReport: Sendable {
  private var arrivedCount = 0
  private var failedCount = 0
  private var mayHaveArrived = false

  public init() {}

  public mutating func arrived() {
    arrivedCount += 1
  }

  public mutating func failed(_ error: any Error) {
    failedCount += 1
    mayHaveArrived = mayHaveArrived || !Self.nothingWasSent(after: error)
  }

  /// Nil when every chat took it.
  public var problem: String? {
    guard failedCount > 0 else { return nil }
    if mayHaveArrived {
      return String(localized: "Could not confirm forwarding. Messages may already have arrived. Check before retrying.")
    }
    return arrivedCount == 0
      ? String(localized: "Failed to send")
      : String(localized: "Forwarded to \(arrivedCount) of \(arrivedCount + failedCount) chats")
  }

  /// The server refuses before it stores the first copy. Once it has stored one, it answers "internal error".
  private static func nothingWasSent(after error: any Error) -> Bool {
    switch error as? TransactionError2 {
      case let .rpcError(rpc):
        switch rpc.errorCode {
          case .internalError, .unknown, .UNRECOGNIZED: false
          default: true
        }
      case .timeout, .persistenceFailed, .rejectedBeforeExecution, .dependencyFailed:
        true
      case .invalid, .historyUnavailable, .commitOutcomeUnknownAfterReconnect, nil:
        false
    }
  }
}
