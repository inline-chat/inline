import Foundation

public struct DelayedDestructiveActionToken: Hashable, Sendable {
  fileprivate let id: UUID
}

@MainActor
public final class DelayedDestructiveActionScheduler {
  public static let shared = DelayedDestructiveActionScheduler()

  private struct Pending: Sendable {
    let timer: Task<Void, Never>
    let commit: @MainActor @Sendable () async -> Void
  }

  private var pending: [UUID: Pending] = [:]

  public init() {}

  @discardableResult
  public func schedule(
    delay: TimeInterval = 5,
    onPerforming: (@MainActor @Sendable () -> Void)? = nil,
    action: @escaping @MainActor @Sendable () async throws -> Void,
    onSuccess: (@MainActor @Sendable () -> Void)? = nil,
    onFailure: (@MainActor @Sendable (Error) -> Void)? = nil
  ) -> DelayedDestructiveActionToken {
    let id = UUID()
    let token = DelayedDestructiveActionToken(id: id)
    let nanoseconds = UInt64(max(delay, 0) * 1_000_000_000)

    let timer = Task { @MainActor [weak self] in
      do {
        try await Task.sleep(nanoseconds: nanoseconds)
      } catch {
        return
      }

      guard let self, self.pending.removeValue(forKey: id) != nil else { return }

      do {
        onPerforming?()
        try await action()
        onSuccess?()
      } catch {
        onFailure?(error)
      }
    }

    // Committed early, the action runs quietly: its progress and success toasts would replace the
    // undo toast that replaced it. Failures still show.
    pending[id] = Pending(timer: timer) {
      do {
        try await action()
      } catch {
        onFailure?(error)
      }
    }

    return token
  }

  @discardableResult
  public func cancel(_ token: DelayedDestructiveActionToken) -> Bool {
    guard let entry = pending.removeValue(forKey: token.id) else {
      return false
    }

    entry.timer.cancel()
    return true
  }

  /// Runs every pending action now instead of waiting out its undo window. Call it before showing a
  /// new undo toast: the old toast goes away, so its action can no longer be undone, but it must not
  /// be lost either (Telegram's `UndoOverlayController` commits the previous action the same way).
  public func commitAll() {
    let entries = pending.values
    pending.removeAll()
    for entry in entries {
      entry.timer.cancel()
      Task { @MainActor in await entry.commit() }
    }
  }
}
