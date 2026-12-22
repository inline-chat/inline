import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("The age of saved work")
struct RestoredWorkAgeTests {
  private func saved(_ transaction: TestTransaction, minutesAgo: Double) -> TransactionWrapper {
    TransactionWrapper(
      id: .generate(), date: Date(timeIntervalSinceNow: -minutesAgo * 60), transaction: transaction
    )
  }

  @Test("work that may be repeated is sent for a day, and other work for ten minutes")
  func ageLimits() async throws {
    let safe = (today: TestTransaction("safe, today", replays: true), old: TestTransaction("safe, old", replays: true))
    let once = (now: TestTransaction("once, now"), old: TestTransaction("once, old"))
    let persistence = TestPersistence([
      saved(safe.old, minutesAgo: 25 * 60),
      saved(safe.today, minutesAgo: 2 * 60),
      saved(once.old, minutesAgo: 2 * 60),
      saved(once.now, minutesAgo: 5),
    ])
    try await TestRealtime.run(TestRealtime(.v3, persistence: persistence)) { test in
      #expect(await eventually { await persistence.saved.isEmpty })
      let sent: [String] = await test.server.calls.compactMap { call in
        if case let .sendMessage(input) = call.input { input.message } else { nil }
      }
      #expect(Set(sent) == ["safe, today", "once, now"])
      #expect(sent.count == 2)
      #expect(await safe.today.log.events == ["applied"])
      #expect(await once.now.log.events == ["applied"])
      #expect(await safe.old.log.events == ["failed"])
      #expect(await once.old.log.events == ["failed"])
    }
  }
}
