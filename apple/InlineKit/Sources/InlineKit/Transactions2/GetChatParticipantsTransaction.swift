import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

public struct GetChatParticipantsTransaction: Transaction2 {
  // Private
  private var log = Log.scoped("Transactions/GetChatParticipants")

  // Properties
  public var method: InlineProtocol.Method = .getChatParticipants
  public var context: Context
  public var type: TransactionKindType = .query()
  public var reconnectReplayPolicy: TransactionReconnectPolicy? { .replaySafe }

  public struct Context: Sendable, Codable {
    let chatID: Int64
    /// Who a recheck found here when it was sent; groups are negative.
    var known: Set<Int64>?
  }

  public init(chatID: Int64) {
    context = Context(chatID: chatID)
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .getChatParticipants(.with { $0.chatID = context.chatID })
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  // MARK: - Transaction Methods

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .getChatParticipants(response) = result else {
      throw TransactionExecutionError.invalid
    }

    log.trace("getChatParticipants result: \(response)")

    do {
      try await AppDatabase.shared.dbWriter.write { db in
        // Someone else was added or removed meanwhile, which the answer may not have.
        if isRecheck, try Self.known(db, chatID: context.chatID) != context.known {
          throw TransactionExecutionError.staleHistory
        }
        try Self.apply(response, chatID: context.chatID, in: db)
      }
      log.trace("getChatParticipants saved")
    } catch TransactionExecutionError.staleHistory {
      throw .staleHistory
    } catch {
      log.error("Failed to save chat participants", error: error)
      throw TransactionExecutionError.invalid
    }
  }

  static func apply(
    _ response: InlineProtocol.GetChatParticipantsResult,
    chatID: Int64,
    in db: Database
  ) throws {
    try ChatParticipant.filter(Column("chatId") == chatID).deleteAll(db)
    try ChatParticipantGroup.filter(ChatParticipantGroup.Columns.chatId == chatID).deleteAll(db)

    for user in response.users {
      _ = try User.save(db, user: user)
    }

    for participant in response.participants {
      try ChatParticipant.save(db, from: participant, chatId: chatID)
    }

    for group in response.groups {
      try UserGroup.save(db, from: group)
    }

    for participant in response.groupParticipants {
      try ChatParticipantGroup.save(db, from: participant, chatId: chatID)
    }
    try Chat
      .filter(Chat.Columns.id == chatID)
      .updateAll(db, [Chat.Columns.participantRosterComplete.set(to: true)])
  }
}

extension GetChatParticipantsTransaction {
  private var isRecheck: Bool {
    if case .mutation = type { true } else { false }
  }

  public func preparingForDispatch() async throws(TransactionExecutionError) -> any Transaction2 {
    guard isRecheck else { return self }
    do {
      var prepared = self
      prepared.context.known = try await AppDatabase.shared.dbWriter.read { db in
        try Self.known(db, chatID: context.chatID)
      }
      return prepared
    } catch { throw .invalid }
  }

  private static func known(_ db: Database, chatID: Int64) throws -> Set<Int64> {
    let users = try ChatParticipant.filter(ChatParticipant.Columns.chatId == chatID).fetchAll(db).map(\.userId)
    let groups = try ChatParticipantGroup
      .filter(ChatParticipantGroup.Columns.chatId == chatID).fetchAll(db).map { -$0.groupId }
    return Set(users + groups)
  }

  var asRecheck: Self {
    var transaction = self
    transaction.type = .mutation()
    return transaction
  }

  /// The same as for a chat, for who is in it.
  static func recheck(chatID: Int64) async {
    await Api.realtime.sendQueued(GetChatParticipantsTransaction(chatID: chatID).asRecheck)
  }
}

// MARK: - Helper

public extension Transaction2 where Self == GetChatParticipantsTransaction {
  static func getChatParticipants(chatID: Int64) -> GetChatParticipantsTransaction {
    GetChatParticipantsTransaction(chatID: chatID)
  }
}
