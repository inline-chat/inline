import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

public struct AddChatParticipantTransaction: Transaction2 {
  // Private
  private var log = Log.scoped("Transactions/AddChatParticipant")

  // Properties
  public var method: InlineProtocol.Method = .addChatParticipant
  public var context: Context
  public var type: TransactionKindType = .mutation()

  public struct Context: Sendable, Codable {
    let chatID: Int64
    let userID: Int64?
    let groupID: Int64?
  }

  public init(chatID: Int64, userID: Int64? = nil, groupID: Int64? = nil) {
    if chatID == 0 {
      log.error("chat ID is zero")
    }

    context = Context(chatID: chatID, userID: userID, groupID: groupID)
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .addChatParticipant(.with {
      $0.chatID = context.chatID
      if let userID = context.userID {
        $0.userID = userID
      }
      if let groupID = context.groupID {
        $0.groupID = groupID
      }
    })
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  /// A thread that is still being created: the server would refuse this as "not found".
  public var blockers: [TransactionBlocker] {
    [.chatCreated(chatId: context.chatID)]
  }

  // MARK: - Transaction Methods

  public func optimistic() async throws(TransactionExecutionError) {
    // Optimistic update: Add participant to UI
    // Note: This would require more UI integration to show the participant immediately
    log.trace("Adding chat participant optimistically")
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .addChatParticipant(response) = result else {
      throw TransactionExecutionError.invalid
    }

    log.trace("addChatParticipant result: \(response)")

    do {
      try await AppDatabase.shared.dbWriter.write { db in
        for user in response.users {
          _ = try User.save(db, user: user)
        }

        if response.hasParticipant {
          try ChatParticipant.save(db, from: response.participant, chatId: context.chatID)
        }

        if response.hasGroup {
          try UserGroup.save(db, from: response.group)
        }

        if response.hasGroupParticipant {
          try ChatParticipantGroup.save(db, from: response.groupParticipant, chatId: context.chatID)
        }
      }
      log.trace("addChatParticipant saved")
    } catch {
      log.error("Failed to save added chat participant", error: error)
      throw TransactionExecutionError.invalid
    }
  }

  public func failed(error: TransactionError2) async {
    log.error("AddChatParticipant transaction failed", error: error)
  }

  public func cancelled() async {
    log.trace("AddChatParticipant transaction cancelled")
  }
}

// MARK: - Helper

public extension Transaction2 where Self == AddChatParticipantTransaction {
  static func addChatParticipant(chatID: Int64, userID: Int64) -> AddChatParticipantTransaction {
    AddChatParticipantTransaction(chatID: chatID, userID: userID)
  }

  static func addChatParticipant(chatID: Int64, groupID: Int64) -> AddChatParticipantTransaction {
    AddChatParticipantTransaction(chatID: chatID, groupID: groupID)
  }
}
