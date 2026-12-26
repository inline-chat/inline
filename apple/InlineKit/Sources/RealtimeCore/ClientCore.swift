import InlineProtocol

public struct CoreConfig: Sendable {
  /// Connection policy.
  public var link = LinkConfig()
  /// The call ledger.
  public var calls = CallConfig()
  /// Queued work.
  public var outbox = OutboxConfig()
  /// Update sync.
  public var sync = SyncConfig()
  /// Stay connected this long after going to the background.
  public var backgroundGrace: Millis = 20000

  public init() {}
}

/// Identity of one wait for updates to become durable.
public struct WaitID: Hashable, Comparable, Sendable {
  public var value: UInt64

  public init(_ value: UInt64) {
    self.value = value
  }

  public static func < (left: WaitID, right: WaitID) -> Bool {
    left.value < right.value
  }
}

/// How a wait ended.
public enum WaitEnd: Sendable {
  /// Everything waited for is durable.
  case reached
  /// It took too long.
  case expired
  /// It will not come: the account lost access, or the store refused.
  case lost
}

/// How a call is to be treated.
public struct CallOptions: Equatable, Sendable {
  /// Who waits for it.
  public var kind: CallClass
  /// What may happen when its answer is lost.
  public var replay: Replay
  /// Give up after this long, connected or not. `nil` waits.
  public var timeout: Millis?

  public init(kind: CallClass = .direct, replay: Replay, timeout: Millis? = nil) {
    self.kind = kind
    self.replay = replay
    self.timeout = timeout
  }
}

/// The state worth showing.
public struct CoreStatus: Equatable, Sendable {
  public var link: LinkStatus
  /// Whether missed updates are still being fetched.
  public var isCatchingUp: Bool
}

/// The whole client as one state machine: connection policy, the call ledger,
/// queued work and update sync behind one input function and one output queue.
///
/// It is pure: no sockets, clocks, tasks or database. A host drives it:
///
/// 1. Give it one input (``handle(_:now:)``, or a method such as
///    ``call(_:_:now:)``).
/// 2. Take ``takeOutput()`` until it returns `.timeout`, doing what each output
///    says. Never await inside the drain.
/// 3. Wait for the next event, or for that deadline and `.timeout`.
///
/// It speaks in calls and updates, not bytes. Between it and the socket sits a
/// *wire*, with this contract: every call sent comes back once, as answered,
/// refused or released, unless `.forget` took it back. A wire that keeps calls
/// across links sends them again by itself; one that cannot releases them when
/// its link closes.
///
/// One value serves one signed-in account for one run. Signing out or switching
/// accounts drops it and makes a new one, so nothing late can reach the wrong
/// account.
///
/// This is `crates/core/src/client.rs` in Swift. Both replay the scripts in
/// `conformance/realtime`; change them together.
public struct ClientCore {
  /// Something that happened.
  public enum Input: Sendable {
    // The app and the device.

    /// Whether there is an account to connect with.
    case signedIn(Bool)
    /// Whether the app is in front.
    case foreground(Bool)
    /// Something started (`true`) or stopped (`false`) needing the connection in
    /// the background: a call, an upload, a send. Counted.
    case hold(Bool)
    /// Whether the device has a usable network path.
    case network(Bool)
    /// The device's route changed.
    case routeChanged
    /// The device woke from sleep.
    case wake

    // The wire.

    /// The attempt got closer to being ready.
    case progress(Attempt)
    /// The attempt can carry calls. `ordered` says whether the server runs one
    /// lane's calls in the order they arrive on it.
    case ready(Attempt, ordered: Bool)
    /// Valid, authenticated data arrived, whatever it was.
    case heard(Attempt)
    /// The latest ping was answered.
    case pong(Attempt)
    /// The attempt is gone.
    case closed(Attempt, LinkClose)
    /// The server has the call.
    case acked(CallID)
    /// The server answered the call.
    case answered(CallID, Answer)
    /// The server refused the call before running it.
    case refused(CallID)
    /// The wire let go of the call without an answer: its link closed (say
    /// `.closed` first), or the server lost the answer. `transmitted` says
    /// whether its bytes were handed to a socket.
    case released(CallID, transmitted: Bool)
    /// The server pushed these updates.
    case updates([Update])

    // The host's answers.

