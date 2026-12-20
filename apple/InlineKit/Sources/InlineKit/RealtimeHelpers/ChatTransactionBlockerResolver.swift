import Foundation
import GRDB
import RealtimeV2

public struct ChatTransactionBlockerResolver: TransactionBlockerResolver {
  private let database: AppDatabase?

  public init() { database = nil }
  init(database: AppDatabase) { self.database = database }

  public func state(for blocker: TransactionBlocker) async -> TransactionBlockerState {
    switch blocker {
      case let .chatCreated(chatId):
        do {
          return try await (database ?? AppDatabase.shared).reader.read { db in
            try Chat.creationState(db, chatId: chatId)
          }
        } catch {
          return .blocked
        }
    }
  }
}

public extension Chat {
  /// Waits while the chat's creation is pending. False when it failed or the chat is gone.
  static func waitUntilCreated(chatId: Int64, in database: AppDatabase) async throws -> Bool {
    let states = ValueObservation
      .tracking(regions: [Chat.filter(key: chatId)]) { db in try creationState(db, chatId: chatId) }
      .removeDuplicates()
      .values(in: database.reader)
    for try await state in states where state != .blocked {
      return state == .satisfied
    }
    return false
  }

  /// Where an outgoing message goes once its thread exists. When another thread replaced that one,
  /// the message was moved in the write that removed it, so its row names the thread to send to.
  static func sendDestination(
    of messageId: Int64, from peerId: Peer, in database: AppDatabase
  ) async throws -> Peer {
    var peerId = peerId
    while case let .thread(chatId) = peerId,
          try await !waitUntilCreated(chatId: chatId, in: database),
          let moved = try await database.reader.read({ db in
            try Message.unsentPeer(db, messageId: messageId, movedFrom: chatId)
          })
    {
      peerId = moved
    }
    return peerId
  }

  internal static func creationState(_ db: Database, chatId: Int64) throws -> TransactionBlockerState {
    guard let chat = try Chat.fetchOne(db, key: chatId) else { return .failed }
    return switch chat.createState {
      case nil: .satisfied
      case .pending: .blocked
      case .failed: .failed
    }
  }
}

extension Message {
  /// The thread that a message still being sent was moved to, or nil if it wasn't moved.
  static func unsentPeer(_ db: Database, messageId: Int64, movedFrom chatId: Int64) throws -> Peer? {
    try Message
      .filter(Columns.messageId == messageId && Columns.chatId != chatId)
      .filter(Columns.out == true && Columns.status == MessageSendingStatus.sending.rawValue)
      .fetchOne(db)?
      .peerId
  }

  /// An outgoing message by its temporary id, which is random, in the chat it is in now: its
  /// thread may have been replaced by another since the caller last saw it.
  static func pending(_ db: Database, temporaryId: Int64) throws -> Message? {
    guard temporaryId < 0 else { return nil }
    return try Message.filter(Columns.messageId == temporaryId).fetchOne(db)
  }

  /// Deletes an outgoing message wherever it is now. Returns what was deleted.
  @discardableResult
  static func deletePending(_ db: Database, temporaryId: Int64) throws -> Message? {
    guard let message = try pending(db, temporaryId: temporaryId) else { return nil }
    try deleteMessages(db, messageIds: [temporaryId], chatId: message.chatId)
    return message
  }
}
