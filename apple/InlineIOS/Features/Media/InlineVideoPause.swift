import InlineKit

/// Keeps chat videos from playing for as long as someone holds it. Pauses nest by count, and each
/// one ends exactly once: with its owner, however that goes away.
@MainActor
final class InlineVideoPause {
  private let reason: InlineVideoPlayback.Pause

  init(_ reason: InlineVideoPlayback.Pause) {
    self.reason = reason
    InlineVideoPlayback.shared.pause(reason)
  }

  deinit {
    let reason = reason
    Task { @MainActor in InlineVideoPlayback.shared.resume(reason) }
  }
}
