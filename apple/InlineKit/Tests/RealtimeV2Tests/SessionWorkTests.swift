import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Synchronization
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

  @Test("the last launch's work goes first; what may have run goes again only if that is safe")
  func restores() async throws {
    let old = TransactionWrapper(id: .generate(), date: Date(timeIntervalSinceNow: -20), transaction: TestTransaction("old", lane: 1))
    let maybe = TransactionWrapper(
      id: .generate(), date: Date(timeIntervalSinceNow: -30),
      transaction: TestTransaction("maybe", lane: 1), dispatchPhase: .mayHaveExecuted
    )
    let safe = TransactionWrapper(
      id: .generate(), date: Date(timeIntervalSinceNow: -40),
      transaction: TestTransaction("safe", lane: 1, replays: true), dispatchPhase: .mayHaveExecuted
    )
    let persistence = TestPersistence([old, maybe, safe])
    let test = TestRealtime(persistence: persistence)
    await test.realtime.sendQueued(TestTransaction("new", lane: 1))
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await sent(test.server) == ["safe", "old", "new"] })
      #expect(await (maybe.transaction as? TestTransaction)?.log.events == ["unknown"])
      #expect(await eventually { await persistence.saved.isEmpty })
    }
  }

  @Test("work that is never saved goes again after a lost connection, in order")
  func unsavedWork() async throws {
    let first = Gate()
    let persistence = TestPersistence()
    let test = TestRealtime(.v3, persistence: persistence) { call in
      guard call.method == .sendMessage, await first.arrivals == 0 else { return nil }
      await first.open()
      await first.pass()
      return .nothing
    }
    try await TestRealtime.run(test) { test in
      for name in ["older", "newer"] {
        var transaction = TestTransaction(name, lane: 1, replays: true)
        transaction.type = .mutation(MutationConfig(transient: true))
        await test.realtime.sendQueued(transaction)
      }
      #expect(await eventually { await sent(test.server) == ["older"] })
      await test.server.drop()
      #expect(await eventually { await sent(test.server) == ["older", "older", "newer"] })
      #expect(await persistence.log.isEmpty)
    }
  }

  @Test("work an older version saved, and this one never does, is deleted and not sent")
  func dropsWorkNoLongerSaved() async throws {
    func saved(_ name: String, transient: Bool) -> TransactionWrapper {
      var transaction = TestTransaction(name, lane: 1, replays: true)
      transaction.type = .mutation(MutationConfig(transient: transient))
      return TransactionWrapper(id: .generate(), date: Date(timeIntervalSinceNow: -20), transaction: transaction)
    }
    let registration = saved("previous phone", transient: true)
    let persistence = TestPersistence([registration, saved("kept", transient: false)])
    try await TestRealtime.run(TestRealtime(persistence: persistence)) { test in
      #expect(await eventually { await persistence.saved.isEmpty })
      #expect(await sent(test.server) == ["kept"])
      #expect(await (registration.transaction as? TestTransaction)?.log.events == [])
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

  @Test("a result on its way to the store gets there before the process ends")
  func quitsAfterStoring() async throws {
    let (persistence, gate) = (TestPersistence(), Gate())
    let test = TestRealtime(.v3, persistence: persistence)
    var transaction = TestTransaction("one")
    transaction.gate = gate
    try await TestRealtime.run(test) { [transaction] test in
      await test.realtime.sendQueued(transaction)
      #expect(await eventually { await gate.arrivals == 1 })
      let quit = Task { await test.realtime.prepareForTermination() }
      try await Task.sleep(for: .milliseconds(100))
      await gate.open()
      await quit.value
      #expect(await transaction.log.events == ["optimistic", "applied"])
      #expect(await persistence.saved.isEmpty)
    }
  }

  @Test("updates a result hands to sync are stored before its record goes")
  func storesUpdatesFirst() async throws {
    let (persistence, gate) = (TestPersistence(), Gate())
    let test = TestRealtime(.v3, persistence: persistence)
    var transaction = TestTransaction("one")
    transaction.store = { await test.realtime.applyUpdates([sentUpdate]) }
    try await TestRealtime.run(test) { [transaction] test in
      await test.store.hold(at: gate)
      await test.realtime.sendQueued(transaction)
      #expect(await eventually { await transaction.log.events == ["optimistic", "applied"] })
      #expect(await eventually { await gate.arrivals == 1 })
      try await Task.sleep(for: .milliseconds(50))
      #expect(await persistence.saved.count == 1)
      await gate.open()
      #expect(await eventually { await persistence.saved.isEmpty })
      #expect(await test.store.applied == [sentUpdate])
    }
  }

  @Test("updates too late for the store come again in the next launch")
  func quitsBeforeStoringUpdates() async throws {
    let (persistence, gate) = (TestPersistence(), Gate())
    let test = TestRealtime(.v3, persistence: persistence)
    var transaction = TestTransaction("one", replays: true)
    transaction.gate = gate
    transaction.store = { await test.realtime.applyUpdates([sentUpdate]) }
    try await TestRealtime.run(test) { [transaction] test in
      await test.realtime.sendQueued(transaction)
      #expect(await eventually { await gate.arrivals == 1 })
      let quit = Task { await test.realtime.prepareForTermination() }
      try await Task.sleep(for: .milliseconds(100))
      await gate.open()
      await quit.value
      #expect(await test.store.applied.isEmpty)
      #expect(await persistence.saved.count == 1)
    }
    try await TestRealtime.run(TestRealtime(.v3, persistence: persistence)) { test in
      #expect(await eventually { await sent(test.server) == ["one"] })
      #expect(await eventually { await persistence.saved.isEmpty })
    }
  }

  private let sentUpdate = Update.with { $0.updateMessageID = .with { $0.messageID = 5; $0.randomID = 7 } }

  @Test("what cannot be saved is refused, not shown as sent")
  func refusesUnsaved() async throws {
    let persistence = TestPersistence()
    try await TestRealtime.run(TestRealtime(.v3, persistence: persistence)) { test in
      await persistence.setFull(true)
      let transaction = TestTransaction("one")
      await #expect(throws: TransactionError.self) { try await test.realtime.send(transaction) }
      #expect(await transaction.log.events == ["optimistic", "cancelled"])
      #expect(await sent(test.server).isEmpty)
    }
  }

  @Test("work that asks for the session while it restarts does not hold it up")
  func restarts() async throws {
    let gate = Gate()
    let test = TestRealtime(.v3)
    try await TestRealtime.run(test) { test in
      let account = try test.auth.handle.beginAccountMutation()
      let work = Task {
        try await test.realtime.withUserInitiatedConnection(accountToken: account) { _ in
          await gate.pass()
          await test.realtime.applyUpdatesAndWait([])
          return try? await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init()))
        }
      }
      #expect(await eventually { await gate.arrivals == 1 })
      let restart = Task { await test.realtime.restartSession() }
      try await Task.sleep(for: .milliseconds(50))
      await gate.open()
      _ = await work.result
      await restart.value
      #expect(await test.isOnline())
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

  /// Others may have the message by now. Whoever cancels it needs the answer to
  /// know which one to delete.
  @Test("work whose answer got lost goes again until the server says what became of it, cancelled or not")
  func cancelledAfterLostAnswer() async throws {
    let isAnswering = Mutex(false)
    let test = TestRealtime(.v3) { call in
      guard call.method == .sendMessage else { return nil }
      return isAnswering.withLock { $0 } ? .result(nil) : .nothing
    }
    try await TestRealtime.run(test) { test in
      let (queued, awaited) = (TestTransaction("one", replays: true), TestTransaction("two", replays: true))
      await test.realtime.sendQueued(queued)
      let send = Task { try await test.realtime.send(awaited) }
      #expect(await eventually { await test.server.count(of: .sendMessage) == 2 })
      await test.server.setReachable(false)
      await test.server.drop()
      #expect(await test.isOffline())
      let new = TestTransaction("three")
      await test.realtime.sendQueued(new)
      await test.realtime.cancelTransaction { name($0) != "two" }
      send.cancel()
      await #expect(throws: CancellationError.self) { _ = try await send.value }
      #expect(await eventually { await new.log.events == ["optimistic", "cancelled"] })
      #expect(await queued.log.events == ["optimistic"])
      #expect(await awaited.log.events == ["optimistic"])
      isAnswering.withLock { $0 = true }
      await test.server.setReachable(true)
      // It may be trying in vain already: that try ends here.
      await test.device(.network(false))
      await test.device(.network(true))
      #expect(await eventually { await queued.log.events == ["optimistic", "applied"] })
      #expect(await eventually { await awaited.log.events == ["optimistic", "applied"] })
      #expect(await sent(test.server).sorted() == ["one", "one", "two", "two"])
      #expect(await !test.realtime.hasTransaction { _ in true })
    }
  }

  @Test("restored work that may have run goes again, even if what it depended on is gone")
  func restoredPastItsDependency() async throws {
    var blocked = TestTransaction("one", replays: true)
    blocked.blockers = [.chatCreated(chatId: 5)]
    let transaction = blocked
    let record = TransactionWrapper(
      id: .generate(), date: Date(), transaction: transaction, dispatchPhase: .mayHaveExecuted
    )
    let persistence = TestPersistence([record])
    let test = TestRealtime(.v3, persistence: persistence, blockerResolver: FailedChat())
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await transaction.log.events == ["applied"] })
      #expect(await sent(test.server) == ["one"])
      #expect(await eventually { await persistence.saved.isEmpty })
    }
  }

  @Test("work the server did not run is saved as such, and goes again")
  func neverRan() async throws {
    let (attempts, persistence) = (Gate(), TestPersistence())
    let test = TestRealtime(.v3, persistence: persistence) { call in
      guard call.method == .sendMessage else { return nil }
      await attempts.open()
      await attempts.pass()
      return await attempts.arrivals == 1 ? .rejected : .result(nil)
    }
    try await TestRealtime.run(test) { test in
      let transaction = TestTransaction("one")
      try await test.realtime.send(transaction)
      #expect(await transaction.log.events == ["optimistic", "applied"])
      #expect(await eventually { await persistence.log == ["saved", "sent", "saved", "sent", "deleted"] })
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

  /// A chat whose creation failed, and where its messages go instead.
  private actor FailedChat: TransactionBlockerResolver {
    private(set) var lookups = 0
    private var isReadable = false
    func setReadable() { isReadable = true }
    func state(for _: TransactionBlocker) -> TransactionBlockerState { .failed }
    func target() throws -> any Transaction {
      lookups += 1
      guard isReadable else { throw TestPersistence.Full() }
      return TestTransaction("reply, moved", lane: 1)
    }
  }

  @Test("stays in line while it cannot tell where its target moved")
  func redirects() async throws {
    let chat = FailedChat()
    try await TestRealtime.run(TestRealtime(.v3, blockerResolver: chat)) { test in
      var transaction = TestTransaction("reply", lane: 1)
      transaction.blockers = [.chatCreated(chatId: 5)]
      transaction.redirect = { try await chat.target() }
      await test.realtime.sendQueued(transaction)
      #expect(await eventually { await chat.lookups > 0 })
      #expect(await transaction.log.events == ["optimistic"])
      await chat.setReadable()
      await test.realtime.sendQueued(TestTransaction("other", lane: 2))
      #expect(await eventually { await Set(sent(test.server)) == ["other", "reply, moved"] })
    }
  }

  @Test("work that goes again only when lost lets the next go after a server failure")
  func failureEndsWhatRepeatsIfLost() async throws {
    let test = TestRealtime { call in
      call.sendMessage.message == "react" ? .error(.with { $0.code = 500; $0.errorCode = .internalError }) : .result(nil)
    }
    try await TestRealtime.run(test) { test in
      var react = TestTransaction("react", lane: 1)
      react.reconnectReplayPolicy = .replayIfLost
      await test.realtime.sendQueued(react)
      await test.realtime.sendQueued(TestTransaction("next", lane: 1))
      #expect(await eventually { await sent(test.server) == ["react", "next"] })
      #expect(await react.log.events == ["optimistic", "failed"])
    }
  }

  @Test("a read of a direct chat waits quietly for a change to that chat")
  func directChatReadWaits() async throws {
    let (gate, chat) = (Gate(), BucketKey.chat(peer: .with { $0.user.userID = 5 }))
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)])) { call in
      switch call.method {
      case .sendMessage:
        await gate.pass()
        return .result(nil)
      case .getChatHistory: return .result(.getChatHistory(.with { $0.seq = 0 }))
      default: return nil
      }
    }
    try await TestRealtime.run(test) { test in
      var send = TestTransaction("send")
      send.executionKey = .init(namespace: "chat-mutation", value: "thread:10")
      await test.realtime.sendQueued(send)
      #expect(await eventually { await gate.arrivals == 1 })
      var read = TestTransaction("read")
      read.method = .getChatHistory
      read.type = .query(QueryConfig())
      read.historyReadBucket = chat
      read.chatWhenPrepared = 10
      await test.realtime.sendQueued(read)
      try await Task.sleep(for: .milliseconds(100))
      #expect(await read.log.events == ["optimistic", "prepared"])
      await gate.open()
      #expect(await eventually { await read.log.events == ["optimistic", "prepared", "prepared", "applied"] })
    }
  }

  @Test("a saved read whose history changed meanwhile reads again")
  func staleSavedReadGoesAgain() async throws {
    let (gate, chat, persistence) = (Gate(), BucketKey.chat(peer: .with { $0.chat.chatID = 10 }), TestPersistence())
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)]), persistence: persistence) { call in
      guard call.method == .getChatHistory else { return .result(.deleteMessages(.init())) }
      await gate.pass()
      return .result(.getChatHistory(.with { $0.seq = 0 }))
    }
    try await TestRealtime.run(test) { test in
      var read = TestTransaction("read", replays: true)
      read.method = .getChatHistory
      read.historyReadBucket = chat
      await test.realtime.sendQueued(read)
      #expect(await eventually { await gate.arrivals == 1 })
      var delete = TestTransaction("delete")
      delete.method = .deleteMessages
      delete.executionKey = .init(namespace: "chat-mutation", value: "thread:10")
      delete.gate = Gate()
      await test.realtime.sendQueued(delete)
      #expect(await eventually { await delete.gate!.arrivals == 1 })
      await gate.open()
      try await Task.sleep(for: .milliseconds(100))
      #expect(await read.log.events == ["optimistic"])
      #expect(await persistence.saved.values.contains { $0.transaction.method == .getChatHistory })
      await delete.gate!.open()
      #expect(await eventually { await read.log.events == ["optimistic", "applied"] })
      #expect(await eventually { await persistence.saved.isEmpty })
    }
  }

  @Test("a saved read that waits for sync is still there after quitting")
  func quitsWhileReading() async throws {
    let (chat, persistence) = (BucketKey.chat(peer: .with { $0.chat.chatID = 10 }), TestPersistence())
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)]), persistence: persistence) { call in
      call.method == .getChatHistory ? .result(.getChatHistory(.with { $0.seq = 5 })) : nil
    }
    try await TestRealtime.run(test) { test in
      var read = TestTransaction("read", replays: true)
      read.method = .getChatHistory
      read.historyReadBucket = chat
      await test.realtime.sendQueued(read)
      #expect(await eventually { await test.server.count(of: .getChatHistory) == 1 })
      try await Task.sleep(for: .milliseconds(100))
      await test.realtime.prepareForTermination()
      #expect(await read.log.events == ["optimistic"])
      #expect(await persistence.saved.count == 1)
    }
  }

  /// `age` is that of saved work that may have run; without one, the server refuses new work.
  @Test("a repair that begins while the app quits is made at the next launch", arguments: [nil, 30, 700], [true, false])
  func quitsWhileRepairing(age: TimeInterval?, isEnding: Bool) async throws {
    let (gate, client, persistence) = (Gate(), Client(), TestPersistence())
    let chat = BucketKey.chat(peer: .with { $0.chat.chatID = 10 })
    var read = TestTransaction("read", replays: true)
    read.method = .getChatHistory
    read.historyReadBucket = chat
    var change = TestTransaction("change", lane: 1)
    change.repair = { [read] in
      await gate.pass()
      await client.realtime?.sendQueued(read)
    }
    if let age {
      let record = TransactionWrapper(
        id: .generate(), date: Date(timeIntervalSinceNow: -age), transaction: change, dispatchPhase: .mayHaveExecuted
      )
      try await persistence.saveTransaction(record, for: .init(accountID: 0, generation: 0))
    }
    let handler: TestServer.Handler = { call in
      switch call.method {
      case .sendMessage: .error(.with { $0.code = 400; $0.errorCode = .badRequest })
      case .getChatHistory: .result(.getChatHistory(.with { $0.seq = 0 }))
      default: nil
      }
    }
    let store = TestStore.synced([chat: .at(0)])
    let first = TestRealtime(.v3, store: store, persistence: persistence, handler: handler)
    await client.set(first.realtime)
    if age == nil { await first.realtime.sendQueued(change) }
    #expect(await eventually { await gate.arrivals == 1 })
    let quit = Task { await first.realtime.prepareForTermination() }
    if isEnding, age != 700 {
      #expect(await eventually { await first.realtime.session == nil })
    } else {
      try await Task.sleep(for: .milliseconds(50))
    }
    await gate.open()
    await quit.value
    #expect(await persistence.saved.values.map(\.transaction.method) == [.getChatHistory])

    try await TestRealtime.run(TestRealtime(.v3, store: store, persistence: persistence, handler: handler)) { _ in
      #expect(await eventually { await read.log.events.last == "applied" })
      #expect(await eventually { await persistence.saved.isEmpty })
    }
  }

  private actor Client {
    private(set) var realtime: RealtimeV2?
    func set(_ value: RealtimeV2) { realtime = value }
  }

  @Test("a saved read is made however long the app was closed")
  func savedReadDoesNotExpire() async throws {
    let chat = BucketKey.chat(peer: .with { $0.chat.chatID = 10 })
    var read = TestTransaction("read", replays: true)
    read.method = .getChatHistory
    read.historyReadBucket = chat
    let old = TransactionWrapper(
      id: .generate(), date: Date(timeIntervalSinceNow: -7 * 24 * 3600), transaction: read, dispatchPhase: .queued
    )
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)]), persistence: TestPersistence([old])) { call in
      call.method == .getChatHistory ? .result(.getChatHistory(.with { $0.seq = 0 })) : nil
    }
    try await TestRealtime.run(test) { _ in
      #expect(await eventually { await read.log.events == ["applied"] })
    }
  }

  @Test("a saved read outlasts a server in trouble, and does not hold up quitting")
  func savedReadOutlastsTrouble() async throws {
    let (chat, persistence) = (BucketKey.chat(peer: .with { $0.chat.chatID = 10 }), TestPersistence())
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)]), persistence: persistence) { call in
      guard call.method == .getChatHistory else { return nil }
      return .error(.with { $0.code = 429; $0.errorCode = .rateLimit; $0.retryAfterSeconds = 1 })
    }
    try await TestRealtime.run(test) { test in
      var read = TestTransaction("read", replays: true)
      read.method = .getChatHistory
      read.historyReadBucket = chat
      await test.realtime.sendQueued(read)
      #expect(await eventually(within: .seconds(10)) { await test.server.count(of: .getChatHistory) == 6 })
      try await Task.sleep(for: .milliseconds(100))
      #expect(await read.log.events == ["optimistic"])
      let asked = ContinuousClock.now
      await test.realtime.prepareForTermination()
      #expect(asked.duration(to: .now) < .seconds(2))
      #expect(await persistence.saved.count == 1)
    }
  }

  @Test("a page of history is not read while a delete is on its way")
  func historyWaitsForDelete() async throws {
    let (gate, chat) = (Gate(), BucketKey.chat(peer: .with { $0.chat.chatID = 10 }))
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)])) { call in
      switch call.method {
      case .deleteMessages:
        await gate.pass()
        return .result(.deleteMessages(.init()))
      case .getChatHistory: return .result(.getChatHistory(.with { $0.seq = 0 }))
      default: return nil
      }
    }
    try await TestRealtime.run(test) { test in
      var delete = TestTransaction("delete")
      delete.method = .deleteMessages
      delete.executionKey = .init(namespace: "chat-mutation", value: "thread:10")
      var read = TestTransaction("read")
      read.method = .getChatHistory
      read.type = .query(QueryConfig())
      read.historyReadBucket = chat
      await test.realtime.sendQueued(delete)
      #expect(await eventually { await gate.arrivals == 1 })
      await test.realtime.sendQueued(read)
      try await Task.sleep(for: .milliseconds(100))
      #expect(await test.server.count(of: .getChatHistory) == 0)
      await gate.open()
      #expect(await eventually { await read.log.events.last == "applied" })
      #expect(await test.server.calls.map(\.method).filter { [.deleteMessages, .getChatHistory].contains($0) }
        == [.deleteMessages, .getChatHistory])
    }
  }
}
