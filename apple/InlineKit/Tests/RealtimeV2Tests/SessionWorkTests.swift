import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Queued transactions in a session")
struct SessionWorkTests {
  private func sent(_ server: TestServer) async -> [String] {
    await server.calls.compactMap { call in
      if case let .sendMessage(input) = call.input { input.message } else { nil }
    }
  }

  @Test("is saved before the server sees it, and removed after its result is stored")
  func savesAround() async throws {
    let persistence = TestPersistence()
    try await TestRealtime.run(TestRealtime(.v3, persistence: persistence)) { test in
      let transaction = TestTransaction("one")
      try await test.realtime.send(transaction)
      #expect(await transaction.log.events == ["optimistic", "applied"])
      #expect(await eventually { await persistence.log == ["saved", "sent", "deleted"] })
    }
  }

  @Test("one lane goes in order, and others do not wait for it")
  func lanes() async throws {
    let gate = Gate()
    let test = TestRealtime(.v3) { call in
      if case let .sendMessage(input) = call.input, input.message == "a1" { await gate.pass() }
      return nil
    }
    try await TestRealtime.run(test) { test in
      for (name, lane) in [("a1", 1), ("a2", 1), ("a3", 1), ("b1", 2)] {
        await test.realtime.sendQueued(TestTransaction(name, lane: lane))
      }
      #expect(await eventually { await sent(test.server) == ["a1", "b1"] })
      await gate.open()
      #expect(await eventually { await sent(test.server) == ["a1", "b1", "a2", "a3"] })
    }
  }

  @Test("goes out when the connection is there")
  func waitsForConnection() async throws {
    try await TestRealtime.run(TestRealtime(isReachable: false), online: false) { test in
      let transaction = TestTransaction("one")
      let send = Task { try await test.realtime.send(transaction) }
      #expect(await eventually { await transaction.log.events == ["optimistic"] })
      await test.server.setReachable(true)
      await test.device(.routeChanged)
      _ = try await send.value
      #expect(await sent(test.server) == ["one"])
    }
  }

  @Test("lost on the way, only work that may be repeated is", arguments: [true, false])
  func lostOnTheWay(replays: Bool) async throws {
    let first = Gate()
    let test = TestRealtime(.v3) { call in
      guard call.method == .sendMessage, await first.arrivals == 0 else { return nil }
      await first.open()
      await first.pass()
      return .nothing
    }
    try await TestRealtime.run(test) { test in
      let transaction = TestTransaction("one", replays: replays)
      let send = Task { try await test.realtime.send(transaction) }
      #expect(await eventually { await test.server.count(of: .sendMessage) == 1 })
      await test.server.drop()
      if replays {
        _ = try await send.value
        #expect(await transaction.log.events == ["optimistic", "applied"])
      } else {
        await #expect(throws: TransactionError.self) { _ = try await send.value }
        #expect(await transaction.log.events == ["optimistic", "unknown"])
      }
      #expect(await test.server.count(of: .sendMessage) == (replays ? 2 : 1))
    }
  }

  @Test("the last launch's work goes first; what may have run is not sent again")
  func restores() async throws {
    let old = TransactionWrapper(id: .generate(), date: Date(timeIntervalSinceNow: -20), transaction: TestTransaction("old", lane: 1))
    let maybe = TransactionWrapper(
      id: .generate(), date: Date(timeIntervalSinceNow: -30),
      transaction: TestTransaction("maybe", lane: 1), dispatchPhase: .mayHaveExecuted
    )
    let persistence = TestPersistence([old, maybe])
    let test = TestRealtime(persistence: persistence)
    await test.realtime.sendQueued(TestTransaction("new", lane: 1))
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await sent(test.server) == ["old", "new"] })
      #expect(await (maybe.transaction as? TestTransaction)?.log.events == ["unknown"])
      #expect(await eventually { await persistence.saved.isEmpty })
    }
  }

  @Test("the process ending keeps saved work, signing out does not")
  func endings() async throws {
    for signsOut in [true, false] {
      let persistence = TestPersistence()
      let transaction = TestTransaction("one")
      let test = TestRealtime(persistence: persistence, isReachable: false)
      try await TestRealtime.run(test, online: false) { test in
        await test.realtime.sendQueued(transaction)
        if signsOut { await test.realtime.loggedOut() }
      }
      #expect(await persistence.saved.count == (signsOut ? 0 : 1))
      #expect(await transaction.log.events == (signsOut ? ["optimistic", "cancelled"] : ["optimistic"]))
    }
  }

  @Test("unsent work can be cancelled")
  func cancels() async throws {
    try await TestRealtime.run(TestRealtime(isReachable: false), online: false) { test in
      let (one, two) = (TestTransaction("one"), TestTransaction("two"))
      await test.realtime.sendQueued(one)
      let send = Task { try await test.realtime.send(two) }
      #expect(await eventually { await test.realtime.hasTransaction { name($0) == "two" } })
      await test.realtime.cancelTransaction { name($0) == "one" }
      #expect(await eventually { await one.log.events == ["optimistic", "cancelled"] })
      send.cancel()
      await #expect(throws: CancellationError.self) { _ = try await send.value }
      #expect(await eventually { await two.log.events == ["optimistic", "cancelled"] })
      #expect(await !test.realtime.hasTransaction { _ in true })
    }
  }

  private func name(_ record: TransactionWrapper) -> String? {
    (record.transaction as? TestTransaction)?.context.name
  }

  @Test("waits for what it depends on")
  func blockers() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      var transaction = TestTransaction("reply", lane: 1)
      transaction.blockers = [.chatCreated(chatId: 5)]
      await test.realtime.sendQueued(transaction)
      await test.realtime.sendQueued(TestTransaction("other", lane: 2))
      #expect(await eventually { await sent(test.server) == ["other"] })
      await test.realtime.satisfyTransactionBlockers([.chatCreated(chatId: 5)])
      #expect(await eventually { await sent(test.server) == ["other", "reply"] })
    }
  }
}
