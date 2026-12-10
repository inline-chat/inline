import Combine
import Foundation
import GRDB
import Testing

@testable import InlineKit

@Suite("Throttled observation")
@MainActor
struct ThrottledObservationTests {
  @Test("First value is synchronous; a burst of commits costs a leading and a trailing fetch and ends on the latest")
  func burstCoalesces() async throws {
    let (db, fetches) = try makeDatabase()
    var values: [Int] = []
    let cancellable = ThrottledObservation
      .publisher(in: db, regions: [Table("item")], interval: .seconds(1), immediate: true) { db in
        fetches.add()
        return try Int.fetchOne(db, sql: "SELECT value FROM item WHERE id = 1") ?? -1
      }
      .sink(receiveCompletion: { _ in }, receiveValue: { values.append($0) })
    defer { cancellable.cancel() }
    #expect(values == [0])

    // The install's catch-up fetch (unchanged, so it delivers nothing), then a quiet window.
    #expect(await waitUntil { fetches.count == 2 })
    try await Task.sleep(for: .milliseconds(1_100))
    #expect(values == [0])
    let before = fetches.count

    // Twenty commits well inside one 1 s window: the first fetches at once, the rest trail into at most one more.
    try burst(db, count: 20)
    #expect(await waitUntil { values.last == 20 })
    try await Task.sleep(for: .milliseconds(300))
    #expect(values.last == 20)
    #expect((1 ... 2).contains(fetches.count - before), "fetches: \(fetches.count - before)")
  }

  @Test("Changes outside the region don't fetch, and a cancelled observation delivers nothing")
  func loneChangeAndUnrelatedTable() async throws {
    let (db, fetches) = try makeDatabase()
    var values: [Int] = []
    let cancellable = ThrottledObservation
      .publisher(in: db, regions: [Table("item")], interval: .seconds(5), immediate: true) { db in
        fetches.add()
        return try Int.fetchOne(db, sql: "SELECT value FROM item WHERE id = 1") ?? -1
      }
      .sink(receiveCompletion: { _ in }, receiveValue: { values.append($0) })
    defer { cancellable.cancel() }
    // The install's catch-up fetch runs at once (the observation was quiet).
    #expect(await waitUntil { fetches.count == 2 })

    try await db.write { db in try db.execute(sql: "INSERT INTO other (id) VALUES (1)") }
    try await Task.sleep(for: .milliseconds(100))
    #expect(fetches.count == 2)

    // Within the 5 s window of the catch-up fetch, so this one trails; cancel before it runs and nothing arrives.
    try await db.write { db in try db.execute(sql: "UPDATE item SET value = 7 WHERE id = 1") }
    cancellable.cancel()
    try await Task.sleep(for: .milliseconds(100))
    #expect(values == [0])
  }

  @Test("Without immediate, the first value arrives on the main queue")
  func asyncFirstValue() async throws {
    let (db, _) = try makeDatabase()
    var values: [Int] = []
    let cancellable = ThrottledObservation
      .publisher(in: db, regions: [Table("item")], immediate: false) { db in
        try Int.fetchOne(db, sql: "SELECT value FROM item WHERE id = 1") ?? -1
      }
      .sink(receiveCompletion: { _ in }, receiveValue: { values.append($0) })
    defer { cancellable.cancel() }
    #expect(values.isEmpty)
    #expect(await waitUntil { values == [0] })
  }

  private nonisolated func burst(_ db: DatabaseQueue, count: Int) throws {
    for value in 1 ... count {
      try db.write { db in try db.execute(sql: "UPDATE item SET value = ? WHERE id = 1", arguments: [value]) }
    }
  }

  private func makeDatabase() throws -> (DatabaseQueue, FetchCount) {
    let db = try DatabaseQueue()
    try db.write { db in
      try db.execute(sql: """
        CREATE TABLE item (id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
        CREATE TABLE other (id INTEGER PRIMARY KEY);
        INSERT INTO item (id, value) VALUES (1, 0);
        """)
    }
    return (db, FetchCount())
  }

  private func waitUntil(timeout: Duration = .seconds(3), _ condition: () -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
      if ContinuousClock.now >= deadline { return false }
      try? await Task.sleep(for: .milliseconds(10))
    }
    return true
  }
}

private final class FetchCount: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0
  var count: Int { lock.withLock { value } }
  func add() { lock.withLock { value += 1 } }
}
