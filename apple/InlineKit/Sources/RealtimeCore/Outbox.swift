import InlineProtocol

/// Identity of one queued item. Lower was submitted earlier.
public struct ItemID: Hashable, Comparable, Sendable {
  public var value: UInt64

  public init(_ value: UInt64) {
    self.value = value
  }

  public static func < (left: ItemID, right: ItemID) -> Bool {
    left.value < right.value
  }
}

/// What the outbox needs to know about an item.
public struct OutboxItem: Equatable, Sendable {
  /// Waiting for something outside the outbox.
  public struct Blocked: Equatable, Sendable {
    /// Settle as ``Settlement/expired`` if still blocked then.
    public var until: Millis?

    public init(until: Millis? = nil) {
      self.until = until
    }
  }

  /// Stale soon.
  public struct Ephemeral: Equatable, Sendable {
    /// A newer unsent item with this key replaces an older one.
    public var key: String?
    /// Drop it when still unsent then.
    public var expiresAt: Millis

    public init(key: String? = nil, expiresAt: Millis) {
      self.key = key
      self.expiresAt = expiresAt
    }
  }

  /// Items with the same lane go one after another. `nil` is unordered.
  public var lane: String?
  /// The next item of the lane may follow this one onto the wire before its
  /// answer, when both allow it: the server runs one connection's requests for a
  /// lane in arrival order.
  public var pipelined: Bool
  /// What may happen when the answer is lost.
  public var replay: Replay
  /// It must wait for ``Outbox/unblock(_:lane:)``, at most until then.
  public var blocked: Blocked?
  /// Worth sending only now: it is dropped while offline, when it gets older
  /// than this, and when a newer item with the same key arrives.
  public var ephemeral: Ephemeral?
  /// Restored from a record that says its bytes may have left before the last
  /// process ended.
  public var maybeSent: Bool

  public init(
    lane: String? = nil,
    pipelined: Bool = false,
    replay: Replay = .once,
    blocked: Blocked? = nil,
    ephemeral: Ephemeral? = nil,
    maybeSent: Bool = false
  ) {
    self.lane = lane
    self.pipelined = pipelined
    self.replay = replay
    self.blocked = blocked
    self.ephemeral = ephemeral
    self.maybeSent = maybeSent
  }
}

public struct OutboxConfig: Sendable {
  /// Items being prepared or on the wire at once.
  public var capacity = 32
  /// How often an item that may be sent again is retried after the server failed
  /// to run it (busy, internal error).
  public var maxRetries = 5
  /// First delay of such a retry; doubles each time.
  public var retryBase: Millis = 1000
  /// Longest such delay without a hint from the server.
  public var retryMax: Millis = 30000

  public init() {}

  func backoff(_ failures: Int) -> Millis {
    RealtimeCore.backoff(retryBase, failures: failures, limit: retryMax)
  }
}

/// How the server's answer to an item is to be taken.
enum Verdict: Equatable {
  /// A result to apply.
  case accepted
  /// A definite no: sending it again cannot help.
  case rejected
  /// The server asked to slow down and did not run it.
  case slowDown(retryAfter: Millis?)
  /// The server failed while handling it: it may have run.
  case failed
}

/// How an item ended.
public enum Settlement: Equatable, Sendable {
  /// The server accepted it and the host applied the result.
  case done
  /// The server said no, for good or too many times.
  case rejected(Answer)
  /// It may have run and nothing can tell.
  case unknown
  /// It waited too long (blocked, or ephemeral), or was ephemeral and there was
  /// no connection. Its bytes never left.
  case expired
  /// It was cancelled before it can have run, or replaced by a newer ephemeral
  /// item. A replaced one can have run in an earlier try.
  case cancelled
  /// The host could not prepare its request.
  case unprepared
}

/// Queued work: things the application wants done on the server, in order,
/// surviving reconnects and restarts.
///
/// The host owns what an item *is* (its request, its saved record, what its
/// result does to the database). The outbox owns when each step happens:
///
///     submit -> (blocked) -> queued -> prepare -> on the wire -> apply -> settled
///
/// Rules it keeps:
/// - Every item settles exactly once. Until then it holds its lane.
/// - Items in one lane go in submission order. A blocked or retrying item holds
///   back the ones behind it; other lanes go on.
/// - An item is prepared only when it can be sent right away. The host makes
///   "this may have run" durable before it answers, so a crash can never forget
///   that bytes may have left.
/// - An item that may run only once and lost its answer settles as unknown; it
///   is never sent as a new request.
/// - An item that did not run (it never left, or the server refused it) is
///   prepared again before its next try.
/// - Only work that cannot have run can be cancelled. Cancelling any other
///   changes nothing here: only its answer tells what became of it. The host may
///   stop waiting for it. A read changes nothing, so one that waits can always be
///   cancelled.
struct Outbox {
  enum Output: Equatable {
    /// Build this item's request, make "may have run" durable if the item is
    /// saved, and answer with ``prepared(_:ok:)``.
    case prepare(ItemID)
    /// Apply this item's result and answer with ``applied(_:)``.
    case apply(ItemID, Answer)
    /// This item, which is not a read, did not run: the server refused it, or it
    /// never left. It goes again later, after another ``prepare(_:)``. Until then
    /// its record should say so: after a restart, work that may have run cannot be
    /// cancelled, and is given up on when it may run only once.
    case unsent(ItemID)
    /// The item ended. Forget its record.
    case settled(ItemID, Settlement)
  }

