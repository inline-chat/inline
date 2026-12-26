import InlineProtocol

/// A bucket's durable position.
public struct Cursor: Hashable, Sendable {
  public var seq: Int64
  /// Unix seconds.
  public var date: Int64

  public init(seq: Int64 = 0, date: Int64 = 0) {
    self.seq = seq
    self.date = date
  }
}

/// Why a bucket is rebuilt from a snapshot.
public enum RepairReason: Sendable {
  /// Too far behind to replay.
  case tooLong
  /// The server skipped a change that only a snapshot shows.
  case skipped
  /// The store said a change can never be applied.
  case refused
  /// A new account (``SyncConfig/Bootstrap/snapshot``).
  case bootstrap
  /// The server's date went back: its history before our checkpoint cannot be
  /// trusted to list what we missed.
  case serverRewound
}

/// Identity of one request or store operation. Answers carry it back. Each
/// engine tags its IDs with a random instance, so an answer meant for one that
/// was replaced is ignored rather than taken for a new one.
public struct OperationID: Hashable, Sendable {
  public var instance: UInt32
  public var serial: UInt64

  public init(instance: UInt32, serial: UInt64) {
    self.instance = instance
    self.serial = serial
  }
}

/// A write for the store. Every one is one transaction, and names the cursor it
/// expects so a stale writer is refused inside it.
public enum StoreWrite: Sendable {
  /// Apply these updates and move the cursor to `through`, together.
  case apply(
    BucketKey,
    fetched: Bool,
    expected: Cursor,
    through: Cursor,
    updates: [Update],
    sidecars: UpdateSidecars?
  )
  /// Apply unsequenced updates.
  case applyDirect([Update])
  /// Rebuild the bucket from a snapshot covering at least `target`.
  case repair(BucketKey, expected: Cursor, target: Cursor, reason: RepairReason)
  /// Start the bucket at this position.
  case seed(BucketKey, expected: Cursor, cursor: Cursor)
  /// Save the discovery checkpoint.
  case saveCheckpoint(date: Int64)
}

/// The store's answer.
public enum StoreResult: Equatable, Sendable {
  /// A write without a cursor is durable.
  case done
  /// The write is durable and the cursor is here. `probe` asks for one more
  /// fetch: a snapshot was taken after its cursor.
  case committed(Cursor, probe: Bool)
  /// Nothing was written: the durable cursor was not the expected one.
  case conflict(current: Cursor)
  /// Not written (rolled back). For ``StoreWrite/applyDirect(_:)``, a failure
  /// that is not permanent makes sync look for what the updates were about.
  case failed(permanent: Bool)
}

/// Problems sync recovers from by retrying.
public enum SyncProblem: Hashable, Sendable {
  case requestFailed
  /// The server sent something inconsistent: what, in words for a log.
  case malformed(String)
  /// The final page stayed behind a hinted target.
  case behindTarget
  case storeFailed
  /// The store said the write will never succeed.
  case storeRefused
  /// A live update contradicted another at the same sequence, or the page.
  case liveConflict
  /// The bucket was retired: access lost or its repair cannot succeed.
  case retired

  /// Without the details.
  public var name: String {
    switch self {
    case .requestFailed: "requestFailed"
    case .malformed: "malformed"
    case .behindTarget: "behindTarget"
    case .storeFailed: "storeFailed"
    case .storeRefused: "storeRefused"
    case .liveConflict: "liveConflict"
    case .retired: "retired"
    }
  }
}

public struct SyncConfig: Sendable {
  /// How an account without a checkpoint starts.
  public enum Bootstrap: Sendable {
    /// Replay the user bucket from its cursor.
    case replay
    /// Build the account from a snapshot (a ``StoreWrite/repair(_:expected:target:reason:)``
    /// of the user bucket), then continue from the position captured before it.
    case snapshot
  }

  /// Whether to follow the account's updates at all. A short-lived process that
  /// only makes calls does not.
  public var isEnabled = true
  /// Updates per `getUpdates` page.
  public var pageLimit: Int32 = 100
  /// Bucket fetches and repairs in flight at once.
  public var maxConcurrentFetches = 4
  /// Subtracted from the discovery checkpoint, in seconds, so updates dated just
  /// before it are rediscovered.
  public var checkpointSafetyGap: Int64 = 15
  /// How long a gap in live updates waits for late arrivals before fetching.
  public var gapGrace: Millis = 300
  /// Live updates buffered per bucket before the buffer is dropped in favor of a
  /// fetch.
  public var liveBufferLimit = 1024
  /// Retries when a final page is still behind a hinted target.
  public var behindTargetRetries = 3
  /// Delay between those retries.
  public var behindTargetDelay: Millis = 250
  /// First retry delay after a failure; doubles up to `retryMax`.
  public var retryBase: Millis = 1000
  /// Longest retry delay for ordinary failures.
  public var retryMax: Millis = 5000
  /// Failures in a row after which a bucket (or discovery) stops counting as
  /// catching up and retries more slowly.
  public var stalledAfter = 5
  /// Longest retry delay once stalled. Somebody who waits for the bucket shortens
  /// it.
  public var stalledRetryMax: Millis = 30000
  /// Retry delay when the server says to slow down without a hint.
  public var rateLimitedDelay: Millis = 60000
  public var bootstrap = Bootstrap.replay

  public init() {}
}

/// What was durable when the process last ran.
public struct RestoredState: Sendable {
  /// The discovery checkpoint, in Unix seconds; 0 for an account never synced.
  public var lastSyncDate: Int64
  public var cursors: [BucketKey: Cursor]
  /// Known DMs.
  public var directChats: [(chatID: Int64, userID: Int64)]

  public init(
    lastSyncDate: Int64 = 0,
    cursors: [BucketKey: Cursor] = [:],
    directChats: [(chatID: Int64, userID: Int64)] = []
  ) {
    self.lastSyncDate = lastSyncDate
    self.cursors = cursors
    self.directChats = directChats
  }
}

/// Where a bucket stands.
public struct BucketPosition: Sendable {
  public var bucket: BucketKey
  public var cursor: Cursor
  /// A request or a repair is under way.
  public var isFetching: Bool
  /// It is known to be behind.
  public var needsFetch: Bool
}

