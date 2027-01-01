import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

/// Sets or turns off a chat's auto-delete period. Turning it on or shortening it also clears what
/// is already older than the period; those updates come back in the result.
public struct SetChatAutoDeleteTransaction: Transaction2 {
  private var log = Log.scoped("Transactions/SetChatAutoDelete")

  public var method: InlineProtocol.Method = .setChatAutoDelete
  public var context: Context
  public var type: TransactionKindType = .mutation()

  public struct Context: Sendable, Codable {
    public var peerId: Peer
    public var chatId: Int64
    /// Seconds; 0 turns it off.
    public var period: Int32
    /// The local value before the optimistic write, restored if it is never sent.
    public var previousPeriod: Int?
  }

  public init(peerId: Peer, chatId: Int64, period: Int32, previousPeriod: Int?) {
    context = Context(peerId: peerId, chatId: chatId, period: period, previousPeriod: previousPeriod)
  }

  public var executionKey: TransactionExecutionKey? {
    .peerMutation(context.peerId)
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .setChatAutoDelete(.with {
      $0.peerID = context.peerId.toInputPeer()
      $0.period = context.period
    })
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  public func optimistic() async {
    await write(Chat.autoDeletePeriod(context.period))
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .setChatAutoDelete(response) = result else {
      throw TransactionExecutionError.invalid
    }

    await Api.realtime.applyUpdates(response.updates)
  }

  public func failed(error: TransactionError2) async {
    log.error("SetChatAutoDelete transaction failed", error: error)
    await GetChatTransaction.recheck(context.peerId)
  }

  public func commitOutcomeUnknown() async {
    await GetChatTransaction.recheck(context.peerId)
  }

  public func cancelled() async {
    await write(context.previousPeriod)
  }

  private func write(_ period: Int?) async {
    do {
      try await AppDatabase.shared.dbWriter.write { db in
        try Chat
          .filter(Chat.Columns.id == context.chatId)
          .updateAll(db, Chat.Columns.autoDeletePeriod.set(to: period))
      }
    } catch {
      log.error("Failed to write chat auto-delete period", error: error)
    }
  }
}

public extension Transaction2 where Self == SetChatAutoDeleteTransaction {
  static func setChatAutoDelete(
    peerId: Peer,
    chatId: Int64,
    period: Int32,
    previousPeriod: Int?
  ) -> SetChatAutoDeleteTransaction {
    SetChatAutoDeleteTransaction(peerId: peerId, chatId: chatId, period: period, previousPeriod: previousPeriod)
  }
}