    /// The answer to ``Output/store(_:_:)``.
    case stored(OperationID, StoreResult)
    /// The answer to ``Output/prepare(_:)``: the request, or `nil` when it cannot
    /// be built any more.
    case prepared(ItemID, RpcCall?)
    /// The answer to ``Output/apply(_:_:)``.
    case applied(ItemID)

    /// Time passed.
    case timeout
  }

  /// What the host must do next.
  public enum Output: Sendable {
    // The wire.

    /// Open a new link for this attempt.
    case open(Attempt)
    /// Close this attempt's link.
    case close(Attempt, CloseReason)
    /// Ping on this attempt.
    case ping(Attempt)
    case send(CallID, RpcCall)
    /// Nobody waits for this call any more: do not send it again, ignore its
    /// answer.
    case forget(CallID)

    // The application.

    /// A call made with ``ClientCore/call(_:_:now:)`` ended.
    case finished(CallID, CallOutcome)
    /// Commit this write and answer with ``Input/stored(_:_:)``.
    case store(OperationID, StoreWrite)
    /// Build this item's request, make "may have run" durable if the item is
    /// saved, and answer with ``Input/prepared(_:_:)``.
    case prepare(ItemID)
    /// Apply this item's result and answer with ``Input/applied(_:)``.
    case apply(ItemID, RpcResult)
    /// This item, which is not a read, did not run. It goes again later, after
    /// another ``prepare(_:)``. Take "may have run" back from its record: after a
    /// restart, work that may have run cannot be cancelled, and is given up on when
    /// it may run only once.
    case unsent(ItemID)
    /// The item ended. Forget its record.
    case settled(ItemID, Settlement)
    /// A wait ended.
    case reached(WaitID, WaitEnd)
    /// The connection or sync state changed.
    case status(CoreStatus)
    /// Sync hit a problem it recovers from. The bucket is `nil` for discovery.
    case problem(BucketKey?, SyncProblem)

    /// Nothing more until this deadline or the next input. Always last.
    case timeout(Millis?)
  }

  private enum Owner {
    case host
    case sync(OperationID)
    case outbox(ItemID)
  }

  private struct Wait {
    var needs: [BucketKey: Int64]
    /// The write of the unsequenced updates.
    var direct: OperationID?
    var deadline: Millis?
  }

  /// Rounds of internal hand-offs one input may cause. Real inputs take a few;
  /// reaching it means two parts disagree forever, which is a bug.
  private static let maxRounds = 1000
  /// A ready link has an event at least this often: idle links ping, and pings
  /// are answered or the link is replaced. A longer silence means the process or
  /// the machine was asleep.
  private static let asleepAfter: Millis = 30000
  /// Longest a sync request may take before sync asks again.
  private static let syncTimeout: Millis = 30000

  private let backgroundGrace: Millis
  private var random: CoreRandom
  private var now: Millis

  private var signedIn = false
  private var isForeground = true
  private var holds = 0
  private var graceUntil: Millis?
  private var wanted = false

  private var link: LinkPolicy
  private var ready: (attempt: Attempt, ordered: Bool)?
  /// Calls on the current link the server has not acknowledged.
  private var unacked: Set<CallID> = []
  private var pingUnanswered = false
  private var awaiting = false

  private var calls: CallLedger
  private var owners: [CallID: Owner] = [:]
  private var outbox: Outbox
  private var itemCalls: [ItemID: CallID] = [:]
  private var sync: SyncEngine

  private var waits: [WaitID: Wait] = [:]
  private var nextWait: UInt64 = 1

  /// The connection and sync state.
  public private(set) var status = CoreStatus(link: .idle, isCatchingUp: false)
  private var queue = Queue<Output>()

  /// A core for one account, signed out and in front, with a network, until told
  /// otherwise. Nothing happens before ``Input/signedIn(_:)``.
  public init(
    config: CoreConfig = CoreConfig(),
    restored: RestoredState = RestoredState(),
    now: Millis,
    random: CoreRandom = .system()
  ) {
    var random = random
    link = LinkPolicy(config: config.link, now: now, random: random.split())
    sync = SyncEngine(config: config.sync, restored: restored, now: now, random: random.split())
    calls = CallLedger(config: config.calls)
    outbox = Outbox(config: config.outbox)
    backgroundGrace = config.backgroundGrace
    self.now = now
    self.random = random
  }

  // MARK: - Inputs

