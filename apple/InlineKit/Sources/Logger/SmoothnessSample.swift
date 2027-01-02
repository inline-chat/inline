import Foundation

/// What a person could feel on one screen while using the app: main-thread work long enough to notice. Times and
/// counts only.
struct SmoothnessSample: Equatable {
  /// Uninterrupted main-thread work, in seconds. Apple: under 100 ms feels instant, and from 250 ms it is a hang.
  static let lag = 0.05
  static let hitch = 0.1
  static let hang = 0.25
  static let freeze = 2.0

  /// Less use than this without a hang waits for the next summary.
  static let minimumActive = 5.0
  /// A rate over less scrolling than this says nothing.
  static let minimumScroll = 1.0

  var active: TimeInterval = 0
  var scrolled: TimeInterval = 0
  private(set) var lags = 0
  private(set) var hitches = 0
  private(set) var hangs = 0
  private(set) var freezes = 0
  private(set) var stalled: TimeInterval = 0
  /// The part of `stalled` in hangs and freezes. Against `active` it is Apple's hang rate, in seconds per hour.
  private(set) var hung: TimeInterval = 0
  private(set) var scrollStalled: TimeInterval = 0
  private(set) var worst: TimeInterval = 0

  mutating func blocked(for duration: TimeInterval, scrolling: Bool) {
    guard duration >= Self.lag else { return }
    switch duration {
      case Self.freeze...: freezes += 1
      case Self.hang...: hangs += 1
      case Self.hitch...: hitches += 1
      default: lags += 1
    }
    stalled += duration
    if duration >= Self.hang { hung += duration }
    if scrolling { scrollStalled += duration }
    worst = max(worst, duration)
  }

  var isWorthSending: Bool {
    active >= Self.minimumActive || worst >= Self.hang
  }

  var data: [String: Any] {
    var data: [String: Any] = [
      "active_ms": active.milliseconds,
      "lag_count": lags,
      "hitch_count": hitches,
      "hang_count": hangs,
      "freeze_count": freezes,
      "stalled_ms": stalled.milliseconds,
      "hang_ms": hung.milliseconds,
      "worst_ms": worst.milliseconds,
    ]
    if scrolled >= Self.minimumScroll {
      data["scroll_ms"] = scrolled.milliseconds
      data["scroll_stalled_ms"] = scrollStalled.milliseconds
    }
    return data
  }
}

/// How long the screen took to answer one kind of input on one screen. `duration_ms` stands for the whole visit, by the
/// rule of the web's Interaction to Next Paint: the longest answer, leaving out one for every 50.
struct ResponseSample: Equatable {
  /// Where a delay starts to be felt, and where it no longer feels instant, in seconds.
  static let slow = 0.05
  static let verySlow = 0.1

  /// Fewer than this with nothing very slow wait for the next summary.
  static let minimumCount = 5

  private var answers: [TimeInterval] = []

  mutating func add(_ duration: TimeInterval) {
    answers.append(duration)
  }

  private func count(from limit: TimeInterval) -> Int {
    answers.count { $0 >= limit }
  }

  var isWorthSending: Bool {
    answers.count >= Self.minimumCount || count(from: Self.verySlow) > 0
  }

  var data: [String: Any] {
    guard !answers.isEmpty else { return [:] }
    let sorted = answers.sorted(by: >)
    return [
      "duration_ms": sorted[sorted.count / 50].milliseconds,
      "p50_ms": sorted[sorted.count / 2].milliseconds,
      "avg_ms": (sorted.reduce(0, +) / Double(sorted.count)).milliseconds,
      "worst_ms": sorted[0].milliseconds,
      "input_count": sorted.count,
      "over_50_count": count(from: Self.slow),
      "over_100_count": count(from: Self.verySlow),
    ]
  }
}

extension TimeInterval {
  var milliseconds: Int { Int((self * 1_000).rounded()) }
}
