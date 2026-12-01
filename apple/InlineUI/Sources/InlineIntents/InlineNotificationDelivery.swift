import Foundation
import UserNotifications

/// A request-local completion gate. Expiry must not wait for the main queue.
public final class InlineNotificationDelivery: @unchecked Sendable {
  /// Why the request finished. Only the call that wins reports it, so each request ends once.
  public enum FinishReason: String, Sendable {
    /// Enrichment finished, or the request was published before any.
    case completed
    /// A newer request reused this extension instance.
    case superseded
    /// The system's time for the extension ran out.
    case expired
  }

  private let lock = NSLock()
  private var fallback: UNNotificationContent
  private var handler: ((UNNotificationContent, FinishReason) -> Void)?
  private var cancellations: [@Sendable () -> Void] = []

  public convenience init(content: UNNotificationContent, handler: @escaping (UNNotificationContent) -> Void) {
    self.init(content: content) { content, _ in handler(content) }
  }

  public init(
    content: UNNotificationContent,
    handler: @escaping (UNNotificationContent, FinishReason) -> Void
  ) {
    fallback = content.copy() as! UNNotificationContent
    self.handler = handler
  }

  public var isPending: Bool { lock.withLock { handler != nil } }

  @discardableResult
  public func updateFallback(_ content: UNNotificationContent) -> Bool {
    let snapshot = content.copy() as! UNNotificationContent
    return lock.withLock {
      guard handler != nil else { return false }
      fallback = snapshot
      return true
    }
  }

  public func cancelOnFinish(_ cancel: @escaping @Sendable () -> Void) {
    let alreadyFinished = lock.withLock {
      guard handler != nil else { return true }
      cancellations.append(cancel)
      return false
    }
    if alreadyFinished { cancel() }
  }

  public func finish(with content: UNNotificationContent? = nil, reason: FinishReason = .completed) {
    let completion = lock.withLock { () -> (() -> Void)? in
      guard let handler else { return nil }
      self.handler = nil
      let result = content ?? fallback
      let cancellations = self.cancellations
      self.cancellations = []
      return {
        cancellations.forEach { $0() }
        handler(result, reason)
      }
    }
    // Neither client callbacks nor task cancellation may run while holding the lock.
    completion?()
  }
}
