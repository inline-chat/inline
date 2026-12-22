import Auth
import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
@testable import RealtimeV2
import Testing

/// Model-based sync test. Each seed is a random schedule of server events and network faults run
/// against the shipping engine (`Sync`, `UpdatesEngine`, `GRDBSyncStorage`, an encrypted database);
/// only the server is a model (`SyncServerModel`). Once the faults stop and the client reconnects,
/// the replica must equal the server. The rules mirror `web/packages/client/src/testing/model-sync`.
///
/// | Rule | Holds when |
/// | --- | --- |
/// | `cursor.applied` | Every live message at or below a chat's stored cursor is stored. |
/// | `cursor.never-back` | A stored cursor never moves backwards. |
/// | `checkpoint.safe` | A chat behind the server is still inside the discovery window. |
/// | `cursor.caught-up` | Every stored cursor equals the server's sequence: nothing skipped, nothing ahead. |
/// | `messages.set`, `messages.text` | Each chat holds exactly the server's messages, with their current text. |
/// | `chat.title`, `chat.lastMsgId` | Chat metadata equals the server's. |
/// | `dialog.readMaxId`, `dialog.unread` | Read state equals the server's. |
/// | `sync.settles` | The engine goes idle after healing, and no push blocks on a reply. |
///
/// The first three are checked after each delivery step, settle and restart; the rest after healing.
///
/// The schedule and its faults come from the seed. Task timing inside the engine does not, so replay a
/// failing seed a few times:
///
/// - `SYNC_MODEL_SEED=<n>` runs one seed; `SYNC_MODEL_REPEAT=<n>` runs each seed that many times.
/// - `SYNC_MODEL_SEEDS=<count>` explores that many new seeds; `SYNC_MODEL_STEPS=<n>` sets the length.
///
/// When the client can't tell a chat's unread count from its own rows it asks the server (`UnreadState`).
/// `UnreadChecks` stands in for `ReadStateSync` there. The scenarios in `UnreadDrift` check that it does not
/// need to in the everyday cases.
///
/// Not covered: spaces and members, reactions, sends, `TOO_LONG` and account repairs, fresh sign-in, the
/// hints a distributed server sends while connected, and a sidecar count read after its chat sequence.
@Suite("Sync model", .serialized, .timeLimit(.minutes(setting("SYNC_MODEL_SEEDS") == nil ? 5 : 240)))
struct SyncModelTests {
  private static let defaultSeeds: [UInt64] = Array(1 ... 16)
  private static let defaultSteps = 80

  private static var seeds: [UInt64] {
    if let seed = setting("SYNC_MODEL_SEED") { return [UInt64(seed)] }
    if let count = setting("SYNC_MODEL_SEEDS"), count > 0 {
      let start = UInt64.random(in: 0 ..< 1_000_000_000)
      return (0 ..< UInt64(count)).map { start + $0 }
    }
    return defaultSeeds
  }

  @Test("the replica converges to the server after any schedule")
  func convergesToTheServer() async throws {
    let steps = setting("SYNC_MODEL_STEPS") ?? Self.defaultSteps
    let runs = max(1, setting("SYNC_MODEL_REPEAT") ?? 1)
    var failuresByRule: [String: Int] = [:]
    var activity: [String: Int] = [:]
    var total = 0
    let seeds = Self.seeds
    for seed in seeds {
      for _ in 0 ..< runs {
        let outcome = try await SyncModelRunner(seed: seed, steps: steps).run()
        total += 1
        activity.merge(outcome.activity, uniquingKeysWith: +)
        guard !outcome.divergences.isEmpty else { continue }
        for rule in Set(outcome.divergences.map(\.rule)) { failuresByRule[rule, default: 0] += 1 }
        Issue.record("\(outcome.report)")
      }
    }
    // One seed being replayed may well go without live updates; the whole set may not.
    if seeds.count > 1 {
      #expect(activity["catch-up pages", default: 0] > 0 && activity["live commits", default: 0] > 0)
    }
    print("SYNC_MODEL runs=\(total) steps=\(steps) failures=\(Self.list(failuresByRule)) \(Self.list(activity))")
  }

