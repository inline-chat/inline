import os

/// How much the writer has taken so far, of both tracks together.
final class WriterProgress: Sendable {
  private let taken = OSAllocatedUnfairLock(initialState: 0)

  var count: Int { taken.withLock { $0 } }
  func record() { taken.withLock { $0 += 1 } }
}

/// Tells a stuck writer from a slow one. The writer holds the sound back until the picture catches
/// up, so one track may wait for minutes on a busy device while the other still moves: only a
/// writer that takes nothing of either is stuck.
///
/// Counts the waits, not the clock: time spent suspended in the background isn't a stall.
struct WriterStall {
  static let patience = 30.0

  private var progress: Int
  private var waited = 0.0

  init(at progress: Int) { self.progress = progress }

  var isStuck: Bool { waited >= Self.patience }

  mutating func waited(_ seconds: Double, progress latest: Int) {
    waited = latest == progress ? waited + seconds : 0
    progress = latest
  }
}