  /// Feeds one input. Drain ``takeOutput()`` afterwards.
  public mutating func handle(_ input: Input, now: Millis) {
    advance(now)
    switch input {
    case let .signedIn(value): signedIn = value
    case let .foreground(value): foreground(value)
    case .hold(true): holds += 1
    case .hold(false): holds = max(holds - 1, 0)
    case let .network(available): link(.network(available))
    case .routeChanged: link(.routeChanged)
    case .wake: link(.wake)
    case let .progress(attempt): link(.progress(attempt))
    case let .ready(attempt, ordered): becameReady(attempt, ordered: ordered)
    case let .heard(attempt): link(.heard(attempt))
    case let .pong(attempt):
      if isReady(attempt) { pingUnanswered = false }
    case let .closed(attempt, close):
      link(.closed(attempt, close))
      if isReady(attempt) { linkLost() }
    case let .acked(call):
      unacked.remove(call)
    case let .answered(call, answer):
      unacked.remove(call)
      calls.answered(call, answer)
    case let .refused(call):
      unacked.remove(call)
      calls.refused(call, now: self.now, random: &random)
    case let .released(call, transmitted):
      unacked.remove(call)
      if transmitted, case let .outbox(item) = owners[call] { outbox.lostAnswer(item) }
      calls.released(call, transmitted: transmitted, isLinked: ready != nil)
    case let .updates(updates): sync(.live(updates))
    case let .stored(id, result): stored(id, result)
    case let .prepared(item, request): prepared(item, request)
    case let .applied(item): outbox.applied(item)
    case .timeout:
      link(.timeout)
      sync(.timeout)
    }
    settle()
  }

  /// Starts a call. It ends once, as ``Output/finished(_:_:)``.
  public mutating func call(_ request: RpcCall, _ options: CallOptions, now: Millis) -> CallID {
    advance(now)
    let id = start(.host, request, options)
    settle()
    return id
  }

  /// Gives up on a call. It ends as cancelled unless it already ended.
  public mutating func cancelCall(_ call: CallID, now: Millis) {
    advance(now)
    if calls.cancel(call) { forget(call) }
    settle()
  }

  /// Queues work. It ends once, as ``Output/settled(_:_:)``.
  public mutating func submit(_ item: OutboxItem, now: Millis) -> ItemID {
    advance(now)
    let id = outbox.submit(item, online: ready != nil)
    settle()
    return id
  }

  /// What the item waited for is there. `lane` moves it to another lane (its
  /// target changed while it waited); it keeps its place in time.
  public mutating func unblock(_ item: ItemID, lane: String? = nil, now: Millis) {
    advance(now)
    outbox.unblock(item, lane: lane)
    settle()
  }

  /// Cancels an item that cannot have run. Returns whether it was cancelled; any
  /// other goes on, and settles as usual.
  public mutating func cancelItem(_ item: ItemID, now: Millis) -> Bool {
    advance(now)
    let call = itemCalls[item]
    let cancelled = outbox.cancel(item, onWire: call.map(calls.isOnWire) ?? false)
    if cancelled, let call {
      itemCalls[item] = nil
      abandon(call)
    }
    settle()
    return cancelled
  }

  /// Looks for missed updates now.
  public mutating func discover(now: Millis) {
    advance(now)
    sync(.discover)
    settle()
  }

  /// Starts the user bucket at the server's current position instead of replaying
  /// it.
  public mutating func seedCurrent(now: Millis) {
    advance(now)
    sync(.seedCurrent)
    settle()
  }

  /// The account lost access to this bucket.
  public mutating func retire(_ bucket: BucketKey, now: Millis) {
    advance(now)
    sync(.retire(bucket))
    settle()
  }

  /// Something other than sync moved this bucket's durable cursor: a loaded
  /// snapshot advanced it, or the bucket was deleted and starts over.
  public mutating func moved(_ bucket: BucketKey, to cursor: Cursor, now: Millis) {
    advance(now)
    sync(.moved(bucket, cursor))
    settle()
  }

  /// This chat is a DM with this user.
  public mutating func directChat(chatID: Int64, userID: Int64, now: Millis) {
    advance(now)
    sync(.directChat(chatID: chatID, userID: userID))
    settle()
  }

  /// Applies updates that came with a call's result. The wait ends when they are
  /// durable: applied, or covered by the catch-up they caused.
  public mutating func apply(_ updates: [Update], timeout: Millis? = nil, now: Millis) -> WaitID {
    advance(now)
    var needs: [BucketKey: Int64] = [:]
    for (bucket, seq) in updates.lazy.compactMap(updateSequence) {
      needs[bucket] = max(needs[bucket] ?? 0, seq)
    }
    let id = wait(for: needs, direct: syncLive(updates), timeout: timeout)
    settle()
    return id
  }

