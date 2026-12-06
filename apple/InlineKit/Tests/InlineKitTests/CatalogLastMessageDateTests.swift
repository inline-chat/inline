import Foundation
import GRDB
import Testing

@testable import InlineKit

/// The destination catalog reads each chat's last message date. A join there let stale planner statistics flip the
/// plan to a scan of every message (770–840 ms on a 1,280-chat phone); the per-chat lookup can't flip.
@Suite("Catalog last message dates")
struct CatalogLastMessageDateTests {
  private static let chatCount = 400

  @Test("Lookup uses the message key even when statistics were taken while message was nearly empty")
  func lookupSurvivesStaleStatistics() throws {
    let db = try makeDatabaseWithStaleStatistics()
    let ids = Array(1 ... Int64(Self.chatCount))
    let plan = try db.read { db in
      try Row.fetchAll(
        db,
        sql: "EXPLAIN QUERY PLAN " + ChatDestinationCatalogSnapshotQuery.lastMessageDateSQL(count: ids.count),
        arguments: StatementArguments(ids)
      ).map { $0["detail"] as String }
    }
    let joinPlan = try db.read { db in
      let placeholders = Array(repeating: "?", count: ids.count).joined(separator: ", ")
      return try Row.fetchAll(
        db,
        sql: """
        EXPLAIN QUERY PLAN SELECT chat.id, message.date FROM chat
        JOIN message ON message.chatId = chat.id AND message.messageId = chat.lastMsgId
        WHERE chat.id IN (\(placeholders))
        """,
        arguments: StatementArguments(ids)
      ).map { $0["detail"] as String }
    }
    // The fixture reproduces the phone: with these statistics the join scans every message.
    #expect(joinPlan.contains { $0.hasPrefix("SCAN message") }, "\(joinPlan)")
    #expect(!plan.contains { $0.hasPrefix("SCAN message") }, "\(plan)")
    #expect(plan.contains { $0.hasPrefix("SEARCH message USING") }, "\(plan)")
  }

  @Test("Lookup returns the same dates as the join, and skips chats without a last message")
  func lookupMatchesJoin() throws {
    let db = try makeDatabaseWithStaleStatistics()
    let ids = Array(1 ... Int64(Self.chatCount))
    let (lookup, join) = try db.read { db in
      let lookup = try Row.fetchAll(
        db,
        sql: ChatDestinationCatalogSnapshotQuery.lastMessageDateSQL(count: ids.count),
        arguments: StatementArguments(ids)
      ).reduce(into: [Int64: Date]()) { result, row in
        if let date: Date = row["messageDate"] { result[row["chatID"]] = date }
      }
      let placeholders = Array(repeating: "?", count: ids.count).joined(separator: ", ")
      let join = try Row.fetchAll(
        db,
        sql: """
        SELECT chat.id AS chatID, message.date AS messageDate FROM chat
        JOIN message ON message.chatId = chat.id AND message.messageId = chat.lastMsgId
        WHERE chat.id IN (\(placeholders))
        """,
        arguments: StatementArguments(ids)
      ).reduce(into: [Int64: Date]()) { result, row in result[row["chatID"]] = row["messageDate"] }
      return (lookup, join)
    }
    #expect(lookup == join)
    #expect(lookup.count == Self.chatCount - Self.chatCount / 10)
  }

  /// 400 chats analyzed while `message` held one row, then 30 messages per chat; every tenth chat has no last
  /// message. This is a phone whose statistics were written right after a login sync.
  private func makeDatabaseWithStaleStatistics() throws -> DatabaseQueue {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    let date = Date(timeIntervalSince1970: 1_000)
    try queue.write { db in
      try db.execute(sql: "INSERT INTO user (id, firstName, date) VALUES (1, 'Me', ?)", arguments: [date])
      for id in 1 ... Int64(Self.chatCount) {
        try db.execute(
          sql: "INSERT INTO chat (id, type, title, date) VALUES (?, 'thread', 'Chat', ?)",
          arguments: [id, date]
        )
      }
      try db.execute(
        sql: "INSERT INTO message (messageId, chatId, fromId, date, peerThreadId) VALUES (1, 1, 1, ?, 1)",
        arguments: [date]
      )
      try db.execute(sql: "ANALYZE")

      for chatId in 1 ... Int64(Self.chatCount) {
        let first: Int64 = chatId == 1 ? 2 : 1
        for messageId in first ... 30 {
          try db.execute(
            sql: "INSERT INTO message (messageId, chatId, fromId, date, peerThreadId) VALUES (?, ?, 1, ?, ?)",
            arguments: [messageId, chatId, date.addingTimeInterval(Double(chatId * 100 + messageId)), chatId]
          )
        }
        if chatId % 10 != 0 {
          try db.execute(sql: "UPDATE chat SET lastMsgId = 30 WHERE id = ?", arguments: [chatId])
        }
      }
    }
    return queue
  }
}