  private enum State: Equatable {
    case blocked
    case queued
    case preparing
    case onWire
    case retryAt(Millis)
    case applying
  }

  /// What a lane has ahead of its next item.
  private enum Ahead {
    /// Only items on the wire that others may follow.
    case onWire
    /// Something that must go, or end, first.
    case unsent
  }

  private struct Entry {
    var item: OutboxItem
    var state: State
    var retries = 0
    /// How often in a row the server refused to run it.
    var refusals = 0
    /// An earlier try, or an earlier process, may have run it.
    var mayHaveRun: Bool
    /// The same, for work that changes something.
    var mayHaveChanged: Bool { mayHaveRun && item.replay != .read }

    /// When this unsent entry goes stale.
    var expiry: Millis? {
      switch state {
      case .blocked: earliest(item.blocked?.until, item.ephemeral?.expiresAt)
      case .queued, .retryAt: item.ephemeral?.expiresAt
      default: nil
      }
    }
  }

  private let config: OutboxConfig
  private var items: [ItemID: Entry] = [:]
  /// Every item, oldest first.
  private var order: [ItemID] = []
  private var queue = Queue<Output>()
  private var nextID: UInt64 = 1

  init(config: OutboxConfig) {
    self.config = config
  }

  var count: Int { order.count }

  /// Admits an item. The host saves its record first. `online` says whether
  /// requests can be sent now.
  mutating func submit(_ item: OutboxItem, online: Bool) -> ItemID {
    let id = ItemID(nextID)
    nextID += 1
    if item.ephemeral != nil, !online {
      queue.append(.settled(id, .expired))
      return id
    }
    if item.maybeSent, item.replay == .once {
      queue.append(.settled(id, .unknown))
      return id
    }
    if let key = item.ephemeral?.key {
      for other in order where items[other]?.item.ephemeral?.key == key {
        switch items[other]!.state {
        case .queued, .blocked, .retryAt: settle(other, .cancelled)
        default: break
        }
      }
    }
    items[id] = Entry(item: item, state: item.blocked == nil ? .queued : .blocked, mayHaveRun: item.maybeSent)
    order.append(id)
    return id
  }

  /// What the item waited for is there. `lane` moves it to another lane (its
  /// target changed while it waited); it keeps its place in time.
  mutating func unblock(_ id: ItemID, lane: String?) {
    guard items[id]?.state == .blocked else { return }
    items[id]!.state = .queued
    if let lane { items[id]!.item.lane = lane }
  }

  /// The answer to a try of this item is lost, so that try may have run, whatever
  /// becomes of the next ones.
  mutating func lostAnswer(_ id: ItemID) {
    items[id]?.mayHaveRun = true
  }

  /// Cancels work that cannot have run. Returns whether it was cancelled; any
  /// other goes on and settles as usual. `onWire` says whether a connection has
  /// the item's call: one that waits for the next connection has not left.
  mutating func cancel(_ id: ItemID, onWire: Bool) -> Bool {
    guard let entry = items[id], !entry.mayHaveChanged else { return false }
    let hasLeft = switch entry.state {
    case .blocked, .queued, .preparing, .retryAt: false
    case .onWire: onWire
    case .applying: true
    }
    if !hasLeft { settle(id, .cancelled) }
    return !hasLeft
  }

  /// The answer to ``Output/prepare(_:)``. Returns whether the item still wants
  /// its request sent.
  mutating func prepared(_ id: ItemID, ok: Bool) -> Bool {
    guard items[id]?.state == .preparing else { return false }
    if ok {
      items[id]!.state = .onWire
    } else {
      settle(id, .unprepared)
    }
    return ok
  }

  /// The item's replay class, for the call that carries it.
  func replay(_ id: ItemID) -> Replay? {
    items[id]?.item.replay
  }