/// Update sync as one synchronous owner.
///
/// It decides which buckets to fetch, when a page or a run of live updates may
/// be applied, when a bucket must be rebuilt from a snapshot, and when the
/// discovery checkpoint may move. It never sends a request or writes a row
/// itself.
///
/// Rules it keeps:
/// - A bucket's cursor moves only when the store reports the write committed.
/// - Every sequence in a page is accounted for exactly once.
/// - Live updates are an optimization: contiguous runs apply at once, a gap
///   waits a brief grace period for late arrivals, then fetches.
/// - Fetch capacity is shared (the user bucket first, then round robin);
///   ordering only comes from each bucket's own sequence.
/// - A failure keeps the bucket's demand and retries with jittered backoff. A
///   bucket that keeps failing retries ever more slowly and no longer counts as
///   catching up: one bad bucket never leaves the app "updating".
/// - A DM has one bucket, named by the other user. Updates that name it by its
///   chat are matched through the pairs the host and the traffic supply.
struct SyncEngine {
  enum Input {
    /// The session is open: discovery runs and fetches may go out.
    case connected
    /// The session is gone: what was in flight is asked again later.
    case disconnected
    case live([Update])
    /// Look for missed updates now.
    case discover
    /// Start the user bucket at the server's current position instead of
    /// replaying it. Before the first `connected`, that connection seeds instead
    /// of discovering.
    case seedCurrent
    /// The account lost access to this bucket: stop catching it up.
    case retire(BucketKey)
    /// Somebody waits for this bucket to reach `through`.
    case catchUp(BucketKey, through: Int64)
    /// Something other than sync moved this bucket's durable cursor: a loaded
    /// snapshot advanced it, or the bucket was deleted and starts over.
    case moved(BucketKey, Cursor)
    /// This chat is a DM with this user.
    case directChat(chatID: Int64, userID: Int64)
    case response(OperationID, Response)
    case stored(OperationID, StoreResult)
    case timeout
  }

  enum Request {
    case updatesState(GetUpdatesStateInput)
    case updates(GetUpdatesInput)
  }

  enum Response {
    case updatesState(GetUpdatesStateResult)
    case updates(GetUpdatesResult)
    case failed(Failure)
  }

  enum Failure: Equatable {
    /// Try again.
    case transient
    /// The server asked to slow down.
    case rateLimited(retryAfter: Millis?)
    /// The bucket is not ours (any more).
    case rejected
  }

  enum Output {
    case request(OperationID, Request)
    case store(OperationID, StoreWrite)
    case problem(BucketKey?, SyncProblem)
  }

  private struct Repair {
    var target: Cursor
    var reason: RepairReason
  }

  private struct Pass {
    /// Stop once the cursor reaches this; `nil` runs until a final page.
    var end: Int64?
    /// Latest demand this pass satisfies when it ends.
    var serving: UInt64
    var behindAttempts = 0
  }

  /// A page requested ahead of the commit it follows.
  private struct Next {
    var id: OperationID
    /// Its answer, once here.
    var answer: Response?
  }

  private enum Work {
    case idle
    case fetching(OperationID)
    /// `through` is the cursor the write moves to; `page` is whether the page was
    /// final when the write is one of the current pass.
    case applying(OperationID, through: Cursor, page: Bool?)
    case repairing(OperationID)

    var isIdle: Bool {
      if case .idle = self { true } else { false }
    }
  }

  /// Live updates past the cursor, by sequence.
  private struct Buffer {
    private(set) var updates: [Update] = []

    var isEmpty: Bool { updates.isEmpty }
    var count: Int { updates.count }
    var first: Int64? { updates.first.map { Int64($0.seq) } }
    var last: Int64? { updates.last.map { Int64($0.seq) } }

    /// Where `seq` is, or would go.
    private func position(of seq: Int64) -> Int {
      // Almost always at the end.
      var low = 0
      var high = updates.count
      if let last, last < seq { return high }
      while low < high {
        let middle = (low + high) / 2
        if updates[middle].seq < seq { low = middle + 1 } else { high = middle }
      }
      return low
    }

    subscript(seq: Int64) -> Update? {
      let position = position(of: seq)
      guard position < updates.count, updates[position].seq == seq else { return nil }
      return updates[position]
    }

    mutating func insert(_ update: Update) {
      updates.insert(update, at: position(of: Int64(update.seq)))
    }

    mutating func removeAll() {
      updates.removeAll()
    }

    mutating func remove(through seq: Int64) {
      guard let first, first <= seq else { return }
      updates.removeFirst(position(of: seq + 1))
    }

    /// The updates right after `cursor` without a gap.
    func run(after cursor: Int64) -> ArraySlice<Update> {
      guard first == cursor + 1 else { return [] }
      var next = cursor + 1
      return updates.prefix { update in
        defer { next += 1 }
        return update.seq == next
      }
    }
  }

  private struct Bucket {
    var cursor = Cursor()
    var buffer = Buffer()
    /// Highest hinted sequence.
    var target: Int64 = 0
    /// Latest-demand counters: demand is met once `served` reaches `wanted`.
    var latestWanted: UInt64 = 0
    var latestServed: UInt64 = 0
    /// An authoritative fetch in progress.
    var pass: Pass?
    /// A repair the bucket needs before anything else.
    var repair: Repair?
    var work = Work.idle
    /// While a page commits, the one after it.
    var next: Next?
    /// When a gap in the buffer was first seen.
    var gapSince: Millis?
    /// Network work waits until then after a failure.
    var retryAt: Millis?
    /// The server asked for that wait: nothing shortens it.
    var limited = false
    /// Somebody waits for this bucket: it goes before the others.
    var urgent = false
    /// Writes of live data wait until then after a store failure.
    var writeRetryAt: Millis?
    /// Temporary store failures in a row. Kept apart from `failures`, which
    /// counts fetches: a commit ends the one and says nothing about the other.
    var writeFailures = 0
    var failures = 0

    var wantsFetch: Bool { target > cursor.seq || latestWanted > latestServed }

