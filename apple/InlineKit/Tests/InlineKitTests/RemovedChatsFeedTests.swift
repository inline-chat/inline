import Foundation
import GRDB
@testable import InlineKit
import Testing

@Suite("Removed chats feed")
struct RemovedChatsFeedTests {
  private final class Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var batches: [[Int64]] = []

    var received: [[Int64]] {
      lock.withLock { batches }
    }

    func record(_ ids: [Int64]) {
      lock.withLock { batches.append(ids) }
    }
  }

  private static let date = Date(timeIntervalSince1970: 1)

  private static func makeDatabase() throws -> (AppDatabase, Recorder) {
    let database = AppDatabase.empty()
    let recorder = Recorder()
    try database.dbWriter.write { db in
      try Space(id: 1, name: "Space", date: date).insert(db)
      try Chat(id: 10, date: date, type: .thread, title: "In space", spaceId: 1).insert(db)
      try Chat(id: 11, date: date, type: .thread, title: "Also in space", spaceId: 1).insert(db)
      try Chat(id: 20, date: date, type: .thread, title: "Home", spaceId: nil).insert(db)
    }
    database.removedChats.setHandler { recorder.record($0) }
    return (database, recorder)
  }

  @Test("a committed chat delete reports the chat")
  func committedDelete() throws {
    let (database, recorder) = try Self.makeDatabase()

    try database.dbWriter.write { db in
      try deleteLocalChatData(db, chatId: 20)
    }

    #expect(recorder.received == [[20]])
  }

  @Test("a space removal reports every chat its cascade deleted")
  func cascadeDelete() throws {
    let (database, recorder) = try Self.makeDatabase()

    try database.dbWriter.write { db in
      _ = try Space.deleteOne(db, key: 1)
    }

    #expect(recorder.received == [[10, 11]])
  }

  @Test("a chat deleted and inserted again in one transaction is not reported")
  func reinsertedChat() throws {
    let (database, recorder) = try Self.makeDatabase()

    try database.dbWriter.write { db in
      _ = try Chat.deleteOne(db, key: 20)
      try Chat(id: 20, date: Self.date, type: .thread, title: "Home", spaceId: nil).insert(db)
    }

    #expect(recorder.received.isEmpty)
  }

  @Test("rolled back deletes and plain updates are not reported")
  func rollbackAndUpdate() throws {
    let (database, recorder) = try Self.makeDatabase()

    try database.dbWriter.writeWithoutTransaction { db in
      try db.inTransaction {
        _ = try Chat.deleteOne(db, key: 20)
        return .rollback
      }
    }
    try database.dbWriter.write { db in
      try Chat
        .filter(Chat.Columns.id == 20)
        .updateAll(db, [Chat.Columns.title.set(to: "Renamed")])
    }

    #expect(recorder.received.isEmpty)
  }

  @Test("nothing is reported without a handler")
  func noHandler() throws {
    let (database, recorder) = try Self.makeDatabase()
    database.removedChats.setHandler(nil)

    try database.dbWriter.write { db in
      _ = try Chat.deleteOne(db, key: 20)
    }

    #expect(recorder.received.isEmpty)
  }
}