  /// The item's call ended.
  mutating func finished(
    _ id: ItemID,
    _ outcome: CallOutcome,
    verdict: (Answer) -> Verdict,
    now: Millis,
    random: inout CoreRandom
  ) {
    guard let replay = items[id]?.item.replay else { return }
    let once = replay == .once
    switch outcome {
    case let .answered(answer):
      switch verdict(answer) {
      case .accepted:
        items[id]!.state = .applying
        queue.append(.apply(id, answer))
      case .rejected:
        settle(id, .rejected(answer))
      case .failed where once || replay == .ifLost:
        settle(id, .rejected(answer))
      case .failed:
        items[id]!.mayHaveRun = true
        retry(id, hint: nil, giveUp: .rejected(answer), now: now, random: &random)
      case let .slowDown(retryAfter):
        retry(id, hint: retryAfter, giveUp: .rejected(answer), now: now, random: &random)
        unsent(id)
      }
    case .unknown where once:
      settle(id, .unknown)
    case .unknown:
      items[id]!.mayHaveRun = true
      retry(id, hint: nil, giveUp: .unknown, now: now, random: &random)
    // It never ran, so it may go again however often that takes.
    case .refused, .full:
      items[id]!.refusals += 1
      let delay = random.jitter(config.backoff(items[id]!.refusals), permille: 200)
      items[id]!.state = .retryAt(now + delay)
      unsent(id)
    case .unsent:
      items[id]!.state = .queued
      unsent(id)
    case let .expired(sent), let .cancelled(sent):
      settle(id, sent && once ? .unknown : .expired)
    }
  }

  /// The answer to ``Output/apply(_:_:)``.
  mutating func applied(_ id: ItemID) {
    if items[id]?.state == .applying {
      settle(id, .done)
    }
  }

  /// The connection is gone: ephemeral items are stale now. Returns the ones
  /// whose calls must be dropped.
  mutating func offline() -> [ItemID] {
    let stale = order.filter { items[$0]!.item.ephemeral != nil && items[$0]!.state != .applying }
    let wired = stale.filter { items[$0]!.state == .onWire }
    for id in stale {
      settle(id, .expired)
    }
    return wired
  }

  /// Expires what waited too long, then starts whatever may go. `ordered` says
  /// whether this connection runs a lane's requests in arrival order.
  mutating func pump(now: Millis, online: Bool, ordered: Bool) {
    for id in order where items[id]!.expiry.map({ $0 <= now }) ?? false {
      settle(id, .expired)
    }
    guard online, !order.isEmpty else { return }
    var free = config.capacity - items.values.count { $0.state == .preparing || $0.state == .onWire }
    // Oldest first, remembering what each lane has ahead of the next item.
    var lanes: [String: Ahead] = [:]
    for id in order {
      let entry = items[id]!
      let follows = ordered && entry.item.pipelined
      let ahead = entry.item.lane.flatMap { lanes[$0] }
      let mayGo = switch ahead {
      case nil: true
      case .onWire: follows
      case .unsent: false
      }
      let due = switch entry.state {
      case .queued: true
      case let .retryAt(at): at <= now
      default: false
      }
      if due, mayGo, free > 0 {
        items[id]!.state = .preparing
        free -= 1
        queue.append(.prepare(id))
      }
      if let lane = entry.item.lane {
        let wired = entry.state == .onWire || entry.state == .applying
        lanes[lane] = mayGo && follows && wired ? .onWire : .unsent
      }
    }
  }

  mutating func takeOutput() -> Output? {
    queue.popFirst()
  }

  /// When something here needs attention, given whether requests can be sent.
  /// A retry that is already due waits for a free place, not for time.
  func deadline(online: Bool, now: Millis) -> Millis? {
    var next: Millis?
    for entry in items.values {
      next = earliest(next, entry.expiry)
      if online, case let .retryAt(at) = entry.state, at > now {
        next = earliest(next, at)
      }
    }
    return next
  }

  private mutating func retry(
    _ id: ItemID,
    hint: Millis?,
    giveUp: Settlement,
    now: Millis,
    random: inout CoreRandom
  ) {
    items[id]!.retries += 1
    let retries = items[id]!.retries
    if retries > config.maxRetries {
      return settle(id, giveUp)
    }
    let delay = hint ?? random.jitter(config.backoff(retries), permille: 200)
    items[id]!.state = .retryAt(now + delay)
  }

  private mutating func unsent(_ id: ItemID) {
    guard let entry = items[id], !entry.mayHaveRun, entry.item.replay != .read else { return }
    queue.append(.unsent(id))
  }

  private mutating func settle(_ id: ItemID, _ settlement: Settlement) {
    guard items.removeValue(forKey: id) != nil else { return }
    order.removeAll { $0 == id }
    queue.append(.settled(id, settlement))
  }
}