    /// Whether it may start something. Until the account's first snapshot is here,
    /// that is only what somebody waits for, the snapshot included.
    func mayStart(_ key: BucketKey, bootstrapping: Bool) -> Bool {
      work.isIdle && (!bootstrapping || repair != nil || urgent && key != .user)
    }
    var hasGap: Bool { buffer.first.map { $0 > cursor.seq + 1 } ?? false }
    var hasRun: Bool { buffer.first == cursor.seq + 1 }

    var isBusy: Bool {
      !work.isIdle || pass != nil || repair != nil || wantsFetch || !buffer.isEmpty
    }

    var usesCapacity: Bool {
      switch work {
      case .fetching, .repairing: true
      case .applying: next.map { $0.answer == nil } ?? false
      case .idle: false
      }
    }
  }

  private enum Owner {
    case bucket(BucketKey)
    case discovery
    case seed
    case direct
    case checkpoint(date: Int64)
  }

  private enum Target {
    case through(Int64)
    case latest(UInt64)
  }

  private struct Discovery {
    enum Phase: Equatable {
      case idle
      /// `getUpdatesState` is in flight; hints arriving now belong to the round.
      case requested
      /// Waiting for every target, then the checkpoint.
      case waiting(candidate: Int64)
      case saving(candidate: Int64)

      var tag: Int {
        switch self {
        case .idle: 0
        case .requested: 1
        case .waiting: 2
        case .saving: 3
        }
      }
    }

    var phase = Phase.idle
    var targets: [BucketKey: Target] = [:]
    var hinted = false
    /// Another round was asked for while this one ran.
    var again = false
    var retryAt: Millis?
    /// The server asked for that wait: nothing shortens it.
    var limited = false
    var failures = 0
    /// How often, since the last round that got everything, the server promised an
    /// update and did not show it.
    var brokenPromises = 0
    /// The server's date is behind our checkpoint: this round may move it back,
    /// once the account is rebuilt.
    var rewound = false

    var isOpen: Bool { phase.tag == 1 || phase.tag == 2 }
  }

  private let config: SyncConfig
  private var random: CoreRandom
  private var now: Millis
  private var online = false
  /// The committed discovery checkpoint.
  private(set) var lastSyncDate: Int64
  private var directChats: DirectChats
  private var buckets: [BucketKey: Bucket]
  /// The buckets with anything going on. Everything that runs per input looks
  /// only at these: an account may have thousands of quiet ones.
  private var active: Set<BucketKey> = []
  /// A new account's snapshot is not in yet; no bucket has a place to start from.
  private var bootstrapping: Bool
  private var discovery = Discovery()
  /// Seed on the next connection instead of discovering.
  private var seedPending = false
  private var seeding = false
  private var owners: [OperationID: Owner] = [:]
  private let instance: UInt32
  private var nextSerial: UInt64 = 1
  /// Where the next round-robin scan starts.
  private var rotation: BucketKey?
  private var direct: [Update] = []
  /// Whether any bucket has unmet demand or discovery has not settled, and it is
  /// getting somewhere.
  private(set) var isCatchingUp = false
  private var queue = Queue<Output>()

  /// Starts from durable state. Nothing is sent until `connected`.
  init(config: SyncConfig, restored: RestoredState, now: Millis, random: CoreRandom) {
    self.config = config
    self.random = random
    self.now = now
    instance = self.random.nextUInt32()
    lastSyncDate = restored.lastSyncDate
    directChats = DirectChats(restored.directChats)
    buckets = restored.cursors.mapValues { Bucket(cursor: $0) }
    bootstrapping = restored.lastSyncDate == 0 && config.bootstrap == .snapshot
  }

  // MARK: - Interface

  var positions: [BucketPosition] {
    buckets.map { key, bucket in
      BucketPosition(
        bucket: key,
        cursor: bucket.cursor,
        isFetching: !bucket.work.isIdle || bucket.pass != nil,
        needsFetch: bucket.wantsFetch
      )
    }
  }

  mutating func handle(_ input: Input, now time: Millis) {
    now = max(now, time)
    guard config.isEnabled else { return }
    switch input {
    case .connected: connected()
    case .disconnected: disconnected()
    case let .live(updates): live(updates)
    case .discover: discover()
    case .seedCurrent:
      seedPending = true
      if online { seed() }
    case let .retire(key): retire(key)
    case let .catchUp(key, through):
      let key = directChats.canonical(key)
      hint(key, through)
      touch(key) { [stalledAfter = config.stalledAfter] bucket in
        bucket.urgent = true
        // Somebody waits now, and trouble that lasted may be over.
        if bucket.failures >= stalledAfter, !bucket.limited { bucket.retryAt = nil }
      }
    case let .moved(key, cursor): moved(key, cursor)
    case let .directChat(chatID, userID): pair(chatID: chatID, userID: userID)
    case let .response(id, response): answered(id, response)
    case let .stored(id, result): stored(id, result)
    case .timeout: break
    }
    pump()
    updateStatus()
  }

  mutating func takeOutput() -> Output? {
    queue.popFirst()
  }

  /// Outputs waiting to be taken, after the first `offset`.
  func outputs(from offset: Int) -> ArraySlice<Output> {
    queue.suffix(from: offset)
  }

  /// The bucket's one name: a DM can also be named by its chat.
  func canonical(_ key: BucketKey) -> BucketKey {
    directChats.canonical(key)
  }

  /// A bucket's committed cursor.
  func cursor(_ key: BucketKey) -> Cursor {
    buckets[directChats.canonical(key)]?.cursor ?? Cursor()
  }

  // MARK: - Inputs

  private mutating func connected() {
    online = true
    // A new connection gets a fresh round: one still waiting on a bucket that
    // keeps failing must not hold discovery back. The owner's reconnect already
    // was its backoff.
    if !discovery.limited { discovery.retryAt = nil }
    discovery.failures = 0
    discovery.brokenPromises = 0
    for key in active where buckets[key]?.limited == false {
      buckets[key]!.retryAt = nil
      buckets[key]!.failures = 0
      buckets[key]!.writeFailures = 0
    }
    if discovery.isOpen { closeRound() }
    if seedPending { seed() } else { discover() }
  }

  /// Looks at the bucket from now on until it is quiet again.
  @discardableResult
  private mutating func touch<Result>(_ key: BucketKey, _ body: (inout Bucket) -> Result) -> Result {
    active.insert(key)
    return body(&buckets[key, default: Bucket()])
  }