  private static let lostRowRules: Set = ["cursor.applied", "messages.set", "messages.text"]

  private static func list(_ counts: [String: Int]) -> String {
    "[" + counts.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value)" }.joined(separator: ", ") + "]"
  }

  /// Each case is one way the unread count went wrong and stayed wrong while nothing else happened.
  @Test("unread count after catch-up", arguments: UnreadDrift.allCases)
  fileprivate func unreadCountAfterCatchUp(_ drift: UnreadDrift) async throws {
    // A gap wait that never ends mid-scenario: an early fetch can correct the count by luck.
    let runner = try SyncModelRunner(seed: 0, steps: 0, pageLimit: 100, liveGapGraceMilliseconds: 10_000)
    let counts = try await runner.run(drift)
    #expect(counts.client == counts.server)
    #expect(counts.checks == 0, "the client has every message, so it can count them itself")
  }

  /// The test can see a broken engine: every third catch-up page commits its cursor without its rows.
  @Test("catches a cursor that moves ahead of its rows")
  func catchesPlantedBug() async throws {
    let steps = setting("SYNC_MODEL_STEPS") ?? Self.defaultSteps
    var noticed = 0
    for seed in Self.defaultSeeds.prefix(8) {
      let outcome = try await SyncModelRunner(seed: seed, steps: steps, dropsRowsOfEveryThirdPage: true).run()
      if outcome.divergences.contains(where: { Self.lostRowRules.contains($0.rule) }) { noticed += 1 }
    }
    // A later page sometimes brings the lost rows back.
    #expect(noticed >= 4, "only \(noticed) of 8 schedules noticed the planted bug")
  }
}

private func setting(_ name: String) -> Int? {
  ProcessInfo.processInfo.environment[name].flatMap(Int.init)
}

/// Ways `dialog.unread` has gone wrong. In each, everything else about the chat is right.
private enum UnreadDrift: CaseIterable {
  /// The server omits `readMaxID` for a chat that was never read, and a count without one was refused.
  case neverReadChat
  /// A message lands after discovery and before the page is built. The page then ends behind the chat's
  /// sequence, so its count is refused, and messages from catch-up did not count themselves.
  case messageDuringCatchUp
  /// Another device reads during catch-up. The pushed count already includes a message this client has
  /// only buffered, which then counted itself again.
  case readDuringCatchUp
  /// A live delete removed the message but never lowered the unread count it raised.
  case deletedUnreadMessage
}

private struct SyncDivergence: Sendable {
  let rule: String
  let detail: String
}

private struct SyncModelOutcome: Sendable {
  let seed: UInt64
  let steps: Int
  let divergences: [SyncDivergence]
  let trace: [String]
  /// What the engine was put through, summed over the run, to show the schedules reach it.
  let activity: [String: Int]

  var report: String {
    """
    seed \(seed) diverged:
    \(divergences.map { "  \($0.rule): \($0.detail)" }.joined(separator: "\n"))
    Replay: SYNC_MODEL_SEED=\(seed) SYNC_MODEL_STEPS=\(steps) SYNC_MODEL_REPEAT=20
    \(trace.map { "  \($0)" }.joined(separator: "\n"))
    """
  }
}

/// What the client has stored, read in one database snapshot.
private struct SyncReplica: Sendable {
  var lastSyncDate: Int64 = 0
  var cursors: [SyncServerModel.Bucket: Int64] = [:]
  var titles: [Int64: String] = [:]
  var lastMessageIDs: [Int64: Int64] = [:]
  var readMaxIDs: [Int64: Int64] = [:]
  var unreadCounts: [Int64: Int] = [:]
  var messages: [Int64: [Int64: String]] = [:]
}

