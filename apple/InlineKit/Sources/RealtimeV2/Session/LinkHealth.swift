import Logger
import RealtimeCore
import Synchronization

/// Reports each recovered connection once: how long it was down, how long and
/// how often it took to come back, and why it went.
struct LinkHealth {
  private var isOpen = false
  private var drop: (reason: String, at: Millis)?
  /// The attempts since the last time there was no reason not to be connected.
  private var attempts = 0
  private var firstAttempt: Millis = 0
  /// When the connection opened, until it is known what was missed.
  private var behindSince: Millis?

  mutating func opening(at now: Millis) {
    if attempts == 0 { firstAttempt = now }
    attempts += 1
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
    attempts = 0
    behindSince = now
  }

  /// Once per connection: how long until the client had what it missed.
  mutating func caughtUp(at now: Millis) {
    guard isOpen, let since = behindSince else { return }
    behindSince = nil
    PerformanceTrace.healthEvent("sync.catchup", data: ["duration_ms": Int(now - since), "success": true])
  }

  mutating func closed(_ reason: CloseReason, at now: Millis) {
    closed(Self.name(reason), isWanted: reason != .notWanted, hasNetwork: reason != .networkLost, at: now)
  }

  mutating func closed(_ close: LinkClose, at now: Millis) {
    closed(Self.name(close), isWanted: true, hasNetwork: true, at: now)
  }

  private mutating func closed(_ reason: String, isWanted: Bool, hasNetwork: Bool, at now: Millis) {
    if isOpen, isWanted { drop = (reason, now) }
    // Being signed out, in the background or without a network is not time spent
    // reconnecting.
    if isOpen || !isWanted || !hasNetwork { attempts = 0 }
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