  private mutating func forgetOwners(where matches: (Owner) -> Bool) {
    owners = owners.filter { !matches($0.value) }
  }

  /// Learns that a DM's two names are one bucket. If the chat's own name had
  /// one, whatever it was after is wanted from the real one.
  private mutating func pair(chatID: Int64, userID: Int64) {
    guard directChats.insert(chatID: chatID, userID: userID) else { return }
    let raw = BucketKey.chat(.chat(chatID))
    active.remove(raw)
    guard let old = buckets.removeValue(forKey: raw) else { return }
    let held = discovery.targets.removeValue(forKey: raw) != nil
    if old.isBusy || held {
      hint(.chat(.user(userID)), nil)
    }
  }

  private mutating func moved(_ key: BucketKey, _ cursor: Cursor) {
    let key = directChats.canonical(key)
    switch buckets[key]?.work {
    // The write in flight finds out by itself and reports a conflict.
    case .applying, .repairing:
      active.insert(key)
      return
    // A page for the old position is of no use.
    case let .fetching(id):
      buckets[key]!.work = .idle
      owners[id] = nil
    case .idle, nil:
      break
    }
    touch(key) { bucket in
      bucket.cursor = cursor
      bucket.buffer.remove(through: cursor.seq)
      bucket.gapSince = nil
      if let end = bucket.pass?.end, cursor.seq >= end { bucket.pass = nil }
      if let repair = bucket.repair, cursor.seq >= repair.target.seq { bucket.repair = nil }
    }
  }

  private mutating func disconnected() {
    online = false
    // Requests are reads: whatever was in flight is asked again later. Repairs
    // and writes are store work and keep running.
    for key in active {
      switch buckets[key]?.work {
      case let .fetching(id):
        owners[id] = nil
        buckets[key]!.work = .idle
      case .applying:
        if let next = buckets[key]!.next, next.answer == nil {
          owners[next.id] = nil
          buckets[key]!.next = nil
        }
      case .repairing, .idle, nil:
        break
      }
    }
    forgetOwners { owner in
      switch owner {
      case .discovery, .seed: true
      default: false
      }
    }
    if discovery.phase == .requested {
      discovery.phase = .idle
      discovery.again = true
    }
    if seeding {
      seeding = false
      seedPending = true
    }
  }

  private mutating func live(_ updates: [Update]) {
    for update in updates {
      if let chat = update.directChat {
        pair(chatID: chat.chatID, userID: chat.userID)
      }
      let routing = Routing(update, directChats: directChats) { buckets[.chat(.chat($0))] != nil }
      switch routing {
      case let .hint(key, target): hint(key, target)
      case let .sequenced(key, seq): buffer(key, seq, update)
      case .direct: direct.append(update)
      // Its bucket is unknown to this build; discovery finds it.
      case .unknown: discover()
      case .ignore: break
      }
    }
  }

  private mutating func hint(_ key: BucketKey, _ target: Int64?) {
    let observed: Target = touch(key) { bucket in
      if let target {
        bucket.target = max(bucket.target, target)
        return .through(target)
      }
      bucket.latestWanted += 1
      return .latest(bucket.latestWanted)
    }
    guard discovery.isOpen else { return }
    discovery.hinted = true
    // A latest demand needs a full pass, which covers any sequence.
    discovery.targets[key] = switch (discovery.targets[key], observed) {
    case let (.latest(a), .latest(b)): .latest(max(a, b))
    case let (.latest(a), .through): .latest(a)
    case let (.through(a), .through(b)): .through(max(a, b))
    default: observed
    }
  }

  private mutating func buffer(_ key: BucketKey, _ seq: Int64, _ update: Update) {
    let conflict = touch(key) { [now, limit = config.liveBufferLimit] bucket in
      guard seq > bucket.cursor.seq else { return false }
      if let existing = bucket.buffer[seq] {
        if existing.hasSameEffect(as: update) { return false }
        // Two different effects claim one sequence: trust neither copy.
        bucket.buffer.removeAll()
        bucket.target = max(bucket.target, seq)
        return true
      }
      bucket.buffer.insert(update)
      if bucket.buffer.count > limit {
        // The buffer is an optimization; the demand is not.
        bucket.target = max(bucket.target, bucket.buffer.last ?? seq)
        bucket.buffer.removeAll()
      }
      bucket.gapSince = bucket.hasGap ? bucket.gapSince ?? now : nil
      return false
    }
    if conflict { queue.append(.problem(key, .liveConflict)) }
  }

  // MARK: - Discovery

  private mutating func discover() {
    // The user bucket is always caught up as part of discovery. A new account's
    // is built from the position discovery returns.
    if !bootstrapping {
      touch(.user) { $0.latestWanted += 1 }
    }
    guard discovery.phase == .idle else {
      discovery.again = true
      return
    }
    discovery.targets.removeAll()
    awaitUser()
    discovery.hinted = false
    discovery.again = false
    discovery.rewound = false
    requestDiscovery()
  }

  /// The open round waits for the user bucket's newest state.
  private mutating func awaitUser() {
    discovery.targets[.user] = .latest(touch(.user) { $0.latestWanted })
  }

  private mutating func requestDiscovery() {
    guard online, discovery.retryAt.map({ $0 <= now }) ?? true else {
      discovery.again = true
      return
    }
    discovery.retryAt = nil
    var input = GetUpdatesStateInput()
    if lastSyncDate > 0 { input.date = lastSyncDate }
    let id = operation(.discovery)
    discovery.phase = .requested
    queue.append(.request(id, .updatesState(input)))
  }

  private mutating func seed() {
    guard online, !seeding else { return }
    seedPending = false
    seeding = true
    queue.append(.request(operation(.seed), .updatesState(GetUpdatesStateInput())))
  }

  private mutating func answered(_ id: OperationID, _ response: Response) {
    guard let owner = owners.removeValue(forKey: id) else { return }
    switch owner {
    case let .bucket(key):
      if buckets[key]?.next?.id == id {
        buckets[key]!.next!.answer = response
      } else {
        bucketAnswered(key, id, response)
      }
    case .discovery:
      discoveryAnswered(response)
    case .seed:
      seeding = false
      if case let .updatesState(state) = response, state.hasSeq, state.seq >= 0 {
        seed(at: Cursor(seq: Int64(state.seq), date: state.date))
      }
      // Catch up from the seeded position; the user fetch waits for the seed to
      // commit. Without a position to start from, catch up the normal way.
      discover()
    case .direct, .checkpoint:
      break
    }
  }