private actor SyncModelRunner {
  private enum Step {
    case post, edit, delete, rename, otherDeviceRead, irrelevant, advance
    case serve, deliver, settle
    case duplicate, reorder, lose, timeout, disconnect, restart
  }

  private static let weights: [(Step, Int)] = [
    (.post, 12), (.edit, 4), (.delete, 3), (.rename, 2), (.otherDeviceRead, 4), (.irrelevant, 1), (.advance, 4),
    (.serve, 14), (.deliver, 18), (.settle, 4),
    (.duplicate, 4), (.reorder, 6), (.lose, 2), (.timeout, 1), (.disconnect, 2), (.restart, 1),
  ]
  private static let selfID: Int64 = 1
  private static let otherIDs: [Int64] = [2, 3, 4]
  private static let chatIDs: [Int64] = [10, 11, 12]

  private let seed: UInt64
  private let steps: Int
  private var rng: SplitMix64
  private let server: SyncServerModel
  private var activity: [String: Int] = [:]
  private let database: AppDatabase
  private let storage: GRDBSyncStorage
  private let apply: ObservedApply
  private let checks: UnreadChecks
  private let config: SyncConfig
  private var sync: Sync
  private var sessionID: UInt64 = 0
  private var textNumber = 0
  private var highestCursors: [SyncServerModel.Bucket: Int64] = [:]
  private var divergences: [SyncDivergence] = []
  private var trace: [String] = []

  /// The default gap wait is far below the app's, so a run does not spend its time on the clock.
  init(
    seed: UInt64,
    steps: Int,
    pageLimit: Int? = nil,
    liveGapGraceMilliseconds: Int = 3,
    dropsRowsOfEveryThirdPage: Bool = false
  ) throws {
    var rng = SplitMix64(seed: 0x51C0_0000 &+ seed)
    self.seed = seed
    self.steps = steps
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    self.database = database
    let storage = GRDBSyncStorage(db: database)
    self.storage = storage
    let randomPageLimit = rng.int(1 ... 4)
    let server = SyncServerModel(selfID: Self.selfID, now: 1_700_000_000, pageLimit: pageLimit ?? randomPageLimit)
    self.server = server
    let checks = UnreadChecks(database: database, server: server)
    self.checks = checks
    let engine = UpdatesEngine(
      database: database,
      authenticatedUserID: { Self.selfID },
      applyDeferredEffects: { effects in
        for case let .checkUnreadCount(peer) in effects { await checks.request(peer) }
      },
      enqueueCatchUpReloads: { _ in }
    )
    let apply = ObservedApply(
      inner: InlineApplyUpdates(engine: engine), dropsRowsOfEveryThirdPage: dropsRowsOfEveryThirdPage
    )
    self.apply = apply
    let config = SyncConfig(
      lastSyncSafetyGapSeconds: SyncConfig.default.lastSyncSafetyGapSeconds,
      liveGapGraceMilliseconds: liveGapGraceMilliseconds,
      prefetchesCatchUpPages: true
    )
    self.config = config
    sync = Sync(applyUpdates: apply, syncStorage: storage, client: server, config: config)
    self.rng = rng
  }

  // MARK: - Run

  func run() async throws -> SyncModelOutcome {
    try await stoppingAfter { try await self.playSchedule() }
    activity["catch-up pages"] = await apply.catchUpPages
    activity["live commits"] = await apply.liveCommits
    activity["unread checks"] = await checks.requested
    return SyncModelOutcome(
      seed: seed, steps: steps, divergences: divergences, trace: trace, activity: activity
    )
  }

  private func playSchedule() async throws {
    try await seedWorld()
    await reconnect()
    // Half the schedules start caught up, where live delivery matters most.
    if rng.chance(0.5) { await drain() }
    for _ in 0 ..< steps {
      // Let the engine react first: it may have calls to make because of the last step.
      for _ in 0 ..< rng.int(0 ... 4) { await Task.yield() }
      if await !server.isConnected, rng.chance(0.4) {
        await reconnect()
        continue
      }
      await perform(pickStep())
    }
    try await heal()
  }

  /// Ends every waiting call and the engine's work, also when `body` throws.
  private func stoppingAfter<T: Sendable>(_ body: () async throws -> T) async throws -> T {
    do {
      let value = try await body()
      await checks.stop()
      await stop()
      return value
    } catch {
      await checks.stop()
      await stop()
      throw error
    }
  }

  private func stop() async {
    let stats = await sync.getStats()
    activity["gaps filled live", default: 0] += Int(stats.liveGapGracesCovered)
    activity["gaps fetched", default: 0] += Int(stats.liveGapGracesFetched)
    await server.disconnect()
    await sync.prepareForTermination()
  }

  // MARK: - Scenarios

  /// Plays one unread scenario and returns both counts once nothing is left in flight, and how often the
  /// client asked the server for its count.
  func run(_ drift: UnreadDrift) async throws -> (client: Int, server: Int, checks: Int) {
    try await stoppingAfter { try await self.play(drift) }
  }

  private func play(_ drift: UnreadDrift) async throws -> (client: Int, server: Int, checks: Int) {
    let chatID = Self.chatIDs[0]
    let otherID = Self.otherIDs[0]
    try await seedWorld(messages: 1 ... 1)
    if drift != .neverReadChat { _ = await server.readOnOtherDevice(chatID: chatID, maxID: 1) }
    await reconnect()
    // Reading a never-read chat for the first time is that scenario. For the others it is only the start,
    // where the seeded count can differ from the messages that arrive.
    var checksBefore = await checks.requested
    try await settle(chatsOnly: true)
    if drift != .neverReadChat { checksBefore = await checks.requested }

    if drift == .deletedUnreadMessage {
      let unread = await server.post(chatID: chatID, fromID: otherID, text: text())
      try await settle(chatsOnly: true)
      await server.delete(chatID: chatID, messageIDs: [unread])
      try await settle(chatsOnly: true)
    } else if drift != .neverReadChat {
      await server.disconnect()
      let missed = await server.post(chatID: chatID, fromID: otherID, text: text())
      await reconnect()
      try await serve("\(InlineProtocol.Method.getUpdatesState)")
      while await deliver() {}
      try await waitForCall("getUpdates chat \(chatID)")
      // The client has asked for the missed message. One more arrives before the server answers.
      _ = await server.post(chatID: chatID, fromID: otherID, text: text())
      if drift == .readDuringCatchUp { _ = await server.readOnOtherDevice(chatID: chatID, maxID: missed) }
      try await settle(chatsOnly: true)
    }
    try #require(divergences.isEmpty)
    let client = try await readReplica().unreadCounts[chatID, default: 0]
    let expected = await server.state().chats[chatID]!.unreadCount(selfID: Self.selfID)
    return await (client, expected, checks.requested - checksBefore)
  }

  private func serve(_ call: String) async throws {
    try await waitForCall(call)
    _ = await server.serve(call)
  }

  private func waitForCall(_ call: String) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while await !server.isWaiting(call) {
      try #require(ContinuousClock.now < deadline, "the client never called \(call)")
      try await Task.sleep(for: .milliseconds(1))
    }
  }

  /// The client knows the chats but has none of their history, as after a long time offline.
  private func seedWorld(messages: ClosedRange<Int> = 1 ... 5) async throws {
    await server.addIrrelevantRecord()
    let start = await server.now
    try await database.dbWriter.write { db in
      for id in [Self.selfID] + Self.otherIDs { try User(id: id, email: nil, firstName: "User \(id)").insert(db) }
      for id in Self.chatIDs {
        try InlineKit.Chat(
          id: id, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Chat \(id)", spaceId: nil
        ).insert(db)
        let dialog = InlineProtocol.Dialog.with {
          $0.peer = SyncServerModel.peer(id)
          $0.chatID = id
          $0.archived = false
          $0.pinned = false
          $0.unreadCount = 0
        }
        _ = try dialog.saveFull(db)
      }
      _ = try GRDBSyncStorage.advanceBucketState(for: .user, state: BucketState(date: start, seq: 1), in: db)
    }
    _ = await storage.setState(SyncState(lastSyncDate: start))
    for id in Self.chatIDs {
      await server.addChat(id: id, title: "Chat \(id)")
      for _ in 0 ..< rng.int(messages) { _ = await server.post(chatID: id, fromID: pick(Self.otherIDs), text: text()) }
    }
  }

  private func pickStep() -> Step {
    var roll = rng.int(0 ... Self.weights.reduce(0) { $0 + $1.1 } - 1)
    for (step, weight) in Self.weights {
      if roll < weight { return step }
      roll -= weight
    }
    return .deliver
  }

  private func perform(_ step: Step) async {
    let chatID = pick(Self.chatIDs)
    switch step {
      case .post:
        let fromID = rng.chance(0.1) ? Self.selfID : pick(Self.otherIDs)
        for _ in 0 ..< rng.int(1 ... 3) {
          let id = await server.post(chatID: chatID, fromID: fromID, text: text())
          note("post chat \(chatID) message \(id) from \(fromID)")
        }
      case .edit:
        let ids = await server.liveMessageIDs(chatID: chatID)
        guard !ids.isEmpty else { return }
        let id = pick(ids)
        await server.edit(chatID: chatID, messageID: id, text: text())
        note("edit chat \(chatID) message \(id)")
      case .delete:
        let ids = await server.liveMessageIDs(chatID: chatID)
        guard !ids.isEmpty else { return }
        let removed = Set((0 ..< rng.int(1 ... 2)).map { _ in pick(ids) }).sorted()
        await server.delete(chatID: chatID, messageIDs: removed)
        note("delete chat \(chatID) messages \(removed)")
      case .rename:
        let title = text()
        await server.rename(chatID: chatID, title: title)
        note("rename chat \(chatID) to \(title)")
      case .otherDeviceRead:
        let ids = await server.liveMessageIDs(chatID: chatID)
        guard !ids.isEmpty else { return }
        let id = pick(ids)
        if await server.readOnOtherDevice(chatID: chatID, maxID: id) { note("read chat \(chatID) through \(id)") }
      case .irrelevant:
        await server.addIrrelevantRecord()
        note("irrelevant user record")
      case .advance:
        let seconds = Int64(rng.int(1 ... 25))
        await server.advance(seconds: seconds)
        note("advance \(seconds)s")
      case .serve:
        if let call = await server.serve(pick: rng.next()) { note("serve \(call)") }
      case .deliver:
        for _ in 0 ..< rng.int(1 ... 3) { _ = await deliver() }
        // Sometimes the next frame is late enough for a gap to be fetched instead of filled.
        if rng.chance(0.15) { try? await Task.sleep(for: .milliseconds(5)) }
        await checkStoredState()
      case .duplicate:
        _ = await deliver(twice: true)
      case .reorder:
        if await server.reorderPushes() { note("reorder two pushes") }
      case .lose:
        if await server.losePush() { note("lose a push") }
      case .timeout:
        if let call = await server.timeOutCall(pick: rng.next()) { note("time out \(call)") }
      case .settle:
        await drain()
        await checkStoredState()
      case .disconnect:
        guard await server.isConnected else { return }
        await server.disconnect()
        note("disconnect")
      case .restart:
        await stop()
        sync = Sync(applyUpdates: apply, syncStorage: storage, client: server, config: config)
        note("restart the client")
        await checkStoredState()
    }
  }

  private func reconnect() async {
    sessionID += 1
    await server.connect()
    note("connect session \(sessionID)")
    await sync.acceptedSessionOpened(sessionID: sessionID)
  }

  /// Delivers the next frame. Returns false when the wire is empty.
  private func deliver(twice: Bool = false) async -> Bool {
    guard let frame = await server.takeFrame() else { return false }
    if case let .push(updates) = frame.body {
      for _ in 0 ..< (twice ? 2 : 1) {
        note("push \(updates.map(describe).joined(separator: ", "))")
        guard await processes(updates) else {
          // The receive loop waits for this handler, so a reply it needs could never arrive.
          fail("sync.settles", "a push never finished processing")
          return false
        }
      }
    }
    await server.delivered(frame)
    return true
  }

  private func processes(_ updates: [InlineProtocol.Update]) async -> Bool {
    let sync = sync
    let (results, finish) = AsyncStream<Bool>.makeStream()
    Task {
      await sync.process(updates: updates)
      finish.yield(true)
    }
    let watchdog = Task {
      do { try await Task.sleep(for: .seconds(30)) } catch { return }
      finish.yield(false)
    }
    defer { watchdog.cancel() }
    var iterator = results.makeAsyncIterator()
    return await iterator.next() ?? false
  }

  /// Serves and delivers until nothing has moved for a few milliseconds. Work waiting on a retry
  /// delay stays waiting; the next connection wakes it.
  private func drain() async {
    var quietPolls = 0
    while quietPolls < 5 {
      if await moveEverything() {
        quietPolls = 0
      } else {
        quietPolls += 1
        try? await Task.sleep(for: .milliseconds(1))
      }
    }
  }

  private func moveEverything() async -> Bool {
    var moved = false
    while let call = await server.serve(pick: rng.next()) {
      note("serve \(call)")
      moved = true
    }
    while await deliver() { moved = true }
    return moved
  }

  /// Faults stop and the client gets a fresh connection. Everything must catch up from there.
  private func heal() async throws {
    note("heal")
    await server.disconnect()
    await reconnect()
    try await settle()
    await checkStoredState()
    try await compareWithServer()
  }

  /// Serves and delivers until the engine is idle and caught up. A read pushed live has no sequence, so
  /// after one the user cursor stays behind until the next discovery: `chatsOnly` leaves it out.
  private func settle(chatsOnly: Bool = false) async throws {
    let clock = ContinuousClock()
    let start = clock.now
    var idleSince: ContinuousClock.Instant?
    while true {
      if await moveEverything() {
        idleSince = nil
        continue
      }
      let stats = await sync.getStats()
      let checksAreIdle = await checks.isIdle
      let isIdle = await server.isQuiet && checksAreIdle && stats.activeBucketFetches == 0 && !stats.isStateFetchInFlight &&
        !stats.hasPendingStateFetch && stats.discoveryRoundsPending == 0 && stats.queuedDiscoveryTargets == 0
      if isIdle {
        // Idle and behind gets a moment, then fails `cursor.caught-up`.
        if try await isCaughtUp(chatsOnly: chatsOnly) { return }
        let since = idleSince ?? clock.now
        idleSince = since
        if clock.now - since > .seconds(2) { return fail("cursor.caught-up", "idle while behind the server") }
      } else {
        idleSince = nil
      }
      guard clock.now - start < .seconds(60) else {
        return fail("sync.settles", "still working after 60 seconds without faults")
      }
      try await Task.sleep(for: .milliseconds(1))
    }
  }

  // MARK: - Rules

  /// Holds at every moment, whatever is still in flight. The replica is read before the server, so the
  /// server can only be further ahead.
  private func checkStoredState() async {
    guard let replica = try? await readReplica() else { return fail("cursor.applied", "could not read the replica") }
    let state = await server.state()
    for (bucket, cursor) in replica.cursors {
      if cursor < highestCursors[bucket, default: 0] {
        fail("cursor.never-back", "\(bucket): \(highestCursors[bucket, default: 0]) then \(cursor)")
      }
      highestCursors[bucket] = max(cursor, highestCursors[bucket, default: 0])
    }
    for chatID in Self.chatIDs {
      let cursor = replica.cursors[.chat(chatID), default: 0]
      let stored = replica.messages[chatID] ?? [:]
      let missing = (state.messageSequences[chatID] ?? [:])
        .filter { id, seq in seq <= cursor && state.chats[chatID]?.messages[id] != nil && stored[id] == nil }
        .keys.sorted()
      if !missing.isEmpty {
        fail("cursor.applied", "chat \(chatID) is at \(cursor) without messages \(missing)")
      }
      if let head = state.heads[.chat(chatID)], cursor < head.seq, head.date < replica.lastSyncDate {
        fail(
          "checkpoint.safe",
          "chat \(chatID) is at \(cursor) of \(head.seq), last changed \(head.date), " +
            "but discovery starts at \(replica.lastSyncDate)"
        )
      }
    }
  }

  private func isCaughtUp(chatsOnly: Bool) async throws -> Bool {
    let replica = try await readReplica()
    return await server.state().heads.allSatisfy { bucket, head in
      (chatsOnly && bucket == .user) || replica.cursors[bucket, default: 0] == head.seq
    }
  }

  private func compareWithServer() async throws {
    let replica = try await readReplica()
    let state = await server.state()
    for (bucket, head) in state.heads where replica.cursors[bucket, default: 0] != head.seq {
      fail("cursor.caught-up", "\(bucket): client \(replica.cursors[bucket, default: 0]), server \(head.seq)")
    }
    for call in state.unexpectedCalls { fail("sync.settles", "unexpected call \(call)") }

    for chatID in Self.chatIDs {
      guard let chat = state.chats[chatID] else { continue }
      let stored = replica.messages[chatID] ?? [:]
      let missing = Set(chat.messages.keys).subtracting(stored.keys).sorted()
      let extra = Set(stored.keys).subtracting(chat.messages.keys).sorted()
      if !missing.isEmpty || !extra.isEmpty {
        fail("messages.set", "chat \(chatID): missing \(missing), extra \(extra)")
      }
      for (id, text) in stored.sorted(by: { $0.key < $1.key }) {
        guard let message = chat.messages[id], message.text != text else { continue }
        fail("messages.text", "chat \(chatID) message \(id): client \(text), server \(message.text)")
      }
      if replica.titles[chatID] != chat.title {
        fail("chat.title", "chat \(chatID): client \(replica.titles[chatID] ?? "none"), server \(chat.title)")
      }
      let newest = chat.messages.keys.max() ?? 0
      if replica.lastMessageIDs[chatID, default: 0] != newest {
        fail("chat.lastMsgId", "chat \(chatID): client \(replica.lastMessageIDs[chatID, default: 0]), server \(newest)")
      }
      let readMaxID = replica.readMaxIDs[chatID, default: 0]
      if readMaxID != chat.readMaxID {
        fail("dialog.readMaxId", "chat \(chatID): client \(readMaxID), server \(chat.readMaxID)")
      }
      let unread = chat.unreadCount(selfID: Self.selfID)
      if replica.unreadCounts[chatID, default: 0] != unread {
        fail(
          "dialog.unread",
          "chat \(chatID): client \(replica.unreadCounts[chatID, default: 0]), server \(unread), " +
            "read through \(chat.readMaxID)"
        )
      }
    }
  }

  private func readReplica() async throws -> SyncReplica {
    try await database.reader.read { db in
      var replica = SyncReplica()
      replica.lastSyncDate = try DbGlobalSyncState.fetchOne(db)?.lastSyncDate ?? 0
      let states = try DbBucketState.fetchAll(db)
      for bucket in [SyncServerModel.Bucket.user] + Self.chatIDs.map({ .chat($0) }) {
        let key = bucket.key
        let state = states.first { $0.bucketType == key.getBucket() && $0.entityId == key.getEntityId() }
        replica.cursors[bucket] = state?.seq ?? 0
      }
      for chat in try InlineKit.Chat.fetchAll(db) {
        replica.titles[chat.id] = chat.title
        replica.lastMessageIDs[chat.id] = chat.lastMsgId
      }
      for dialog in try InlineKit.Dialog.fetchAll(db) {
        guard let chatID = dialog.chatId else { continue }
        replica.readMaxIDs[chatID] = dialog.readInboxMaxId
        replica.unreadCounts[chatID] = dialog.unreadCount
      }
      for message in try InlineKit.Message.fetchAll(db) {
        replica.messages[message.chatId, default: [:]][message.messageId] = message.text ?? ""
      }
      return replica
    }
  }

  // MARK: - Helpers

  private func pick<T>(_ items: [T]) -> T {
    items[rng.int(0 ... items.count - 1)]
  }

  private func text() -> String {
    textNumber += 1
    return "text \(textNumber)"
  }

  private func note(_ line: String) {
    trace.append(line)
  }

  private func fail(_ rule: String, _ detail: String) {
    divergences.append(SyncDivergence(rule: rule, detail: detail))
    note("FAILED \(rule): \(detail)")
  }

  private func describe(_ update: InlineProtocol.Update) -> String {
    let kind = RealtimeUpdateDiagnostics.kind(of: update.update)
    switch update.update {
      case let .chatHasNewUpdates(hint)?:
        return "\(kind) chat \(hint.peerID.chat.chatID) through \(hint.updateSeq)"
      case let .newMessage(new)?:
        return "\(kind) chat \(new.message.chatID) message \(new.message.id) seq \(update.seq)"
      case let .updateReadMaxID(read)?:
        return "\(kind) chat \(read.peerID.chat.chatID) through \(read.readMaxID) unread \(read.unreadCount)"
      default:
        return "\(kind) seq \(update.seq)"
    }
  }
}

