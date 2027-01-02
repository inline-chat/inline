import Auth
import Foundation
import InlineProtocol
import RealtimeV2

/// The one Delete flow for sent messages, single or bulk, on both platforms: the same
/// confirmation copy, a server-first delete, and the same failure notice. Each platform
/// presents `confirmation(count:)` in its own alert.
public enum MessageDeletion {
  public struct Confirmation: Equatable, Sendable {
    public let title: String
    public let message: String
    public let confirmTitle: String
    public let cancelTitle: String
  }

  public static func confirmation(count: Int) -> Confirmation {
    let single = count <= 1
    return Confirmation(
      title: single ? String(localized: "Delete this message?") : String(localized: "Delete \(count) messages?"),
      message: single
        ? String(localized: "This message will be deleted for everyone in this chat. This cannot be undone.")
        : String(localized: "These messages will be deleted for everyone in this chat. This cannot be undone."),
      confirmTitle: String(localized: "Delete for Everyone"),
      cancelTitle: String(localized: "Cancel")
    )
  }

  /// Deletes sent messages on the server and removes them locally only once it acknowledges:
  /// the response carries the delete update. A rejected or failed delete leaves the rows where
  /// they were, so there is nothing to roll back. Throws the transaction's error.
  public static func delete(
    messageIds: [Int64],
    peerId: Peer,
    chatId: Int64,
    expectedAccount: AuthAccountMutationToken? = nil,
    realtime: RealtimeV2 = Api.realtime
  ) async throws {
    guard !messageIds.isEmpty else { return }
    do {
      try await realtime.send(
        DeleteMessageTransaction(messageIds: messageIds, peerId: peerId, chatId: chatId, deferLocalDeletion: true),
        expectedAccount: expectedAccount
      )
    } catch let TransactionError2.rpcError(rpc) where rpc.errorCode == .messageIDInvalid {
      // Gone already, maybe by this very delete, whose first answer got lost. Sync takes the rows.
    }
  }

  /// What to tell the person when `delete` throws.
  public static func failureMessage(for error: any Error, count: Int = 1, isGridTranscript: Bool = false) -> String {
    if case let .rpcError(rpc) = error as? TransactionError2, rpc.errorCode == .spaceAdminRequired {
      if isGridTranscript {
        return String(localized: "Only the person who started transcription or a space admin can delete this message.")
      }
      return count <= 1
        ? String(localized: "Only the author or a space admin can delete this message.")
        : String(localized: "Only the authors or a space admin can delete these messages.")
    }
    if case .commitOutcomeUnknownAfterReconnect = error as? TransactionError2 {
      return String(localized: "Could not confirm the deletion. Check again once you're back online.")
    }
    return count <= 1
      ? String(localized: "Could not delete the message. Please try again.")
      : String(localized: "Could not delete the messages. Please try again.")
  }
}