  private mutating func seed(at position: Cursor) {
    let (expected, isFree) = touch(.user) { ($0.cursor, $0.work.isIdle && $0.pass == nil) }
    if position.seq > expected.seq, isFree {
      let cursor = Cursor(seq: position.seq, date: max(expected.date, position.date))
      let id = operation(.bucket(.user))
      buckets[.user]!.work = .applying(id, through: cursor, page: nil)
      queue.append(.store(id, .seed(.user, expected: expected, cursor: cursor)))
    }
    let date = position.date - config.checkpointSafetyGap
    if date > lastSyncDate { saveCheckpoint(date) }
  }

  private mutating func discoveryAnswered(_ response: Response) {
    switch response {
    case let .updatesState(state):
      discovery.failures = 0
      discovery.limited = false
      let position = Cursor(seq: Int64(state.seq), date: state.date)
      if bootstrapping {
        repairAccount(position, .bootstrap)
        discovery.phase = .waiting(candidate: state.date)
      } else if state.date < lastSyncDate {
        // What the server lists as changed cannot be trusted.
        discovery.rewound = true
        repairAccount(position, .serverRewound)
        discovery.phase = .waiting(candidate: state.date)
      } else if !(state.hasUpdatesFound && !state.updatesFound), !discovery.hinted {
        // The server pushes every hint before it answers, so the round has seen
        // them all. Without one, nothing qualifies the checkpoint and the round
        // closes.
        discovery.phase = .idle
      } else {
        discovery.phase = .waiting(candidate: state.date)
      }
    case let .failed(failure):
      discovery.phase = .idle
      discovery.again = true
      discovery.failures += 1
      if case .rateLimited = failure { discovery.limited = true } else { discovery.limited = false }
      discovery.retryAt = now + retryDelay(discovery.failures, failure)
      queue.append(.problem(nil, .requestFailed))
    // A response of the wrong kind is a broken host.
    case .updates:
      discovery.phase = .idle
      discovery.again = true
    }
  }

  /// Rebuilds the account from a snapshot taken at or after `target`.
  private mutating func repairAccount(_ target: Cursor, _ reason: RepairReason) {
    touch(.user) { user in
      user.repair = Repair(
        target: Cursor(seq: max(target.seq, user.cursor.seq), date: max(target.date, user.cursor.date)),
        reason: reason
      )
      // Whatever happened while the snapshot was taken is fetched after it.
      user.latestWanted += 1
    }
    awaitUser()
  }

  // MARK: - Pages

  private mutating func bucketAnswered(_ key: BucketKey, _ id: OperationID, _ response: Response) {
    switch response {
    case let .updates(result):
      page(key, id, result)
    case let .failed(failure):
      if case .fetching(id) = buckets[key]?.work { buckets[key]!.work = .idle }
      if failure == .rejected {
        retire(key)
      } else {
        bucketFailed(key, .requestFailed, failure)
      }
    case .updatesState:
      buckets[key]?.work = .idle
      bucketFailed(key, .malformed("unexpected response kind"))
    }
  }

  private mutating func page(_ key: BucketKey, _ id: OperationID, _ response: GetUpdatesResult) {
    guard case .fetching(id) = buckets[key]?.work else { return }
    buckets[key]!.work = .idle
    let start = buckets[key]!.cursor
    let page: UpdatePage
    do {
      page = try UpdatePage(from: start.seq, response)
    } catch let malformed {
      return bucketFailed(key, .malformed("\(malformed.reason)"))
    }
    switch page {
    case let .repair(through, date, reason):
      buckets[key]!.repair = Repair(
        target: Cursor(seq: through, date: max(start.date, date)),
        reason: reason
      )
    case var .apply(content):
      // The page is the authority: live copies it covers are dropped, and one
      // that contradicts it is reported. Only a live copy that says more than the
      // server stored takes its place.
      var conflict = false
      var index = 0
      for live in buckets[key]!.buffer.updates where live.seq > start.seq && live.seq <= content.through {
        if content.skipped.contains(Int64(live.seq)) { conflict = true }
        while index < content.updates.count, content.updates[index].seq < live.seq { index += 1 }
        guard index < content.updates.count, content.updates[index].seq == live.seq else { continue }
        if content.updates[index].contradicts(live) {
          conflict = true
        } else if live.isStoredWithoutSecrets {
          content.updates[index] = live
        }
      }
      buckets[key]!.buffer.remove(through: content.through)
      if conflict { queue.append(.problem(key, .liveConflict)) }
      if content.through == start.seq {
        return pageDone(key, isFinal: content.isFinal, progressed: false)
      }
      let through = Cursor(
        seq: content.through,
        date: max(start.date, content.date, latestDate(content.updates))
      )
      let write = operation(.bucket(key))
      buckets[key]!.work = .applying(write, through: through, page: content.isFinal)
      queue.append(.store(write, .apply(
        key,
        fetched: true,
        expected: start,
        through: through,
        updates: content.updates,
        sidecars: content.sidecars
      )))
      if !content.isFinal { askAhead(key, start: through.seq) }
    }
  }

  /// Asks for the page after the one being committed, when the pass goes on past
  /// it: on a long catch-up the network, not the disk, sets the pace.
  private mutating func askAhead(_ key: BucketKey, start: Int64) {
    let end = buckets[key]?.pass?.end
    guard online, end.map({ $0 > start }) ?? true, inFlight < max(config.maxConcurrentFetches, 1)
    else { return }
    buckets[key]!.next = Next(id: requestPage(key, start: start, end: end))
  }

  private mutating func requestPage(_ key: BucketKey, start: Int64, end: Int64?) -> OperationID {
    let id = operation(.bucket(key))
    queue.append(.request(id, .updates(.with {
      $0.bucket = key.bucket
      $0.startSeq = start
      $0.totalLimit = 10000
      $0.seqEnd = end ?? 0
      $0.limit = config.pageLimit
    })))
    return id
  }

