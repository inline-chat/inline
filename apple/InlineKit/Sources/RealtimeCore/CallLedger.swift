import InlineProtocol

/// Identity of one call. Lower was made earlier.
public struct CallID: Hashable, Comparable, Sendable {
  public var value: UInt64

  public init(_ value: UInt64) {
    self.value = value
  }

  public static func < (left: CallID, right: CallID) -> Bool {
    left.value < right.value
  }
}

/// What may happen to a call whose answer was lost.
public enum Replay: Equatable, Sendable {
  /// It changes nothing: send it again.
  case read
  /// The application deduplicates it (a random ID, a set operation): send it
  /// again.
  case safe
  /// A second time finds nothing left to change (a delete, a reaction): send it
  /// again only when its answer is lost. A server failure ends it.
  case ifLost
  /// It may run only once: never send it again as a new request.
  case once
}

/// Who is waiting, which decides what goes first and how much of the wire it
/// may hold. In order of priority.
public enum CallClass: Int, CaseIterable, Sendable {
  /// Somebody is looking at a screen that waits for it.
  case direct
  /// Update discovery and catch-up.
  case sync
  /// Queued application work.
  case outbox
}

/// How a call ended.
public enum CallOutcome: Equatable, Sendable {
  /// The server answered, with a result or an application error.
  case answered(Answer)
  /// Its bytes left and no answer can be had: it may have run.
  case unknown
  /// Its deadline passed. `sent` says whether its bytes ever left.
  case expired(sent: Bool)
  /// The server refused it before running it: a few times, or once for queued
  /// work, which has its own way of trying again.
  case refused
  /// Queued work only: its link closed before its bytes left.
  case unsent
  /// Too many calls are waiting.
  case full
  /// Its caller gave up.
  case cancelled(sent: Bool)
}

public struct CallConfig: Sendable {
  /// Calls on the wire at once. The server allows 64 per connection.
  public var capacity = 60
  /// Ceiling per class: direct, sync, outbox.
  public var classCapacity = [48, 8, 32]
  /// Calls that may wait; past this a new one is refused.
  public var maxWaiting = 1024
  /// How often a call the server refused before running it is tried again.
  public var maxRefusals = 4
  /// First delay after such a refusal; doubles each time.
  public var refusalDelay: Millis = 500
  /// Longest such delay.
  public var refusalDelayMax: Millis = 8000
  /// A call that got no answer for this long on a live link is stuck. The
  /// server answers everything within 30 s, if only to say it does not know.
  public var stuckAfter: Millis = 75000

  public init() {}
}

/// Every RPC in one ledger, each with exactly one outcome.
///
/// A call waits, goes on the wire when there is room, and ends once: through
/// ``takeFinished()``, or without a word through ``abandon(_:)``.
struct CallLedger {
  private struct Call {
    var request: RpcCall
    var kind: CallClass
    var replay: Replay
    var deadline: Millis?
    /// An earlier session handed its bytes to a socket.
    var transmitted = false
    /// A session has it now. Its bytes may leave at any moment.
    var onWire = false
    /// When the current link got it.
    var wiredAt: Millis = 0
    var refusals = 0
    /// It got no answer on a link that lives, once already.
    var stuck = false
    /// Not before this, after a refusal.
    var notBefore: Millis?

    var mayHaveRun: Bool { transmitted || onWire }
  }

  private let config: CallConfig
  private var calls: [CallID: Call] = [:]
  private var waiting: [[CallID]] = [[], [], []]
  private var onWire = [0, 0, 0]
  private var finished = Queue<(CallID, CallOutcome)>()
  private var nextID: UInt64 = 1

  init(config: CallConfig) {
    self.config = config
  }

  /// Calls waiting for a session or for capacity.
  var waitingCount: Int { waiting.reduce(0) { $0 + $1.count } }
  /// Calls on the wire.
  var onWireCount: Int { onWire.reduce(0, +) }
  /// Whether a session has the call.
  func isOnWire(_ id: CallID) -> Bool { calls[id]?.onWire ?? false }

  /// The calls a session has.
  var onWireIDs: Set<CallID> { Set(calls.lazy.filter(\.value.onWire).map(\.key)) }

  /// Admits a call.
  mutating func start(_ request: RpcCall, kind: CallClass, replay: Replay, deadline: Millis?) -> CallID {
    let id = CallID(nextID)
    nextID += 1
    if waitingCount >= config.maxWaiting {
      finished.append((id, .full))
      return id
    }
    calls[id] = Call(request: request, kind: kind, replay: replay, deadline: deadline)
    waiting[kind.rawValue].append(id)
    return id
  }

  /// The caller gave up. Returns whether a session has the call and must forget
  /// it; its answer, if one comes, is ignored.
  mutating func cancel(_ id: CallID) -> Bool {
    guard let call = remove(id) else { return false }
    finished.append((id, .cancelled(sent: call.mayHaveRun)))
    return call.onWire
  }

  /// Drops a call without an outcome, for an owner that already moved on.
  /// Returns what ``cancel(_:)`` does.
  mutating func abandon(_ id: CallID) -> Bool {
    remove(id)?.onWire ?? false
  }

  /// The next call to put on an open session, marked as being on the wire. Call
  /// until it returns `nil`.
  mutating func nextToSend(now: Millis) -> (CallID, RpcCall)? {
    guard onWireCount < config.capacity else { return nil }
    for kind in CallClass.allCases {
      let index = kind.rawValue
      guard onWire[index] < config.classCapacity[index],
            let position = waiting[index].firstIndex(where: { id in
              calls[id].map { $0.notBefore.map { $0 <= now } ?? true } ?? false
            })
      else { continue }
      let id = waiting[index].remove(at: position)
      calls[id]!.onWire = true
      calls[id]!.wiredAt = now
      calls[id]!.notBefore = nil
      onWire[index] += 1
      return (id, calls[id]!.request)
    }
    return nil
  }

