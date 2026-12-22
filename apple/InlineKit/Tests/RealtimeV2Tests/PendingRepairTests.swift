import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Rebuilding an account whose chats are behind")
struct PendingRepairTests {
  /// The snapshot says how new this chat is.
  private let known = BucketKey.chat(10)
  /// The snapshot does not say it for this one.
  private let unknown = BucketKey.chat(20)

  /// An account at 1 of 2, and two chats at 1 of 3. The account's second update is
  /// one that only a snapshot shows. No hint names the chats, so nothing but the
  /// repair catches them up.
  private func behind(chatsWaitAt gate: Gate? = nil) async -> TestRealtime {
    let store = TestStore.synced([.user: .at(1), known: .at(1), unknown: .at(1)])
    await store.setCatchUpTargets([known: 3, unknown: 0])
    let history: [BucketKey: [Update.OneOf_Update]] = [
      .user: Array(repeating: .updateUserSettings(.init()), count: 2),
      known: (1 ... 3).map { .message($0, in: 10) },
      unknown: (1 ... 3).map { .message($0, in: 20) },
    ]
    return TestRealtime(.v3, store: store, history: history) { call in
      switch call.input {
      case .getUpdatesState:
        return .result(.getUpdatesState(.with {
          $0.date = 1_800_000_100
          $0.seq = 2
          $0.updatesFound = false
        }))
      case let .getUpdates(input):
        guard BucketKey(input.bucket) == .user else {
          await gate?.pass()
          return nil
        }
        guard input.startSeq == 1 else { return nil }
        return .result(.getUpdates(.with {
          $0.seq = 2
          $0.date = 1_800_000_000
          $0.final = true
          $0.resultType = .empty
          $0.skippedSequences = [.with { $0.seq = 2; $0.reason = .snapshotRepairRequired }]
        }))
      case .getChats: return .result(.getChats(.init()))
      case .getMe: return .result(.getMe(.with { $0.user.id = 1 }))
      case .getUserSettings: return .result(.getUserSettings(.init()))
      default: return nil
      }
    }
  }

  @Test("the account moves on only after its chats caught up, whether or not the snapshot knew how far")
  func waitsForChats() async throws {
    let gate = Gate()
    try await TestRealtime.run(behind(chatsWaitAt: gate)) { test in
      #expect(await eventually { await gate.arrivals == 2 })
      #expect(await test.store.repairs == ["user, pending"])
      #expect(await test.store.finalizations.isEmpty)
      #expect(await test.store.cursors[.user]?.seq == 1)

      await gate.open()
      #expect(await eventually { await test.store.cursors[.user]?.seq == 2 })
      #expect(await test.store.repairs == ["user, pending", "user"])
      #expect(await test.store.cursors[known]?.seq == 3)
      #expect(await test.store.cursors[unknown]?.seq == 3)

      let finalizations = await test.store.finalizations
      #expect(finalizations.count == 1)
      let resolved = try #require(finalizations.first)
      #expect(resolved[known]?.state.seq == 3)
      #expect(resolved[known]?.authoritative == false)
      #expect(resolved[unknown]?.state.seq == 3)
      #expect(resolved[unknown]?.authoritative == true)
    }
  }

  @Test("an account that could not be moved on is tried again, and its chats are not read twice")
  func retriesFinalization() async throws {
    let test = await behind()
    await test.store.failFinalizations(1)
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.finalizations.count == 1 })
      #expect(await test.store.cursors[.user]?.seq == 1)

      #expect(await eventually(within: .seconds(10)) { await test.store.cursors[.user]?.seq == 2 })
      #expect(await test.store.repairs == ["user, pending", "user, pending", "user"])
      #expect(await test.store.finalizations.count == 2)
      #expect(await test.store.appliedMessages().sorted() == [2, 2, 3, 3])
    }
  }
}
