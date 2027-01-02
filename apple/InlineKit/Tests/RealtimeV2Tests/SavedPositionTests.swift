import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Reading where sync was")
struct SavedPositionTests {
  private let chat = BucketKey.chat(10)

  @Test("a read that fails is tried again, and nothing starts from an empty state meanwhile")
  func retriesReading() async throws {
    let store = TestStore.synced([chat: .at(2)])
    await store.setReadable(false)
    let test = TestRealtime(.v3, store: store, history: [chat: (1 ... 5).map { .message($0, in: 10) }])
    try await TestRealtime.run(test, online: false) { test in
      #expect(await eventually(within: .seconds(10)) { await test.store.refusedReads >= 2 })
      #expect(await test.realtime.session == nil)
      #expect(await test.server.starts == 0)

      await test.store.setReadable(true)
      #expect(await test.isOnline())
      #expect(await eventually { await test.store.cursors[chat]?.seq == 5 })
      #expect(await test.store.appliedMessages() == [3, 4, 5])
      #expect(await test.store.repairs.isEmpty)
      #expect(await test.server.count(of: .getChats) == 0)
    }
  }
}