  /// Waits until the bucket has caught up through `seq`, fetching if needed. A
  /// history page read at `seq` may be shown only then, or it could bring back
  /// what a later update removed.
  public mutating func reach(
    _ bucket: BucketKey,
    seq: Int64,
    timeout: Millis? = nil,
    now: Millis
  ) -> WaitID {
    advance(now)
    if sync.cursor(bucket).seq < seq {
      sync(.catchUp(bucket, through: seq))
    }
    let id = wait(for: [bucket: seq], direct: nil, timeout: timeout)
    settle()
    return id
  }

  // MARK: - Outputs

  /// The next thing to do. Call until it returns ``Output/timeout(_:)``.
  public mutating func takeOutput() -> Output {
    queue.popFirst() ?? .timeout(deadline)
  }

  /// A bucket's committed cursor.
  public func cursor(_ bucket: BucketKey) -> Cursor {
    sync.cursor(bucket)
  }

  /// Every known bucket, for diagnostics.
  public var positions: [BucketPosition] { sync.positions }

  /// The committed discovery checkpoint, in Unix seconds.
  public var lastSyncDate: Int64 { sync.lastSyncDate }

  /// Calls and items not yet ended.
  public var openWork: Int { calls.waitingCount + calls.onWireCount + outbox.count }

  // MARK: - Presence and the link

  /// Time first, then the input: an app that was frozen past its grace comes back
  /// to a link that was given up, not to one it must find out is dead.
  private mutating func advance(_ time: Millis) {
    let slept = time - now >= Self.asleepAfter
    now = max(now, time)
    if slept {
      // Time asleep says nothing about how long the server took.
      calls.restartClocks(now: now)
    }
    updatePresence()
    drainLink()
  }

  private mutating func foreground(_ value: Bool) {
    if value {
      graceUntil = nil
    } else if isForeground {
      graceUntil = now + backgroundGrace
    }
    isForeground = value
  }

  private mutating func updatePresence() {
    if let until = graceUntil, until <= now { graceUntil = nil }
    let value = signedIn && (isForeground || holds > 0 || graceUntil != nil)
    if value != wanted {
      wanted = value
      link(.want(value))
    }
  }

  private mutating func link(_ input: LinkPolicy.Input) {
    link.handle(input, now: now)
  }

  private func isReady(_ attempt: Attempt) -> Bool {
    ready?.attempt == attempt
  }

  private mutating func becameReady(_ attempt: Attempt, ordered: Bool) {
    guard link.currentAttempt == attempt, !isReady(attempt) else { return }
    link(.ready(attempt))
    ready = (attempt, ordered)
    // The wire sends the calls it kept again on this link.
    calls.restartClocks(now: now)
    unacked = calls.onWireIDs
    sync(.connected)
  }

  private mutating func linkLost() {
    ready = nil
    unacked.removeAll()
    pingUnanswered = false
    awaiting = false
    // Sync asks afresh once connected; its old requests help nobody.
    let stale = owners.filter { if case .sync = $0.value { true } else { false } }.keys.sorted()
    for call in stale { abandon(call) }
    sync(.disconnected)
    for item in outbox.offline() {
      if let call = itemCalls.removeValue(forKey: item) { abandon(call) }
    }
    calls.takeBack()
  }

  private mutating func abandon(_ call: CallID) {
    owners[call] = nil
    if calls.abandon(call) { forget(call) }
  }

  private mutating func forget(_ call: CallID) {
    unacked.remove(call)
    queue.append(.forget(call))
  }

  // MARK: - Calls

  private mutating func start(_ owner: Owner, _ request: RpcCall, _ options: CallOptions) -> CallID {
    let id = calls.start(
      request,
      kind: options.kind,
      replay: options.replay,
      deadline: options.timeout.map { now + $0 }
    )
    owners[id] = owner
    return id
  }

  private mutating func finished(_ call: CallID, _ outcome: CallOutcome) {
    switch owners.removeValue(forKey: call) {
    case nil:
      break
    case .host:
      queue.append(.finished(call, outcome))
    case let .sync(id):
      sync(.response(id, SyncEngine.Response(outcome)))
    case let .outbox(item):
      itemCalls[item] = nil
      outbox.finished(item, outcome, verdict: Verdict.init, now: now, random: &random)
    }
  }

