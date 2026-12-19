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

  internal static func creationState(_ db: Database, chatId: Int64) throws -> TransactionBlockerState {
    guard let chat = try Chat.fetchOne(db, key: chatId) else { return .failed }
    return switch chat.createState {
      case nil: .satisfied
      case .pending: .blocked
      case .failed: .failed
    }
  }
}
