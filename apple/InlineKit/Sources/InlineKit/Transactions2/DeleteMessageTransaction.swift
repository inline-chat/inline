import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

public struct DeleteMessageTransaction: Transaction2 {
  public var method: InlineProtocol.Method = .deleteMessages
  public var context: Context
  public var type: TransactionKindType = .mutation()

  public struct Context: Sendable, Codable {
    public var messageIds: [Int64]
    public var peerId: Peer
    public var chatId: Int64
    /// Optional so transactions persisted before this option continue to decode.
    public var deferLocalDeletion: Bool?
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  private var log = Log.scoped("Transactions/DeleteMessage")

  public init(messageIds: [Int64], peerId: Peer, chatId: Int64, deferLocalDeletion: Bool = false) {
    context = Context(
      messageIds: messageIds, peerId: peerId, chatId: chatId,
      deferLocalDeletion: deferLocalDeletion ? true : nil
    )
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .deleteMessages(.with {
      $0.peerID = context.peerId.toInputPeer()
      $0.messageIds = context.messageIds
    })
  }

  // Computed
  public var messageIds: [Int64] { context.messageIds }
  public var peerId: Peer { context.peerId }
  public var chatId: Int64 { context.chatId }

  public var executionKey: TransactionExecutionKey? {
    .chatMutation(chatID: context.chatId)
  }

  /// Message IDs are never used again, so a second delete finds nothing to do.
  public var reconnectReplayPolicy: TransactionReconnectPolicy? { .replayIfLost }

  // Methods
  public func optimistic() async {
    guard context.deferLocalDeletion != true else { return }
    log.debug("Optimistic delete message \(messageIds) \(peerId) \(chatId)")
    do {
      try await AppDatabase.shared.dbWriter.write { db in
        _ = try Message.deleteMessages(db, messageIds: messageIds, chatId: chatId)
      }

      Task(priority: .userInitiated) { @MainActor in
        MessagesPublisher.shared.messagesDeleted(messageIds: messageIds, peer: peerId)
      }
    } catch {
      log.error("Failed to delete message", error: error)
    }
  }

  public func failed(error: TransactionError2) async {
    // Someone else deleted it, or this did, and its answer got lost.
    if case let .rpcError(rpc) = error, rpc.errorCode == .messageIDInvalid {
      log.debug("Message was already deleted \(messageIds) \(chatId)")
      return
    }
    log.error("Failed to delete message", error: error)
    await GetMessagesTransaction.recheck(messageIds, in: peerId)
  }

  public func commitOutcomeUnknown() async {
    await GetMessagesTransaction.recheck(messageIds, in: peerId)
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(
    TransactionExecutionError
  ) {
    guard case let .deleteMessages(response) = result else {
      throw TransactionExecutionError.invalid
    }

    await Api.realtime.applyUpdates(response.updates)
  }
}

// Helper

public extension Transaction2 where Self == DeleteMessageTransaction {
  static func deleteMessages(messageIds: [Int64], peerId: Peer, chatId: Int64) -> DeleteMessageTransaction {
    DeleteMessageTransaction(messageIds: messageIds, peerId: peerId, chatId: chatId)
  }
}
