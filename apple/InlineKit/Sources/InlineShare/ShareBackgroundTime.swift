import Foundation

/// Asks iOS not to suspend the extension while something finishes, which it otherwise does as soon
/// as the sheet closes or the person leaves the app that is sharing. iOS decides how long that is.
enum ShareBackgroundTime {
  static func run<Value: Sendable>(reason: String, _ operation: @Sendable () async -> Value) async -> Value {
    #if os(iOS)
    let done = DispatchSemaphore(value: 0)
    // The activity lasts as long as this block does. iOS calls it again when time is up, and
    // suspends the process then if the first call hasn't returned.
    ProcessInfo.processInfo.performExpiringActivity(withReason: reason) { isExpiring in
      if isExpiring { done.signal() } else { done.wait() }
    }
    defer { done.signal() }
    #endif
    return await operation()
  }
}