  /// After a page (or an empty response) of the current pass.
  private mutating func pageDone(_ key: BucketKey, isFinal: Bool, progressed: Bool) {
    guard var pass = buckets[key]?.pass else { return }
    if let end = pass.end, buckets[key]!.cursor.seq >= end {
      return finishPass(key)
    }
    if isFinal {
      guard let end = pass.end else { return finishPass(key) }
      // The server says it has nothing more, yet a hint promised more: its write
      // may not be visible yet.
      if progressed { pass.behindAttempts = 0 }
      pass.behindAttempts += 1
      if pass.behindAttempts <= config.behindTargetRetries {
        buckets[key]!.pass = pass
        buckets[key]!.retryAt = now + config.behindTargetDelay
        return
      }
      buckets[key]!.pass = nil
      buckets[key]!.buffer.removeAll()
      buckets[key]!.gapSince = nil
      // Before the first snapshot, the server lists nothing as changed, so whoever
      // waits is served by asking on.
      if !(bootstrapping && buckets[key]!.urgent) {
        // Give up on this hint and the live copies past it; another look brings
        // them back.
        if buckets[key]!.target <= end { buckets[key]!.target = buckets[key]!.cursor.seq }
        lookAgain(for: key)
      }
      return bucketFailed(key, .behindTarget)
    }
    if !progressed {
      buckets[key]!.pass = nil
      return bucketFailed(key, .malformed("non-final page made no progress"))
    }
    buckets[key]!.pass = pass
  }

  private mutating func finishPass(_ key: BucketKey) {
    guard buckets[key] != nil else { return }
    if let pass = buckets[key]!.pass {
      buckets[key]!.latestServed = max(buckets[key]!.latestServed, pass.serving)
      buckets[key]!.pass = nil
    }
    buckets[key]!.failures = 0
    buckets[key]!.retryAt = nil
    buckets[key]!.limited = false
    // Someone may have asked for more than this pass was for.
    buckets[key]!.urgent = buckets[key]!.urgent && buckets[key]!.wantsFetch
  }

  // MARK: - Writes

  private mutating func stored(_ id: OperationID, _ result: StoreResult) {
    guard let owner = owners.removeValue(forKey: id) else { return }
    switch owner {
    case let .bucket(key):
      bucketStored(key, id, result)
    // Only a discovery round moves the checkpoint: an unsequenced update's date
    // says nothing about buckets whose live updates were lost.
    case .direct:
      if case let .failed(permanent) = result {
        queue.append(.problem(nil, permanent ? .storeRefused : .storeFailed))
        if !permanent { discover() }
      }
    case let .checkpoint(date):
      if case .failed = result {
        // Keep the round; it saves again after a delay.
        if case let .saving(candidate) = discovery.phase {
          discovery.phase = .waiting(candidate: candidate)
          discovery.failures += 1
          discovery.retryAt = now + retryDelay(discovery.failures, .transient)
        }
      } else {
        lastSyncDate = date
        if case .saving = discovery.phase {
          discovery.phase = .idle
          discovery.targets.removeAll()
          discovery.failures = 0
        }
      }
    case .discovery, .seed:
      break
    }
  }

  private mutating func bucketStored(_ key: BucketKey, _ id: OperationID, _ result: StoreResult) {
    let page: Bool?
    let through: Cursor?
    switch buckets[key]?.work {
    case let .applying(current, target, final) where current == id:
      (page, through) = (final, target)
    case let .repairing(current) where current == id:
      (page, through) = (nil, nil)
    default:
      return
    }
    let repairing = through == nil
    buckets[key]!.work = .idle
    var next = buckets[key]!.next
    buckets[key]!.next = nil
    // The page asked for ahead follows only the commit it was asked for.
    if let ahead = next {
      if case let .committed(cursor, _) = result, cursor.seq == through?.seq {} else {
        owners[ahead.id] = nil
        next = nil
      }
    }
    switch result {
    case let .committed(cursor, probe):
      buckets[key]!.cursor = cursor
      buckets[key]!.buffer.remove(through: cursor.seq)
      buckets[key]!.gapSince = buckets[key]!.hasGap ? now : nil
      buckets[key]!.writeFailures = 0
      buckets[key]!.writeRetryAt = nil
      // Live data that could be stored says nothing about fetches that fail:
      // those keep their wait.
      if repairing || page != nil {
        buckets[key]!.failures = 0
        buckets[key]!.retryAt = nil
        buckets[key]!.limited = false
      }
      if repairing {
        buckets[key]!.repair = nil
        if key == .user { bootstrapping = false }
        if probe {
          // The snapshot was taken after its cursor: whatever happened in between
          // is fetched once.
          let serving = buckets[key]!.pass?.serving ?? buckets[key]!.latestWanted
          buckets[key]!.pass = Pass(end: nil, serving: serving)
        } else if let end = buckets[key]!.pass?.end, cursor.seq >= end {
          finishPass(key)
        }
        // Otherwise the pass goes on from the repaired cursor; a latest pass ends
        // at the next final page.
      } else if let page {
        pageDone(key, isFinal: page, progressed: true)
        if let next { goOn(key, next) }
      }

    // A cursor write that reports no cursor breaks the contract: treat it as not
    // written.
    case .done:
      storeFailed(key)

    // Someone else moved the cursor: start over from it.
    case let .conflict(current):
      buckets[key]!.cursor = current
      buckets[key]!.buffer.remove(through: current.seq)
      if bootstrapping, key == .user, let repair = buckets[key]!.repair {
        // Another writer's cursor does not mean that the whole account is here:
        // its snapshot is still needed.
        buckets[key]!.repair!.target.seq = max(repair.target.seq, current.seq)
        buckets[key]!.repair!.target.date = max(repair.target.date, current.date)
        return storeFailed(key)
      }
      if repairing, key == .user { discovery.rewound = false }
      buckets[key]!.pass = nil
      buckets[key]!.repair = nil
      buckets[key]!.latestWanted += 1

    case let .failed(permanent):
      if permanent, repairing, !(bootstrapping && key == .user) {
        // No snapshot can be imported: stop until a hint returns.
        if key == .user { discovery.rewound = false }
        return retire(key)
      }
      guard permanent, let through else { return storeFailed(key) }
      if page == nil {
        // It may refer to something that is not here. A page brings what its
        // updates refer to.
        buckets[key]!.buffer.remove(through: through.seq)
        buckets[key]!.target = max(buckets[key]!.target, through.seq)
        return
      }
      // This content can never apply: rebuild the bucket through it from a
      // snapshot instead.
      buckets[key]!.repair = Repair(target: through, reason: .refused)
      buckets[key]!.buffer.remove(through: through.seq)
      bucketFailed(key, .storeRefused)
    }
  }

