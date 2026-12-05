import Foundation
import GRDB
import Testing

@testable import InlineKit

@Suite("Planner statistics refresh")
struct PlannerStatisticsTests {
  /// The migrations analyze an empty file on a new install; after a refresh, the statistics of the index that chat
  /// open reads by count the messages that arrived since.
  @Test func refreshAnalyzesTablesThatGrew() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    let before = try await queue.read { try Self.indexRows($0, "message_peerThread_date_idx") }
    #expect((before ?? 0) == 0)

    try await queue.write { db in
      try db.execute(sql: "INSERT INTO user (id, firstName, date) VALUES (1, 'Me', ?)", arguments: [Date()])
      for chatId in Int64(1) ... 20 {
        try db.execute(
          sql: "INSERT INTO chat (id, type, title, date) VALUES (?, 'thread', 'Chat', ?)",
          arguments: [chatId, Date()]
        )
        for messageId in Int64(1) ... 100 {
          try db.execute(
            sql: """
            INSERT INTO message (messageId, chatId, fromId, date, text, peerThreadId)
            VALUES (?, ?, 1, ?, 'hello', ?)
            """,
            arguments: [messageId, chatId, Date(timeIntervalSince1970: TimeInterval(messageId)), chatId]
          )
        }
      }
    }

    await AppDatabase.refreshPlannerStatistics(queue)
    let after = try await queue.read { try Self.indexRows($0, "message_peerThread_date_idx") }
    #expect((after ?? 0) > 0)
  }

  /// The row count `sqlite_stat1` holds for an index, if it has statistics.
  private static func indexRows(_ db: Database, _ index: String) throws -> Int? {
    try String.fetchOne(db, sql: "SELECT stat FROM sqlite_stat1 WHERE idx = ?", arguments: [index])
      .flatMap { $0.split(separator: " ").first.flatMap { Int($0) } }
  }
}
