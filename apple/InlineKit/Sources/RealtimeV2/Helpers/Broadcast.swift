import Foundation
import Synchronization

/// Hands every value to everybody listening.
final class Broadcast<Value: Sendable>: Sendable {
  private let listeners = Mutex<[UUID: AsyncStream<Value>.Continuation]>([:])

  func send(_ value: Value) {
    for listener in listeners.withLock({ Array($0.values) }) { listener.yield(value) }
  }

  /// A stream of what is sent from now on, keeping the newest while nobody reads.
  func stream(startingWith first: Value? = nil, keeping limit: Int) -> AsyncStream<Value> {
    let (stream, continuation) = AsyncStream.makeStream(of: Value.self, bufferingPolicy: .bufferingNewest(limit))
    let id = UUID()
    if let first { continuation.yield(first) }
    listeners.withLock { $0[id] = continuation }
    continuation.onTermination = { [weak self] _ in
      _ = self?.listeners.withLock { $0.removeValue(forKey: id) }
    }
    return stream
  }
}