  /// Takes up the page that was asked for ahead, now that it is its turn.
  private mutating func goOn(_ key: BucketKey, _ next: Next) {
    guard buckets[key]?.pass != nil else {
      owners[next.id] = nil
      return
    }
    buckets[key]!.work = .fetching(next.id)
    switch next.answer {
    case nil:
      break
    case let .updates(result):
      page(key, next.id, result)
    // Asking again costs less than a backoff: it may have been lost to the
    // commit it waited for.
    case .failed(.transient):
      buckets[key]!.work = .idle
    case let answer?:
      bucketAnswered(key, next.id, answer)
    }
  }

  /// Stops catching a bucket up: its demand, live copies and round target go. A
  /// later hint or discovery starts it again.
  private mutating func retire(_ key: BucketKey) {
    let key = directChats.canonical(key)
    if buckets[key] != nil {
      // An answer on its way was allowed by access that is gone.
      if case let .fetching(id) = buckets[key]!.work {
        buckets[key]!.work = .idle
        owners[id] = nil
      }
      buckets[key]!.pass = nil
      buckets[key]!.repair = nil
      buckets[key]!.buffer.removeAll()
      buckets[key]!.target = buckets[key]!.cursor.seq
      buckets[key]!.latestServed = buckets[key]!.latestWanted
      buckets[key]!.gapSince = nil
      buckets[key]!.retryAt = nil
      buckets[key]!.limited = false
      buckets[key]!.urgent = false
      buckets[key]!.writeRetryAt = nil
      buckets[key]!.writeFailures = 0
      buckets[key]!.failures = 0
    }
    // Without access the bucket's changes are not ours to wait for.
    discovery.targets[key] = nil
    queue.append(.problem(key, .retired))
  }

  /// The server promised an update of this bucket and does not show it. A round
  /// that waits for it must not wait forever: it closes without a checkpoint.
  /// Another look follows soon. After a few of those the next connection or hint
  /// decides; the old checkpoint still finds it.
  private mutating func lookAgain(for key: BucketKey) {
    if discovery.isOpen, discovery.targets[key] != nil { closeRound() }
    // One look serves every bucket, and counts once.
    let isFirst = !discovery.again
    if isFirst { discovery.brokenPromises += 1 }
    let broken = max(discovery.brokenPromises, 1)
    guard broken < config.stalledAfter else { return }
    discovery.again = true
    // A round that waits for other buckets ends first.
    if discovery.phase == .idle, !discovery.limited, isFirst || discovery.retryAt == nil {
      discovery.retryAt = now + retryDelay(broken, .transient)
    }
  }

  /// Ends the open round without a checkpoint. A late answer to its request is
  /// ignored.
  private mutating func closeRound() {
    discovery.phase = .idle
    discovery.targets.removeAll()
    forgetOwners { if case .discovery = $0 { true } else { false } }
  }

  private mutating func bucketFailed(
    _ key: BucketKey,
    _ problem: SyncProblem,
    _ failure: Failure = .transient
  ) {
    guard buckets[key] != nil else { return }
    buckets[key]!.failures += 1
    if case .rateLimited = failure { buckets[key]!.limited = true } else { buckets[key]!.limited = false }
    buckets[key]!.retryAt = now + retryDelay(buckets[key]!.failures, failure)
    queue.append(.problem(key, problem))
  }

  /// The store could not write for now. Everything of the bucket waits that out,
  /// and what already waits for longer keeps its time.
  private mutating func storeFailed(_ key: BucketKey) {
    guard buckets[key] != nil else { return }
    buckets[key]!.writeFailures += 1
    let at = now + retryDelay(buckets[key]!.writeFailures, .transient)
    buckets[key]!.writeRetryAt = at
    buckets[key]!.retryAt = max(buckets[key]!.retryAt ?? at, at)
    queue.append(.problem(key, .storeFailed))
  }

  private mutating func retryDelay(_ failures: Int, _ failure: Failure) -> Millis {
    let base: Millis
    switch failure {
    case let .rateLimited(retryAfter?):
      return retryAfter
    case .rateLimited:
      base = config.rateLimitedDelay
    case .transient, .rejected:
      base = backoff(
        config.retryBase,
        failures: failures,
        limit: failures < config.stalledAfter ? config.retryMax : config.stalledRetryMax
      )
    }
    // ±20% so many clients do not retry in step.
    return random.jitter(base, permille: 200)
  }

  private mutating func saveCheckpoint(_ date: Int64) {
    queue.append(.store(operation(.checkpoint(date: date)), .saveCheckpoint(date: date)))
  }

  private mutating func operation(_ owner: Owner) -> OperationID {
    let id = OperationID(instance: instance, serial: nextSerial)
    nextSerial += 1
    owners[id] = owner
    return id
  }

  // MARK: - Scheduling

  private mutating func pump() {
    if !direct.isEmpty {
      let updates = direct
      direct = []
      queue.append(.store(operation(.direct), .applyDirect(updates)))
    }
    // One round can unblock another (a settled round lets a requested one start,
    // which adds user demand): repeat until nothing changes.
    for _ in 0 ..< 4 {
      let before = (queue.count, discovery.phase.tag, discovery.again)
      pumpOnce()
      if (queue.count, discovery.phase.tag, discovery.again) == before { break }
    }
  }