/// The shipping apply layer, counting what reaches it. With the planted bug, every third catch-up page
/// commits its cursor and loses its rows.
private actor ObservedApply: ApplyUpdates {
  private let inner: InlineApplyUpdates
  private let dropsRowsOfEveryThirdPage: Bool
  private(set) var catchUpPages = 0
  private(set) var liveCommits = 0

  init(inner: InlineApplyUpdates, dropsRowsOfEveryThirdPage: Bool) {
    self.inner = inner
    self.dropsRowsOfEveryThirdPage = dropsRowsOfEveryThirdPage
  }

  func apply(
    updates: [InlineProtocol.Update], source: UpdateApplySource, sidecars: InlineProtocol.UpdateSidecars?
  ) async -> UpdateApplyResult {
    await inner.apply(updates: updates, source: source, sidecars: sidecars)
  }

  func apply(
    updates: [InlineProtocol.Update], source: UpdateApplySource, sidecars: InlineProtocol.UpdateSidecars?,
    bucketCommit: UpdateBucketCommit?, mutationToken: AuthAccountMutationToken?
  ) async -> UpdateApplyResult {
    var kept = updates
    if bucketCommit != nil, !updates.isEmpty {
      if source == .syncCatchup {
        catchUpPages += 1
        if dropsRowsOfEveryThirdPage, catchUpPages.isMultiple(of: 3) { kept = [] }
      } else {
        liveCommits += 1
      }
    }
    return await inner.apply(
      updates: kept, source: source, sidecars: sidecars, bucketCommit: bucketCommit, mutationToken: mutationToken
    )
  }
}

