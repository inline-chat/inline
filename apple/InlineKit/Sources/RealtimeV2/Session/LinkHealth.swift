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
  }

  mutating func closed(_ reason: String, at now: Millis) {
    let isWanted = reason != CloseReason.notWanted.rawValue
    if isOpen, isWanted { drop = (reason, now) }
    // Being signed out, in the background or without a network is not time spent
    // reconnecting.
    if isOpen || !isWanted || reason == CloseReason.networkLost.rawValue { attempts = 0 }
    isOpen = false
    breadcrumb("closed", reason)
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