  private mutating func pumpOnce() {
    if discovery.again, discovery.phase == .idle, discovery.retryAt.map({ $0 <= now }) ?? true {
      discovery.retryAt = nil
      discover()
    }

    if !active.isEmpty {
      // The user bucket goes first, then those somebody waits for; the rest share
      // capacity in turn.
      var order = active.sorted()
      if let rotation, let index = order.firstIndex(where: { $0 > rotation }) {
        order = Array(order[index...] + order[..<index])
      }
      var urgent: [BucketKey] = [], rest: [BucketKey] = []
      for key in order where key != .user {
        if buckets[key]?.urgent == true { urgent.append(key) } else { rest.append(key) }
      }
      var free = max(config.maxConcurrentFetches, 1) - inFlight
      for key in (active.contains(.user) ? [.user] : []) + urgent + rest where step(key, hasCapacity: free > 0) {
        free -= 1
        if key != .user { rotation = key }
      }
    }

    settleDiscovery()
    active = active.filter { buckets[$0]?.isBusy ?? false }
  }

  /// Issues the bucket's next piece of work, if any. Returns whether it issued
  /// something that used capacity.
  private mutating func step(_ key: BucketKey, hasCapacity: Bool) -> Bool {
    guard buckets[key]?.mayStart(key, bootstrapping: bootstrapping) == true else { return false }

    // A gap left behind by finished work starts its grace period now.
    if buckets[key]!.pass == nil, buckets[key]!.hasGap, buckets[key]!.gapSince == nil {
      buckets[key]!.gapSince = now
    }

    // Contiguous live data applies at once, even while a failed fetch waits to
    // retry: it needs no network. It does wait out a failed write.
    if buckets[key]!.repair == nil, buckets[key]!.writeRetryAt.map({ $0 <= now }) ?? true,
       buckets[key]!.hasRun
    {
      buckets[key]!.writeRetryAt = nil
      let expected = buckets[key]!.cursor
      let updates = Array(buckets[key]!.buffer.run(after: expected.seq))
      let through = Cursor(
        seq: expected.seq + Int64(updates.count),
        date: max(expected.date, latestDate(updates))
      )
      let id = operation(.bucket(key))
      buckets[key]!.work = .applying(id, through: through, page: nil)
      queue.append(.store(id, .apply(
        key,
        fetched: false,
        expected: expected,
        through: through,
        updates: updates,
        sidecars: nil
      )))
      return false
    }

    if let at = buckets[key]!.retryAt, at > now { return false }
    buckets[key]!.retryAt = nil
    buckets[key]!.limited = false

    if let repair = buckets[key]!.repair {
      // The repair adapter fetches its snapshot over the network.
      guard online, hasCapacity else { return false }
      let id = operation(.bucket(key))
      buckets[key]!.work = .repairing(id)
      queue.append(.store(id, .repair(
        key,
        expected: buckets[key]!.cursor,
        target: repair.target,
        reason: repair.reason
      )))
      return true
    }

    if buckets[key]!.pass == nil {
      if buckets[key]!.wantsFetch {
        let latest = buckets[key]!.latestWanted > buckets[key]!.latestServed
        buckets[key]!.pass = Pass(
          end: latest ? nil : max(buckets[key]!.target, buckets[key]!.buffer.last ?? 0),
          serving: buckets[key]!.latestWanted
        )
      } else if buckets[key]!.hasGap, let since = buckets[key]!.gapSince, since + config.gapGrace <= now {
        buckets[key]!.pass = Pass(end: buckets[key]!.buffer.last, serving: buckets[key]!.latestServed)
      } else {
        return false
      }
    }

    guard online, hasCapacity else { return false }
    let start = buckets[key]!.cursor.seq
    let end = buckets[key]!.pass?.end.flatMap { $0 > start ? $0 : nil }
    buckets[key]!.gapSince = nil
    buckets[key]!.work = .fetching(requestPage(key, start: start, end: end))
    return true
  }

  /// Fetches and repairs in flight, at most ``SyncConfig/maxConcurrentFetches``.
  private var inFlight: Int {
    active.count { buckets[$0]?.usesCapacity ?? false }
  }

  private mutating func settleDiscovery() {
    guard case let .waiting(candidate) = discovery.phase else { return }
    if let at = discovery.retryAt, at > now { return }
    discovery.retryAt = nil
    let satisfied = discovery.targets.allSatisfy { key, target in
      guard let bucket = buckets[key] else { return false }
      return switch target {
      case let .through(seq): bucket.cursor.seq >= seq
      case let .latest(wanted): bucket.latestServed >= wanted
      }
    }
    guard satisfied else { return }
    discovery.brokenPromises = 0
    let date = candidate - config.checkpointSafetyGap
    if date <= lastSyncDate, !discovery.rewound {
      discovery.phase = .idle
      discovery.targets.removeAll()
      return
    }
    discovery.phase = .saving(candidate: candidate)
    saveCheckpoint(date)
  }

  var deadline: Millis? {
    var next: Millis?
    // Each deadline matches a condition `step` acts on when it passes.
    for key in active {
      guard let bucket = buckets[key], bucket.mayStart(key, bootstrapping: bootstrapping) else { continue }
      if let at = bucket.writeRetryAt, bucket.repair == nil, bucket.hasRun {
        next = earliest(next, at)
      }
      if let at = bucket.retryAt, bucket.pass != nil || bucket.repair != nil || bucket.wantsFetch {
        next = earliest(next, at)
      } else if bucket.pass == nil, bucket.repair == nil, !bucket.wantsFetch,
                let since = bucket.gapSince, bucket.hasGap
      {
        // `step` waits out a failure's backoff before a gap can fetch; a deadline
        // before it would fire again at once until the backoff ends.
        next = earliest(next, max(since + config.gapGrace, bucket.retryAt ?? 0))
      }
    }
    if let at = discovery.retryAt {
      if discovery.again { next = earliest(next, at) }
      if case .waiting = discovery.phase { next = earliest(next, at) }
    }
    return next.map { max($0, now) }
  }

  private mutating func updateStatus() {
    // A waiting round shows through the buckets it waits for.
    let discovering = switch discovery.phase {
    case .requested, .saving: true
    case .waiting: discovery.retryAt != nil
    case .idle: discovery.again
    }
    isCatchingUp = (discovering && discovery.failures < config.stalledAfter)
      || active.contains { key in
        buckets[key].map { $0.isBusy && max($0.failures, $0.writeFailures) < config.stalledAfter } ?? false
      }
  }
}

private func latestDate(_ updates: [Update]) -> Int64 {
  updates.lazy.map(\.date).max() ?? 0
}
