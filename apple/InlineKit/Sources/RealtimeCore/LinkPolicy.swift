/// One connection attempt. Events carry it so a late event from a replaced link
/// is ignored.
public struct Attempt: Hashable, Comparable, Sendable {
  public var value: UInt64

  public init(_ value: UInt64) {
    self.value = value
  }

  public static func < (left: Attempt, right: Attempt) -> Bool {
    left.value < right.value
  }
}

/// How a link closed, as the host saw it.
public enum LinkClose: Equatable, Sendable {
  /// A transport error: reset, refused, unreachable, TLS failure, or a protocol
  /// error found on this side.
  case error
  /// The server closed with this WebSocket code.
  case server(UInt16)
  /// The server no longer knows the temporary key (it restarted, or another
  /// server answered): a new one is negotiated at once.
  case keyLost
}

/// Why the client closes a link.
public enum CloseReason: String, CaseIterable, Sendable {
  /// It did not become ready in time.
  case connectTimeout
  /// An answer is overdue: the link is dead.
  case unresponsive
  /// The route changed.
  case routeChanged
  /// The network went away.
  case networkLost
  /// The owner no longer wants a connection.
  case notWanted
}

public enum LinkStatus: Equatable, Sendable {
  /// Not wanted.
  case idle
  /// No network path.
  case waitingForNetwork
  /// Opening, or waiting to retry.
  case connecting
  /// Ready.
  case online
}

public struct LinkConfig: Sendable {
  /// An attempt must become ready within this, counted from its last progress.
  public var connectTimeout: Millis = 10000
  /// How long an answer may be overdue, with nothing arriving, before the link
  /// is dead.
  public var answerTimeout: Millis = 12000
  /// A link with nothing outstanding pings this often.
  public var idlePing: Millis = 15000
  /// Delay before the next attempt, by consecutive failures; the last repeats.
  public var backoff: [Millis] = [1000, 1000, 1000, 1000, 1000, 4000, 8000]
  /// Each delay varies by this many thousandths both ways, so clients that
  /// failed together do not retry together.
  public var backoffJitter: Int64 = 500
  /// Failures count from zero again after a link has been good this long.
  public var settledAfter: Millis = 10000
  /// After a draining or restarting server closes (1001, 1012), wait a random
  /// time up to this, so a fleet does not land on the next server at once.
  public var drainSpread: Millis = 5000
  /// After an overloaded server closes (1013), wait between these.
  public var overloadWait: (Millis, Millis) = (5000, 30000)
  /// After a wake from sleep, an open link must answer within this.
  public var wakeProbe: Millis = 2000

  public init() {}
}

/// Connection policy: when to open, when a link is dead, how long to back off.
struct LinkPolicy {
  enum Input {
    /// Whether the owner wants a connection. Wanting it again connects at once.
    case want(Bool)
    /// Whether the device has a usable network path. Coming back connects at
    /// once and forgets earlier failures.
    case network(Bool)
    /// The device's route changed (Wi-Fi to cellular, VPN up): the old link is
    /// abandoned.
    case routeChanged
    /// The device woke from sleep.
    case wake
    /// The attempt is getting somewhere on a slow line: a step of opening was
    /// made, or a large message has left. What is waited for counts from here.
    case progress(Attempt)
    /// The attempt can carry requests.
    case ready(Attempt)
    /// Valid, authenticated data arrived.
    case heard(Attempt)
    /// Whether anything awaits an answer.
    case awaiting(Attempt, Bool)
    /// A call was never answered although the link lives.
    case stuck(Attempt)
    /// The attempt is gone.
    case closed(Attempt, LinkClose)
    /// Time passed.
    case timeout
  }

  enum Output {
    case open(Attempt)
    /// No `closed` is expected for it.
    case close(Attempt, CloseReason)
    /// Send a ping on this attempt and report it as awaited.
    case ping(Attempt)
  }

  private struct Open {
    var attempt: Attempt
    var since: Millis
    /// Valid data has arrived.
    var proven = false
    /// Something awaits an answer since then (moved by any data).
    var awaitingSince: Millis?
    /// Last time anything was sent or received, for idle pings.
    var lastActivity: Millis
    /// A wake probe must be answered by then.
    var probeDeadline: Millis?
  }

  private enum Phase {
    /// Not connecting: not wanted, or no network.
    case down
    /// Waiting until then to try again.
    case waiting(Millis)
    /// Connecting; the last sign of progress was at `since`.
    case opening(Attempt, since: Millis)
    case open(Open)
  }

  private let config: LinkConfig
  private var random: CoreRandom
  private var now: Millis
  private var want = false
  private var network = true
  private var phase = Phase.down
  private var nextAttempt: UInt64 = 1
  /// Consecutive failures since the last good link.
  private var failures = 0
  private var queue = Queue<Output>()

  init(config: LinkConfig, now: Millis, random: CoreRandom) {
    self.config = config
    self.now = now
    self.random = random
  }

  /// The current attempt, opening or ready.
  var currentAttempt: Attempt? {
    switch phase {
    case let .open(open): open.attempt
    case let .opening(attempt, _): attempt
    case .down, .waiting: nil
    }
  }

  /// What the user should see.
  var status: LinkStatus {
    if !want { return .idle }
    if !network { return .waitingForNetwork }
    if case .open = phase { return .online }
    return .connecting
  }