  // MARK: - Queued work

  private mutating func prepared(_ item: ItemID, _ request: RpcCall?) {
    guard let replay = outbox.replay(item), outbox.prepared(item, ok: request != nil), let request
    else { return }
    itemCalls[item] = start(.outbox(item), request, CallOptions(kind: .outbox, replay: replay))
    // The link was lost while the item was prepared.
    if ready == nil { calls.takeBack() }
  }

  // MARK: - Sync

  private mutating func sync(_ input: SyncEngine.Input) {
    sync.handle(input, now: now)
  }

  /// Feeds live updates and returns the write of the unsequenced ones.
  private mutating func syncLive(_ updates: [Update]) -> OperationID? {
    drainSync()
    sync(.live(updates))
    var write: OperationID?
    for case let .store(id, .applyDirect) in sync.outputs(from: 0) where write == nil {
      write = id
    }
    drainSync()
    return write
  }

  private mutating func stored(_ id: OperationID, _ result: StoreResult) {
    sync(.stored(id, result))
    for wait in waits.filter({ $0.value.direct == id }).keys.sorted() {
      if case .failed = result {
        end(wait, .lost)
      } else {
        waits[wait]!.direct = nil
      }
    }
  }

  @discardableResult
  private mutating func drainSync() -> Bool {
    var progressed = false
    while let output = sync.takeOutput() {
      progressed = true
      switch output {
      case let .request(id, request):
        let options = CallOptions(kind: .sync, replay: .read, timeout: Self.syncTimeout)
        _ = start(.sync(id), request.call, options)
      case let .store(id, write):
        queue.append(.store(id, write))
      case let .problem(bucket, problem):
        if problem == .retired, let bucket { bucketLost(bucket) }
        queue.append(.problem(bucket, problem))
      }
    }
    return progressed
  }

  // MARK: - Waits

  private mutating func wait(
    for needs: [BucketKey: Int64],
    direct: OperationID?,
    timeout: Millis?
  ) -> WaitID {
    let id = WaitID(nextWait)
    nextWait += 1
    waits[id] = Wait(needs: needs, direct: direct, deadline: timeout.map { now + $0 })
    return id
  }

  private mutating func end(_ id: WaitID, _ end: WaitEnd) {
    if waits.removeValue(forKey: id) != nil {
      queue.append(.reached(id, end))
    }
  }

  private mutating func bucketLost(_ bucket: BucketKey) {
    for id in waits.filter({ $0.value.needs.keys.contains { sync.canonical($0) == bucket } }).keys.sorted() {
      end(id, .lost)
    }
  }

  private mutating func checkWaits() {
    guard !waits.isEmpty else { return }
    for id in waits.keys.sorted() {
      waits[id]!.needs = waits[id]!.needs.filter { sync.cursor($0.key).seq < $0.value }
      let wait = waits[id]!
      if wait.direct == nil, wait.needs.isEmpty {
        end(id, .reached)
      } else if let deadline = wait.deadline, deadline <= now {
        end(id, .expired)
      }
    }
  }

  // MARK: - The pump

  /// Hands work between the parts until none of them has any left.
  private mutating func settle() {
    updatePresence()
    for call in calls.expire(now: now) { forget(call) }
    // Without a link nothing can be stuck on it: a call that the wire keeps for
    // the next one starts its time there.
    if let ready {
      let (replaceLink, ended) = calls.stuck(now: now)
      for call in ended { forget(call) }
      if replaceLink { link(.stuck(ready.attempt)) }
    }
    for _ in 0 ..< Self.maxRounds {
      var progressed = drainLink()
      progressed = drainSync() || progressed
      progressed = drainFinished() || progressed
      progressed = drainOutbox() || progressed
      progressed = dispatch() || progressed
      progressed = reportAwaiting() || progressed
      if !progressed {
        checkWaits()
        updateStatus()
        return
      }
    }
    assertionFailure("the core did not settle")
  }

  @discardableResult
  private mutating func drainLink() -> Bool {
    var progressed = false
    while let output = link.takeOutput() {
      progressed = true
      switch output {
      case let .open(attempt):
        queue.append(.open(attempt))
      case let .close(attempt, reason):
        queue.append(.close(attempt, reason))
        if isReady(attempt) { linkLost() }
      case let .ping(attempt):
        pingUnanswered = true
        queue.append(.ping(attempt))
      }
    }
    return progressed
  }