  mutating func answered(_ id: CallID, _ answer: Answer) {
    if remove(id) != nil {
      finished.append((id, .answered(answer)))
    }
  }

  /// The server refused the call before running it (busy, draining). It is safe
  /// to send again whatever its class. Queued work goes back to its queue: what
  /// is on record about it has to change first.
  mutating func refused(_ id: CallID, now: Millis, random: inout CoreRandom) {
    guard calls[id] != nil else { return }
    calls[id]!.refusals += 1
    let refusals = calls[id]!.refusals
    if calls[id]!.kind == .outbox || refusals > config.maxRefusals {
      // An earlier try may have run.
      let isUnclear = calls[id]!.kind != .outbox && calls[id]!.transmitted && calls[id]!.replay != .read
      remove(id)
      finished.append((id, isUnclear ? .unknown : .refused))
      return
    }
    let delay = backoff(config.refusalDelay, failures: refusals, limit: config.refusalDelayMax)
    calls[id]!.notBefore = now + random.jitter(delay, permille: 250)
    waitAgain(id)
  }

  /// The session let go of the call without an answer: its link closed, or the
  /// request grew too old to resend. `transmitted` says whether this session
  /// handed its bytes to the socket. While the link lives (`isLinked`) it means
  /// the server lost the answer: one more try, like a call that got stuck.
  mutating func released(_ id: CallID, transmitted: Bool, isLinked: Bool) {
    guard calls[id] != nil else { return }
    if transmitted { calls[id]!.transmitted = true }
    if transmitted, calls[id]!.replay == .once || (isLinked && calls[id]!.stuck) {
      remove(id)
      finished.append((id, .unknown))
    } else if !calls[id]!.transmitted, calls[id]!.kind == .outbox {
      remove(id)
      finished.append((id, .unsent))
    } else {
      if transmitted, isLinked { calls[id]!.stuck = true }
      waitAgain(id)
    }
  }

  /// Ends queued work that no session has and whose bytes never left. Without a
  /// link its queue keeps it, not this ledger.
  mutating func takeBack() {
    let idle = calls.filter { $0.value.kind == .outbox && !$0.value.onWire && !$0.value.transmitted }
    for id in idle.keys.sorted() {
      remove(id)
      finished.append((id, .unsent))
    }
  }

  /// Ends every call whose deadline has passed. Returns the ones a session has
  /// and must forget.
  mutating func expire(now: Millis) -> [CallID] {
    let due = calls.filter { $0.value.deadline.map { $0 <= now } ?? false }.keys.sorted()
    return due.filter { id in
      guard let call = remove(id) else { return false }
      finished.append((id, .expired(sent: call.mayHaveRun)))
      return call.onWire
    }
  }

  /// Whoever has the calls now had no chance to answer them yet: a new link
  /// carries them, or time passed without anybody running.
  mutating func restartClocks(now: Millis) {
    for id in calls.keys where calls[id]!.onWire {
      calls[id]!.wiredAt = now
    }
  }

  /// Finds calls that got no answer for too long although the link lives. A
  /// first time asks for a new link, on which they are sent again; a second time
  /// ends them. Also returns the ended ones, for the session to forget.
  mutating func stuck(now: Millis) -> (replaceLink: Bool, ended: [CallID]) {
    let overdue = calls.filter { $0.value.onWire && $0.value.wiredAt + config.stuckAfter <= now }.keys.sorted()
    var ended: [CallID] = []
    var replaceLink = false
    for id in overdue {
      if calls[id]!.stuck {
        ended.append(id)
      } else {
        calls[id]!.stuck = true
        replaceLink = true
      }
    }
    for id in ended {
      remove(id)
      finished.append((id, .unknown))
    }
    return (replaceLink, ended)
  }

  /// The next ended call, in the order they ended.
  mutating func takeFinished() -> (CallID, CallOutcome)? {
    finished.popFirst()
  }

  /// When something here needs attention, given whether calls can be sent.
  /// A retry that is already due waits for a free place, not for time.
  func deadline(online: Bool, now: Millis) -> Millis? {
    var next: Millis?
    for call in calls.values {
      next = earliest(
        next,
        call.deadline,
        online && !call.onWire ? call.notBefore.flatMap { $0 > now ? $0 : nil } : nil,
        online && call.onWire ? call.wiredAt + config.stuckAfter : nil
      )
    }
    return next
  }

  @discardableResult
  private mutating func remove(_ id: CallID) -> Call? {
    guard let call = calls.removeValue(forKey: id) else { return nil }
    let index = call.kind.rawValue
    if call.onWire {
      onWire[index] -= 1
    } else if let position = waiting[index].firstIndex(of: id) {
      waiting[index].remove(at: position)
    }
    return call
  }

  /// Back into its class's queue, in admission order: a resend does not lose its
  /// place to younger calls.
  private mutating func waitAgain(_ id: CallID) {
    guard calls[id]?.onWire == true else { return }
    calls[id]!.onWire = false
    let index = calls[id]!.kind.rawValue
    onWire[index] -= 1
    let position = waiting[index].firstIndex { $0 > id } ?? waiting[index].endIndex
    waiting[index].insert(id, at: position)
  }
}
