import Foundation
import os

/// The provider neither answered nor reported any progress for too long.
struct ShareProviderStalled: Error {}

/// One load from an `NSItemProvider`. Whichever comes first ends it: the provider's callback, its
/// silence, or the task's cancellation; the last two also cancel the provider's `Progress`.
/// Providers may never call back, or call back late, so waiting for them alone can hang a share.
final class ShareProviderLoad<Value: Sendable>: Sendable {
  private struct State {
    var continuation: CheckedContinuation<Value, any Error>?
    var result: Result<Value, any Error>?
    var progress: Progress?
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())

  /// The load is over; a late callback has nothing left to do.
  var isDone: Bool { state.withLock { $0.result != nil } }

  /// Returns false when the load had already ended, so the caller can drop what it made.
  @discardableResult
  func finish(_ result: Result<Value, any Error>) -> Bool {
    let (isFirst, continuation) = state.withLockUnchecked { state -> (Bool, CheckedContinuation<Value, any Error>?) in
      guard state.result == nil else { return (false, nil) }
      state.result = result
      defer { state.continuation = nil }
      return (true, state.continuation)
    }
    continuation?.resume(with: result)
    return isFirst
  }

  /// Starts the load and waits for it. `start` returns the provider's progress, if it has one.
  /// `patience`: how long the provider may go without an answer or any progress. A download from
  /// iCloud may take as long as it needs while it moves.
  func value(patience: Duration, start: (ShareProviderLoad<Value>) -> Progress?) async throws -> Value {
    let watch = Task {
      var last = -1.0
      while !isDone {
        let fraction = state.withLockUnchecked { $0.progress?.fractionCompleted ?? 0 }
        guard fraction != last else { return cancel(with: ShareProviderStalled()) }
        last = fraction
        try await Task.sleep(for: patience)
      }
    }
    defer { watch.cancel() }
    return try await withTaskCancellationHandler {
      try Task.checkCancellation()
      let progress = start(self)
      state.withLockUnchecked { $0.progress = progress }
      if Task.isCancelled { cancel(with: CancellationError()) }
      return try await withCheckedThrowingContinuation { continuation in
        let result = state.withLockUnchecked { state -> Result<Value, any Error>? in
          if state.result == nil { state.continuation = continuation }
          return state.result
        }
        if let result { continuation.resume(with: result) }
      }
    } onCancel: {
      cancel(with: CancellationError())
    }
  }

  private func cancel(with error: any Error) {
    let progress = state.withLockUnchecked { $0.progress }
    finish(.failure(error))
    progress?.cancel()
  }
}