  mutating func handle(_ input: Input, now time: Millis) {
    now = max(now, time)
    switch input {
    case let .want(value):
      let was = want
      want = value
      if value, !was {
        startOver()
      } else if !value {
        goDown(.notWanted)
      }

    case let .network(available):
      let was = network
      network = available
      if available, !was {
        startOver()
      } else if !available {
        goDown(.networkLost)
      }

    // An attempt still opening is kept: route changes come in bursts, and
    // restarting on each could keep any from ever opening.
    case .routeChanged:
      if case .open = phase { goDown(.routeChanged) }
      startOver()

    case .wake:
      if case var .open(open) = phase {
        open.probeDeadline = now + config.wakeProbe
        open.awaitingSince = open.awaitingSince ?? now
        phase = .open(open)
        queue.append(.ping(open.attempt))
      } else {
        startOver()
      }

    case let .progress(attempt):
      if case .opening(attempt, _) = phase {
        phase = .opening(attempt, since: now)
      } else if var open = openLink(attempt), open.awaitingSince != nil {
        open.awaitingSince = time
        phase = .open(open)
      }

    case let .ready(attempt):
      if case .opening(attempt, _) = phase {
        phase = .open(Open(attempt: attempt, since: now, lastActivity: now))
      }

    case let .heard(attempt):
      if var open = openLink(attempt) {
        open.proven = true
        open.probeDeadline = nil
        open.lastActivity = time
        if open.awaitingSince != nil { open.awaitingSince = time }
        phase = .open(open)
      }

    case let .awaiting(attempt, awaiting):
      if var open = openLink(attempt) {
        if awaiting {
          open.awaitingSince = open.awaitingSince ?? time
          open.lastActivity = time
        } else if open.probeDeadline == nil {
          open.awaitingSince = nil
        }
        phase = .open(open)
      }

    case let .stuck(attempt):
      if openLink(attempt) != nil {
        fail(attempt, .unresponsive)
      }

    case let .closed(attempt, close):
      if currentAttempt == attempt {
        closed(close)
      }

    case .timeout:
      break
    }
    runTimers()
  }

  mutating func takeOutput() -> Output? {
    queue.popFirst()
  }

  var deadline: Millis? {
    switch phase {
    case .down: nil
    case let .waiting(at): at
    case let .opening(_, since): since + config.connectTimeout
    case let .open(open):
      earliest(
        open.awaitingSince.map { $0 + config.answerTimeout } ?? open.lastActivity + config.idlePing,
        open.probeDeadline
      )
    }
  }

  private func openLink(_ attempt: Attempt) -> Open? {
    if case let .open(open) = phase, open.attempt == attempt { open } else { nil }
  }

  /// Circumstances changed: earlier failures say nothing, connect now.
  private mutating func startOver() {
    failures = 0
    if want, network, currentAttempt == nil {
      open()
    }
  }

  private mutating func open() {
    let attempt = Attempt(nextAttempt)
    nextAttempt += 1
    phase = .opening(attempt, since: now)
    queue.append(.open(attempt))
  }

  private mutating func goDown(_ reason: CloseReason) {
    if let attempt = currentAttempt {
      queue.append(.close(attempt, reason))
    }
    phase = .down
  }

  /// Whether the link has been good for a while.
  private var settled: Bool {
    if case let .open(open) = phase {
      open.proven && now - open.since >= config.settledAfter
    } else {
      false
    }
  }

  /// The current attempt failed or closed; schedule the next one.
  private mutating func closed(_ close: LinkClose) {
    if settled { failures = 0 }
    phase = .down
    guard want, network else { return }
    let wait: Millis
    switch close {
    case .server(1001), .server(1012):
      wait = random.uniform(0, config.drainSpread)
    case .server(1013):
      wait = random.uniform(config.overloadWait.0, config.overloadWait.1)
    default:
      let earlier = failures
      failures += 1
      if close == .keyLost, earlier == 0 {
        wait = 0
      } else {
        let step = config.backoff.isEmpty ? 0 : config.backoff[min(earlier, config.backoff.count - 1)]
        wait = random.jitter(step, permille: config.backoffJitter)
      }
    }
    phase = .waiting(now + wait)
  }

  private mutating func fail(_ attempt: Attempt, _ reason: CloseReason) {
    queue.append(.close(attempt, reason))
    if reason == .unresponsive, settled {
      // A good link that went silent was most likely lost on the way, and each
      // client notices at its own time: connect at once.
      phase = .down
      startOver()
      failures = 1
    } else {
      closed(.error)
    }
  }

  private mutating func runTimers() {
    switch phase {
    // `waiting` exists only while a connection is wanted and possible.
    case let .waiting(at) where at <= now:
      open()
    case let .opening(attempt, since) where now - since >= config.connectTimeout:
      fail(attempt, .connectTimeout)
    case var .open(open):
      let overdue = open.awaitingSince.map { $0 + config.answerTimeout <= now } ?? false
      if overdue || open.probeDeadline.map({ $0 <= now }) ?? false {
        fail(open.attempt, .unresponsive)
      } else if open.awaitingSince == nil, open.lastActivity + config.idlePing <= now {
        open.awaitingSince = now
        open.lastActivity = now
        phase = .open(open)
        queue.append(.ping(open.attempt))
      }
    default:
      break
    }
  }
}
