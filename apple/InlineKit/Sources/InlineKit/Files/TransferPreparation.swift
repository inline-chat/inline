import Foundation

enum TransferPreparationError: LocalizedError, Sendable {
  case timedOut

  var errorDescription: String? { String(localized: "Preparing this file took too long. Please try attaching it again.") }
}

/// The cancellation hook stops the underlying AVFoundation operation, allowing
/// its structured task to settle before a caller releases temporary artifacts.
enum TransferPreparation {
  static func withDeadline<Value: Sendable>(
    seconds: Double,
    cancel: @escaping @Sendable () -> Void,
    operation: @escaping @Sendable () async throws -> Value
  ) async throws -> Value {
    try await withTaskCancellationHandler {
      try await withThrowingTaskGroup(of: Value.self) { group in
        group.addTask { try await operation() }
        group.addTask {
          try await sleepWhileRunning(seconds: seconds)
          cancel()
          throw TransferPreparationError.timedOut
        }
        defer { group.cancelAll() }
        return try await group.next()!
      }
    } onCancel: {
      cancel()
    }
  }

  /// Counts only time the app runs, in steps of at most a second: a step the app spent suspended
  /// (the clock runs on meanwhile) counts as one step, so a preparation that was paused there
  /// isn't cut short when the app comes back.
  static func sleepWhileRunning(seconds: Double) async throws {
    var counted = 0.0
    while counted < seconds {
      let step = min(1, seconds - counted)
      try await Task.sleep(for: .seconds(step))
      counted += step
    }
  }
}
