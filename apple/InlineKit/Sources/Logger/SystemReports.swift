import Foundation
import MetricKit
import StateReporting

/// Hangs, hitches and launches as the system measured them, sent as `app.system_day`: one event for the day and one for
/// each screen. It sees what the app can't, such as animation frames the GPU delivered late, and costs the app nothing.
/// The system hands over one report a day at most, for the day before.
@available(iOS 27.0, macOS 27.0, *)
@MainActor
final class SystemReports {
  static let event = "app.system_day"
  /// The day as a whole, beside the screens of `PerformanceMonitor.Screen`.
  static let wholeDay = "all"
  private static let domain = "chat.inline.screen"

  static var shared: SystemReports?

  private let manager = MetricManager(enabledStateReportingDomains: [StateReportingDomain(rawValue: domain)])
  private let reporter = StateReporter<Never, Never>.reporter(for: domain)

  init() {
    Task { [manager] in
      for await report in manager.metricReports { Self.send(report) }
    }
  }

  /// `nil` while the app is not in front.
  func show(_ screen: PerformanceMonitor.Screen?) {
    reporter.reportTransition(to: screen?.rawValue)
  }

  private static func send(_ report: MetricReport) {
    for data in events(of: report) {
      PerformanceTrace.healthEvent(event, data: data, build: report.environment?.applicationBuildVersion)
    }
  }

  static func events(of report: MetricReport) -> [[String: Any]] {
    let day = SystemDay(report.intervalEntries.fullDayEntry.values)
    let screens = report.stateEntries.filter { $0.state.domain == domain }.map { entry in
      var summary = SystemDay(entry.values)
      summary.active = entry.state.duration.seconds
      return (entry.state.label, summary)
    }
    return ([(wholeDay, day)] + screens).compactMap { screen, summary in
      guard var data = summary.data else { return nil }
      data["screen"] = screen
      // A day with an update in it says little about either build.
      data["mixed_builds"] = report.environment?.includesMultipleApplicationVersions
      return data
    }
  }
}

/// The numbers of one day, or of one screen during it.
struct SystemDay: Equatable {
  struct Bucket: Equatable {
    let from: TimeInterval
    let to: TimeInterval
    let count: Int
  }

  var active: TimeInterval?
  var hangs: [Bucket] = []
  var hitched: TimeInterval = 0
  var animated: TimeInterval = 0
  var launches: [Bucket] = []
  var resumes: [Bucket] = []

  /// The system gives ranges, so a sum takes the middle of each.
  private static func total(_ buckets: [Bucket]) -> TimeInterval {
    buckets.reduce(0) { $0 + ($1.from + $1.to) / 2 * Double($1.count) }
  }

  private static func average(_ buckets: [Bucket]) -> Int? {
    let count = buckets.reduce(0) { $0 + $1.count }
    return count == 0 ? nil : (total(buckets) / Double(count)).milliseconds
  }

  /// `nil` when the system measured nothing we send.
  var data: [String: Any]? {
    var data: [String: Any] = [:]
    if active != nil || !hangs.isEmpty {
      data["hang_count"] = hangs.reduce(0) { $0 + $1.count }
      data["hang_ms"] = Self.total(hangs).milliseconds
    }
    if animated > 0 {
      data["animated_ms"] = animated.milliseconds
      data["hitch_ms"] = hitched.milliseconds
      // Apple: under 5 is good, over 10 is bad.
      data["hitch_ms_per_s"] = (hitched / animated * 10_000).rounded() / 10
    }
    if let launch = Self.average(launches) {
      data["first_draw_ms"] = launch
      data["launch_count"] = launches.reduce(0) { $0 + $1.count }
    }
    data["resume_ms"] = Self.average(resumes)
    guard !data.isEmpty else { return nil }
    data["active_ms"] = active?.milliseconds
    return data
  }
}

@available(iOS 27.0, macOS 27.0, *)
extension SystemDay {
  init(_ results: [MetricResult]) {
    for result in results {
      switch result {
        case let .hangTime(metric): hangs = Self.buckets(metric.histogram)
        case let .hitchTime(metric):
          hitched = metric.totalHitchTime.seconds
          animated = metric.totalAnimationTime.seconds
        case let .timeToFirstDraw(metric): launches = Self.buckets(metric.histogram)
        case let .applicationResumeTime(metric): resumes = Self.buckets(metric.histogram)
        #if os(iOS)
        case let .totalForegroundTime(metric): active = metric.value.seconds
        #endif
        default: break
      }
    }
  }

  private static func buckets(_ histogram: Histogram<UnitDuration>) -> [Bucket] {
    histogram.buckets.map { Bucket(from: $0.lowerBound.seconds, to: $0.upperBound.seconds, count: $0.count) }
  }
}

private extension Measurement<UnitDuration> {
  var seconds: TimeInterval { converted(to: .seconds).value }
}
