import Logger
import RealtimeCore
import Synchronization

/// Reports each recovered connection once: how long it was down, how long and
/// how often it took to come back, and why it went. Reports once, too, when the
/// client has been trying for long and does not get through.
struct LinkHealth {
  /// A connection that does not come about.
  struct Stuck: Equatable {
    var milliseconds: Millis
    var attempts: Int
    /// How the attempt before this one ended.
    var reason: String
    var cause: String
  }

  /// Trying for this long is no longer just a bad moment.
  private static let stuckAfter: Millis = 60000
  /// Attempts follow each other faster. A longer pause means that the process or
  /// the machine was asleep.
  private static let asleepAfter: Millis = 90000

  private var isOpen = false
  private var drop: (reason: String, at: Millis)?
  /// The attempts since the last time there was no reason not to be connected.
  private var attempts = 0
  private var firstAttempt: Millis = 0
  private var latestAttempt: Millis = 0
  private var latestEnd = (reason: "none", cause: "none")
  private var isStuckReported = false
  /// When the connection opened, until it is known what was missed.
  private var behindSince: Millis?

  /// An attempt begins. Returns what to report if there were too many.
  mutating func opening(at now: Millis) -> Stuck? {
    if attempts > 0, now - latestAttempt > Self.asleepAfter { startOver() }
    if attempts == 0 { firstAttempt = now }
    latestAttempt = now
    attempts += 1
    guard !isStuckReported, now - firstAttempt >= Self.stuckAfter else { return nil }
    isStuckReported = true
    return Stuck(
      milliseconds: now - firstAttempt,
      attempts: attempts,
      reason: latestEnd.reason,
      cause: latestEnd.cause
    )
  }

  /// There is a reason not to be connected. That is not time spent reconnecting.
  mutating func paused(isWanted: Bool) {
    startOver()
    if !isWanted { drop = nil }
  }

  private mutating func startOver() {
    attempts = 0
    isStuckReported = false
    latestEnd = ("none", "none")
  }

  mutating func opened(at now: Millis) {
    isOpen = true
    if let drop {
      var data: [String: Any] = [
        "down_ms": Int(now - drop.at),
        "reconnect_ms": Int(now - firstAttempt),
        "drop_reason": drop.reason,
        "attempts": attempts,
      ]
      if let name = RealtimeTelemetryContext.protocolName { data["protocol"] = name }
      PerformanceTrace.healthEvent("realtime.connection.recovered", data: data)
    }
    breadcrumb("open")
    drop = nil
    startOver()
    behindSince = now
  }

  /// Once per connection: how long until the client had what it missed, or
  /// stopped waiting for what it cannot get.
  mutating func caughtUp(at now: Millis, hasEverything: @autoclosure () -> Bool) {
    guard isOpen, let since = behindSince else { return }
    behindSince = nil
    PerformanceTrace.healthEvent(
      "sync.catchup",
      data: ["duration_ms": Int(now - since), "success": hasEverything()]
    )
  }

  mutating func closed(_ reason: CloseReason, at now: Millis) {
    closed(Self.name(reason), cause: "none", isWanted: reason != .notWanted, at: now)
  }

  /// `cause` is what the transport says about it.
  mutating func closed(_ close: LinkClose, cause: String?, at now: Millis) {
    closed(Self.name(close), cause: cause ?? "none", isWanted: true, at: now)
  }

  private mutating func closed(_ reason: String, cause: String, isWanted: Bool, at now: Millis) {
    if isOpen {
      if isWanted { drop = (reason, now) }
      startOver()
    }
    latestEnd = (reason, cause)
    isOpen = false
    breadcrumb(isWanted ? "backoff" : "stopped", reason)
  }

  /// The words telemetry knows. It drops any other.
  static func name(_ reason: CloseReason) -> String {
    switch reason {
    case .connectTimeout: "connect_timeout"
    case .unresponsive: "ping_timeout"
    case .routeChanged: "network_route_changed"
    case .networkLost: "network_unavailable"
    case .notWanted: "user_stop"
    }
  }

  static func name(_ close: LinkClose) -> String {
    switch close {
    case .error: "transport_error"
    case .server: "transport_disconnected"
    case .keyLost: "key_lost"
    }
  }

  private func breadcrumb(_ state: String, _ reason: String = "none") {
    PerformanceTrace.breadcrumb(
      "realtime connection state",
      category: "realtime.connection",
      level: .info,
      data: ["state": state, "reason": reason, "attempt": attempts]
    )
  }
}

/// The protocol carrying the current connection. Transport selection records it when a connection
/// authenticates; errors are tagged with it and connection telemetry reads it on open.
public enum RealtimeTelemetryContext {
  private static let current = Mutex<String?>(nil)

  public static var protocolName: String? { current.withLock { $0 } }

  static func recordProtocol(_ name: String) {
    current.withLock { $0 = name }
    PerformanceTrace.setDiagnosticTag("realtime.protocol", value: name)
  }
}
