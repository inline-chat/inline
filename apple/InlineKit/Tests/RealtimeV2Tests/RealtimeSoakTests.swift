#if os(macOS)
@testable import Auth
import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Synchronization
import Testing

/// Opt-in: clients that write at once to a real server over a bad network, and are killed on the
/// way. Use scripts/e2e/realtime-soak.sh.
@Suite(
  "Clients on a bad network",
  .enabled(if: ProcessInfo.processInfo.environment["INLINE_SOAK_FIXTURES"] != nil)
)
struct RealtimeSoakTests {
  private struct Fixture: Decodable {
    let userId: Int64
    let token: String
  }

  @Test("every message is stored once, everywhere, in order", .timeLimit(.minutes(10)))
  func soak() async throws {
    let environment = ProcessInfo.processInfo.environment
    let paths = try #require(environment["INLINE_SOAK_FIXTURES"]).split(separator: ":")
    let seconds = Double(environment["INLINE_SOAK_SECONDS"] ?? "") ?? 60
    var apps: [SoakApp] = []
    for path in paths {
      let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(fileURLWithPath: String(path))))
      try await apps.append(SoakApp(name: "app\(apps.count)", token: fixture.token, userID: fixture.userId))
    }
    let chat = try await apps[0].createChat(with: apps.map(\.userID))

    let until = ContinuousClock.now + .seconds(seconds)
    try await withThrowingTaskGroup(of: Void.self) { group in
      for app in apps {
        group.addTask { try await app.write(to: chat, until: until) }
        group.addTask { await app.dieNowAndThen(until: until) }
      }
      try await group.waitForAll()
    }

    // Whatever was accepted goes out by itself once the network is back.
    for app in apps {
      #expect(await eventually(within: .seconds(90)) { await app.persistence.saved.isEmpty })
    }
    let server = try await apps[0].history(of: chat)
    #expect(Set(server.map(\.text)).count == server.count, "sent twice")
    for app in apps {
      let written = await app.written
      let missing = written.subtracting(server.map(\.text))
      #expect(missing.isEmpty, "\(app.name) lost \(missing.count): \(missing.sorted().prefix(5))")
      let whole = await eventually(within: .seconds(60)) { await app.stored(chat).count >= server.count }
      let stored = await app.stored(chat)
      #expect(whole && stored == server.map(\.id), "\(app.name) has \(stored.count) of \(server.count)")
    }
    print("soak: \(server.count) messages, \(apps.count) apps")
    for app in apps { await app.quit() }
  }
}

/// One installed app: its store and its saved sends outlive the process that uses them.
private actor SoakApp {
  nonisolated let name: String
  nonisolated let userID: Int64
  let auth = Auth.mocked(authenticated: false)
  let store = TestStore()
  let persistence = TestPersistence()
  private(set) var realtime: RealtimeV2
  /// What was taken, whether or not it was sent in this life.
  private(set) var written: Set<String> = []
  private var lives = 0

  init(name: String, token: String, userID: Int64) async throws {
    self.name = name
    self.userID = userID
    try await auth.saveCredentials(token: token, userId: userID)
    realtime = Self.launch(auth, store, persistence)
    SoakSend.register(realtime, as: name)
  }

  private static func launch(_ auth: Auth, _ store: TestStore, _ persistence: TestPersistence) -> RealtimeV2 {
    RealtimeV2(
      transport: NegotiatingRealtimeTransport(auth: auth.handle, automaticallyUpgradeLegacySession: true),
      auth: auth.handle, applyUpdates: store, syncStorage: store, persistenceHandler: persistence
    )
  }

  private func waitUntilOnline() async throws {
    let isOnline = { @Sendable [realtime] in await realtime.session?.isOnline == true }
    guard await eventually(within: .seconds(30), isOnline) else { throw TransactionError.timeout }
  }

  func createChat(with users: [Int64]) async throws -> Int64 {
    try await waitUntilOnline()
    let input = CreateChatInput.with {
      $0.title = "Soak"
      $0.participants = users.map { id in .with { $0.userID = id } }
    }
    let result = try await realtime.callRpcDirect(method: .createChat, input: .createChat(input), timeout: .seconds(20))
    guard case let .createChat(created) = result else { throw TransactionError.invalid }
    return created.chat.id
  }

  func write(to chat: Int64, until: ContinuousClock.Instant) async throws {
    var count = 0
    while ContinuousClock.now < until {
      try await Task.sleep(for: .milliseconds(.random(in: 20 ... 250)))
      count += 1
      let text = "\(name).\(count)"
      // An app that is quitting takes nothing any more.
      if await realtime.sendQueuedIfAccepted(SoakSend(app: name, chat: chat, text: text)) != nil {
        written.insert(text)
      }
    }
  }

  func dieNowAndThen(until: ContinuousClock.Instant) async {
    while ContinuousClock.now < until {
      try? await Task.sleep(for: .milliseconds(.random(in: 4000 ... 12000)))
      await realtime.prepareForTermination()
      lives += 1
      realtime = Self.launch(auth, store, persistence)
      SoakSend.register(realtime, as: name)
    }
  }

  func quit() async { await realtime.prepareForTermination() }

  func stored(_ chat: Int64) async -> [Int64] {
    await store.applied.map(\.newMessage.message).filter { $0.chatID == chat }.map(\.id)
  }

  func history(of chat: Int64) async throws -> [(id: Int64, text: String)] {
    try await waitUntilOnline()
    var all: [Int64: String] = [:]
    while true {
      let before = all.keys.min()
      let input = GetChatHistoryInput.with {
        $0.peerID.chat.chatID = chat
        $0.limit = 100
        if let before { $0.offsetID = before }
      }
      let result = try await realtime.callRpcDirect(
        method: .getChatHistory, input: .getChatHistory(input), timeout: .seconds(20)
      )
      guard case let .getChatHistory(page) = result else { throw TransactionError.invalid }
      let known = all.count
      for message in page.messages { all[message.id] = message.message }
      if all.count == known { return all.sorted { $0.key < $1.key }.map { ($0.key, $0.value) } }
    }
  }
}

/// Sends a message the way the app does: saved first, safe to repeat, and its result is stored
/// because the server does not send it to this session again.
private struct SoakSend: Transaction {
  struct Context: Codable, Sendable {
    var app: String
    var chat: Int64
    var text: String
    var randomID = Int64.random(in: 1 ... .max)
  }

  private static let apps = Mutex<[String: RealtimeV2]>([:])
  static func register(_ realtime: RealtimeV2, as app: String) { apps.withLock { $0[app] = realtime } }

  var context: Context
  var method: InlineProtocol.Method = .sendMessage
  var type: TransactionKindType = .mutation(MutationConfig(transient: false))
  var reconnectReplayPolicy: TransactionReconnectPolicy? = .replaySafe
  enum CodingKeys: String, CodingKey { case context }

  init(app: String, chat: Int64, text: String) { context = Context(app: app, chat: chat, text: text) }

  func input(from context: Context) -> RpcCall.OneOf_Input? {
    .sendMessage(.with {
      $0.peerID.chat.chatID = context.chat
      $0.message = context.text
      $0.randomID = context.randomID
    })
  }

  func optimistic() async {}
  func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .sendMessage(sent) = result else { throw .invalid }
    await Self.apps.withLock { $0[context.app] }?.applyUpdatesAndWait(sent.updates)
  }
  func failed(error _: TransactionError) async {}
  func cancelled() async {}
}
#endif