/// Asks the server for the unread counts the client can't tell, as `ReadStateSync` does: again until an
/// answer was taken at the point the client is at. It tries sooner than the app, and does not give up.
private actor UnreadChecks {
  private let database: AppDatabase
  private let server: SyncServerModel
  private var waiting = Set<InlineKit.Peer>()
  private var running: [InlineKit.Peer: Task<Void, Never>] = [:]
  private(set) var requested = 0

  init(database: AppDatabase, server: SyncServerModel) {
    self.database = database
    self.server = server
  }

  var isIdle: Bool { running.isEmpty }

  func request(_ peer: InlineKit.Peer) {
    requested += 1
    waiting.insert(peer)
    guard running[peer] == nil else { return }
    running[peer] = Task { await self.run(peer) }
  }

  func stop() async {
    let tasks = Array(running.values)
    for task in tasks { task.cancel() }
    for task in tasks { await task.value }
  }

  private func run(_ peer: InlineKit.Peer) async {
    // A question that comes up while one is answered needs an answer of its own.
    var delay = 1
    while waiting.remove(peer) != nil, !Task.isCancelled {
      if await ask(peer) {
        delay = 1
      } else {
        // The answer is about a point this client isn't at. After a lost push it doesn't know, and only the
        // next connection tells it. Asking all the time until then would never let `drain` see quiet.
        waiting.insert(peer)
        try? await Task.sleep(for: .milliseconds(delay))
        delay = min(delay * 2, 64)
      }
    }
    running[peer] = nil
  }

  private func ask(_ peer: InlineKit.Peer) async -> Bool {
    do {
      let admission = try await database.dbWriter.write { db in
        try GetChatTransaction.captureAdmission(db, peer: peer)
      }
      let input = InlineProtocol.GetChatInput.with { $0.peerID = peer.toInputPeer() }
      guard case let .getChat(response)? = try await server.callRpc(
        method: .getChat, input: .getChat(input), timeout: nil
      ) else { return false }
      return try await database.dbWriter.write { db in
        try GetChatTransaction.apply(response, context: .init(peer: peer, admissionToken: admission), db: db)
        return try InlineKit.Dialog.hasServerCount(db, peerId: peer, from: response)
      }
    } catch {
      return false
    }
  }
}