  private mutating func drainFinished() -> Bool {
    var progressed = false
    while let (call, outcome) = calls.takeFinished() {
      progressed = true
      finished(call, outcome)
    }
    return progressed
  }

  private mutating func drainOutbox() -> Bool {
    outbox.pump(now: now, online: ready != nil, ordered: ready?.ordered ?? false)
    var progressed = false
    while let output = outbox.takeOutput() {
      progressed = true
      switch output {
      case let .prepare(item): queue.append(.prepare(item))
      case let .apply(item, .result(result)): queue.append(.apply(item, result))
      // `Verdict` accepts only results.
      case let .apply(item, answer): queue.append(.settled(item, .rejected(answer)))
      case let .unsent(item): queue.append(.unsent(item))
      case let .settled(item, settlement): queue.append(.settled(item, settlement))
      }
    }
    return progressed
  }

  private mutating func dispatch() -> Bool {
    guard ready != nil else { return false }
    var progressed = false
    while let (call, request) = calls.nextToSend(now: now) {
      progressed = true
      queue.append(.send(call, request))
      unacked.insert(call)
    }
    return progressed
  }

  private mutating func reportAwaiting() -> Bool {
    guard let ready else { return false }
    let value = pingUnanswered || !unacked.isEmpty
    guard value != awaiting else { return false }
    awaiting = value
    link(.awaiting(ready.attempt, value))
    return true
  }

  private mutating func updateStatus() {
    let value = CoreStatus(link: link.status, isCatchingUp: sync.isCatchingUp)
    if value != status {
      status = value
      queue.append(.status(value))
    }
  }

  private var deadline: Millis? {
    let online = ready != nil
    return earliest(
      graceUntil,
      link.deadline,
      sync.deadline,
      calls.deadline(online: online, now: now),
      outbox.deadline(online: online, now: now),
      waits.values.lazy.compactMap(\.deadline).min()
    ).map { max($0, now) }
  }
}

private extension SyncEngine.Request {
  var call: RpcCall {
    .with {
      switch self {
      case let .updatesState(input):
        $0.method = .getUpdatesState
        $0.input = .getUpdatesState(input)
      case let .updates(input):
        $0.method = .getUpdates
        $0.input = .getUpdates(input)
      }
    }
  }
}

private extension SyncEngine.Response {
  init(_ outcome: CallOutcome) {
    switch outcome {
    case let .answered(.result(result)):
      switch result.result {
      case let .getUpdatesState(state): self = .updatesState(state)
      case let .getUpdates(page): self = .updates(page)
      default: self = .failed(.transient)
      }
    case let .answered(.error(error)):
      self = .failed(SyncEngine.Failure(error))
    default:
      self = .failed(.transient)
    }
  }
}

private extension SyncEngine.Failure {
  init(_ error: RpcError) {
    switch error.errorCode {
    case .peerIDInvalid, .chatIDInvalid, .spaceIDInvalid:
      self = .rejected
    case .rateLimit:
      self = .rateLimited(retryAfter: error.retryAfter)
    case _ where error.code == 429 || error.retryAfter != nil:
      self = .rateLimited(retryAfter: error.retryAfter)
    default:
      self = .transient
    }
  }
}

public extension Settlement {
  /// Whether another time may end better: the server failed or was busy, or its
  /// answers got lost.
  var isServerTrouble: Bool {
    switch self {
    case .unknown: true
    case let .rejected(answer):
      switch Verdict(answer) {
      case .failed, .slowDown: true
      case .accepted, .rejected: false
      }
    default: false
    }
  }
}

private extension Verdict {
  /// What a queued item's answer means. The numeric code tells server trouble
  /// apart: several kinds share `INTERNAL_ERROR`.
  init(_ answer: Answer) {
    guard case let .error(error) = answer else {
      self = .accepted
      return
    }
    switch error.errorCode {
    case .rateLimit:
      self = .slowDown(retryAfter: error.retryAfter)
    case _ where error.code == 429:
      self = .slowDown(retryAfter: error.retryAfter)
    case .internalError:
      self = .failed
    case _ where error.code >= 500 || error.code == 408:
      self = .failed
    default:
      self = .rejected
    }
  }
}

private extension RpcError {
  var retryAfter: Millis? {
    retryAfterSeconds > 0 ? Millis(retryAfterSeconds) * 1000 : nil
  }
}
