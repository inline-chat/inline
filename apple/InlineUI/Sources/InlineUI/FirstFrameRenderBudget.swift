import Foundation
import QuartzCore

/// Lets a media view finish its local work (decoding a downloaded photo, blurring a tiny thumbnail) on the main
/// thread, so it shows its final content in the frame it first appears in instead of a placeholder that a later
/// frame replaces. The time is capped per turn of the main run loop: a chat opening on many photos, or a busy CPU
/// that makes each decode slow, spends it quickly and the rest take the views' async paths.
@MainActor
public enum FirstFrameRenderBudget {
  /// Main-thread time one run-loop turn may spend; about one 60 Hz frame on top of the turn's own work.
  static let perTurn: CFTimeInterval = 0.016

  private static var spent: CFTimeInterval = 0
  private static var resetScheduled = false

  /// Whether work may still run on the main thread this turn.
  public static var hasRemaining: Bool { spent < perTurn }

  /// Runs `work` now when the turn has time left and charges it, else returns nil without running it.
  public static func run<T>(_ work: () -> T?) -> T? {
    guard hasRemaining else { return nil }
    scheduleReset()
    let start = CACurrentMediaTime()
    defer { spent += CACurrentMediaTime() - start }
    return work()
  }

  /// Main-queue blocks run on the next turn, after the current one has committed its frame.
  private static func scheduleReset() {
    guard !resetScheduled else { return }
    resetScheduled = true
    DispatchQueue.main.async {
      spent = 0
      resetScheduled = false
    }
  }
}
