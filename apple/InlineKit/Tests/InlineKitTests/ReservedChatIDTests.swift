import Foundation
import GRDB
@testable import InlineKit
import Testing

@Suite("Reserved chat ids")
struct ReservedChatIDTests {
  private let now = Date(timeIntervalSince1970: 1_000_000)

  private func database(hoursLeft: [Int64: Double]) throws -> DatabaseQueue {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      for (id, hours) in hoursLeft {
        try ReservedChatID(chatId: id, expiresAt: now.addingTimeInterval(hours * 3600)).insert(db)
      }
    }
    return queue
  }

  @Test("ids in their last day don't count as stock but can still be used")
  func nearExpiry() throws {
    let queue = try database(hoursLeft: [1: 12])
    try queue.write { (db: Database) throws in
      #expect(try ReservedChatID.freshCount(db, now: now) == 0)
      #expect(try ReservedChatID.take(db) == 1)
      #expect(try ReservedChatID.take(db) == nil)
    }
  }

  @Test("the id that expires last is taken first")
  func longestLivedFirst() throws {
    let queue = try database(hoursLeft: [1: 12, 2: 160, 3: 100])
    try queue.write { (db: Database) throws in
      #expect(try ReservedChatID.freshCount(db, now: now) == 2)
      #expect(try ReservedChatID.take(db) == 2)
      #expect(try ReservedChatID.take(db) == 3)
      #expect(try ReservedChatID.take(db) == 1)
    }
  }
}
