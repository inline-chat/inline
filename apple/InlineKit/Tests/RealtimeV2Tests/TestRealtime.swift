@testable import Auth
import Foundation
import InlineProtocol
import struct RealtimeCore.ClientCore
import RealtimeTestSupport
@testable import RealtimeV2

/// A whole realtime client against a server and a store in memory.
struct TestRealtime {
  let auth: Auth
  let server: TestServer
  let store: TestStore
  let realtime: RealtimeV2

  init(
    _ carrier: TestServer.Carrier = .v2,
    auth: Auth = .mocked(authenticated: true),
    store: TestStore = .synced(),
    persistence: (any TransactionPersistenceHandler)? = nil,
    blockerResolver: (any TransactionBlockerResolver)? = nil,
    history: [BucketKey: [Update.OneOf_Update]] = [:],
    replayLimit: Int = 1000,
    isReachable: Bool = true,
    handler: @escaping TestServer.Handler = { _ in nil }
  ) {
    self.auth = auth
    self.store = store
    server = TestServer(
      carrier, history: history, replayLimit: replayLimit, isReachable: isReachable, handler: handler
    )
    realtime = RealtimeV2(
      transport: server, auth: auth.handle, applyUpdates: store, syncStorage: store,
      persistenceHandler: persistence, blockerResolver: blockerResolver, watchesDevice: false
    )
  }

  /// Runs a test against it, and ends it.
  static func run(
    _ test: TestRealtime,
    online: Bool = true,
    _ body: (TestRealtime) async throws -> Void
  ) async throws {
    if online, await !test.isOnline() {
      await test.realtime.prepareForTermination()
      throw NeverOnline()
    }
    do {
      try await body(test)
    } catch {
      await test.realtime.prepareForTermination()
      throw error
    }
    await test.realtime.prepareForTermination()
  }

  struct NeverOnline: Error {}

  func isOnline() async -> Bool {
    await eventually { await realtime.session?.isOnline == true }
  }

  func isOffline() async -> Bool {
    await eventually { await realtime.session?.isOnline != true }
  }

  /// Tells the client something about the device.
  func device(_ input: ClientCore.Input) async {
    await realtime.session?.handle(input)
  }

  /// Leaves the app, with no time to stay connected.
  func leaveApp() async {
    await device(.foreground(false))
  }
}

extension TestStore {
  /// The store of an account that has synced before.
  static func synced(_ cursors: [BucketKey: BucketState] = [:]) -> TestStore {
    TestStore(lastSyncDate: 1_799_999_000, cursors: cursors)
  }
}

extension BucketState {
  static func at(_ seq: Int64) -> BucketState { BucketState(date: 1_800_000_000, seq: seq) }
}

/// A transaction that says what became of it.
struct TestTransaction: Transaction {
  struct Context: Codable, Sendable { var name: String }

  actor Log {
    private(set) var events: [String] = []
    func add(_ event: String) { events.append(event) }
  }

  var context: Context
  var method: InlineProtocol.Method = .sendMessage
  var type: TransactionKindType = .mutation(MutationConfig(transient: false))
  var executionKey: TransactionExecutionKey?
  var reconnectReplayPolicy: TransactionReconnectPolicy?
  var blockers: [TransactionBlocker] = []
  var historyReadBucket: BucketKey?
  var historyReadChatID: Int64?
  /// The chat it finds out it reads when it is prepared.
  var chatWhenPrepared: Int64?
  /// Where it goes when what it waits for failed.
  var redirect: (@Sendable () async throws -> (any Transaction)?)?
  var log = Log()
  /// Holds its result before it is stored.
  var gate: Gate?
  /// What it does when it failed, or when nothing can tell whether it ran.
  var repair: (@Sendable () async -> Void)?
  /// Stores its result by other means.
  var store: (@Sendable () async -> Void)?

  enum CodingKeys: String, CodingKey { case context }

  init(_ name: String, lane: Int? = nil, replays: Bool = false) {
    context = Context(name: name)
    executionKey = lane.map { TransactionExecutionKey(namespace: "test", value: "\($0)") }
    reconnectReplayPolicy = replays ? .replaySafe : .neverReplay
  }

  func input(from context: Context) -> RpcCall.OneOf_Input? {
    switch method {
    case .getChatHistory: .getChatHistory(.init())
    case .deleteMessages: .deleteMessages(.init())
    default: .sendMessage(.with { $0.message = context.name })
    }
  }

  func redirectedAfterFailedDependency() async throws -> (any Transaction)? { try await redirect?() }

  func preparingForDispatch() async throws(TransactionExecutionError) -> any Transaction {
    guard let chatWhenPrepared else { return self }
    await log.add("prepared")
    var prepared = self
    prepared.historyReadChatID = chatWhenPrepared
    return prepared
  }

  func optimistic() async { await log.add("optimistic") }
  func apply(_: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    await gate?.pass()
    // As a database would.
    if Task.isCancelled { throw .invalid }
    await store?()
    await log.add("applied")
  }
  func failed(error: TransactionError) async {
    await log.add("failed")
    await repair?()
  }
  func cancelled() async { await log.add("cancelled") }
  func commitOutcomeUnknown() async {
    await log.add("unknown")
    await repair?()
  }
}

/// Saved transactions in memory.
actor TestPersistence: TransactionPersistenceHandler {
  private(set) var saved: [TransactionId: TransactionWrapper] = [:]
  private(set) var log: [String] = []
  /// There is no room for another record.
  var isFull = false

  struct Full: Error {}

  func setFull(_ value: Bool) { isFull = value }

  init(_ records: [TransactionWrapper] = []) {
    for record in records { saved[record.id] = record }
  }

  func saveTransaction(_ record: TransactionWrapper, for _: TransactionOwner) throws {
    if isFull { throw Full() }
    log.append(record.dispatchPhase == .mayHaveExecuted ? "sent" : "saved")
    saved[record.id] = record
  }

  func deleteTransaction(_ id: TransactionId, for _: TransactionOwner) {
    if saved.removeValue(forKey: id) != nil { log.append("deleted") }
  }

  func loadTransactions(for _: TransactionOwner) -> [TransactionWrapper] { Array(saved.values) }
  func deleteAllTransactions(for _: TransactionOwner) { saved.removeAll() }
}
