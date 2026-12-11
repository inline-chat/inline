import Foundation
import GRDB
import Logger

#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

extension AppDatabase {
  /// Refreshes SQLite's query planner statistics in the app, at most once after launch and daily after that.
  ///
  /// Nothing else updates them. The `ANALYZE` migrations of 2025-12-18 ran on whatever the file held that day: an
  /// empty file on a new install, or, right after a login sync, every chat with a few messages each. Statistics from
  /// then plan the chat catalog's last-message join as a scan of every message (0.8 s a fetch on an iPhone SE).
  /// `PRAGMA optimize` re-analyzes only tables whose size changed enough to matter, and `analysis_limit` samples
  /// each index, so a run holds the writer for under 100 ms with 40k messages (a MacBook Air: 70-80 ms), up to
  /// 300 ms on a large, cold file. `PlannerStatisticsSchedule` places that hold where nobody waits on it.
  func schedulePlannerStatisticsRefresh() {
    // Only the app: an extension's process lives seconds, and the perf harness measures from launch.
    guard dbWriter is DatabasePool, !Bundle.main.bundlePath.hasSuffix(".appex") else { return }
    #if DEBUG
    guard !PerfHarnessFixture.isRequested else { return }
    #endif
    let writer = dbWriter
    Task { @MainActor in
      PlannerStatisticsScheduler.start(writer: writer)
    }
  }

  static func refreshPlannerStatistics(_ writer: any DatabaseWriter) async {
    let startedAt = Date()
    do {
      try await writer.writeWithoutTransaction { db in
        try db.execute(sql: "PRAGMA analysis_limit = 400")
        // 0x10002: consider every table, not only the ones this connection queried since it opened.
        try db.execute(sql: "PRAGMA optimize = 0x10002")
      }
      log.debug(
        "Refreshed planner statistics in \(Int(Date().timeIntervalSince(startedAt) * 1_000)) ms"
      )
    } catch {
      log.error("Failed to refresh planner statistics", error: error)
    }
  }
}

/// When the planner statistics refresh runs. It is due 30 s after launch and a day after each run, and then waits
/// for the app to leave the foreground (iOS) or stop being frontmost (macOS), so its writer hold never lands on a
/// tap or a scroll. An app that stays in front, such as a Mac app left frontmost all day, still runs it an hour
/// after it was due.
struct PlannerStatisticsSchedule: Equatable {
  /// Launch work and the first sync come first.
  static let launchDelay: TimeInterval = 30
  static let interval: TimeInterval = 24 * 60 * 60
  static let activeGrace: TimeInterval = 60 * 60

  private(set) var dueAt: Date

  init(launchedAt: Date) {
    dueAt = launchedAt.addingTimeInterval(Self.launchDelay)
  }

  /// Past this the refresh runs even while the app is in front.
  var fallbackAt: Date { dueAt.addingTimeInterval(Self.activeGrace) }

  /// Whether to run now: on leaving the foreground once due, or on a timer check (`appActive` is the app's state
  /// then) once due in the background, or past the fallback in front.
  func shouldRun(appActive: Bool, at now: Date) -> Bool {
    now >= (appActive ? fallbackAt : dueAt)
  }

  /// When the timer next checks: at the due time (the app may be in the background then), else at the fallback.
  func nextCheck(after now: Date) -> Date {
    now < dueAt ? dueAt : fallbackAt
  }

  mutating func didRun(at now: Date) {
    dueAt = now.addingTimeInterval(Self.interval)
  }
}

@MainActor
private final class PlannerStatisticsScheduler {
  private static var current: PlannerStatisticsScheduler?

  static func start(writer: any DatabaseWriter) {
    guard current == nil else { return }
    current = PlannerStatisticsScheduler(writer: writer)
  }

  private let writer: any DatabaseWriter
  private var schedule: PlannerStatisticsSchedule
  private var running = false
  private var observers: [NSObjectProtocol] = []
  private var timer: Task<Void, Never>?

  private init(writer: any DatabaseWriter) {
    self.writer = writer
    schedule = PlannerStatisticsSchedule(launchedAt: Date())
    let center = NotificationCenter.default
    #if os(iOS)
    let names = [UIApplication.didEnterBackgroundNotification]
    #elseif os(macOS)
    let names = [NSApplication.didResignActiveNotification, NSApplication.didHideNotification]
    #else
    let names: [Notification.Name] = []
    #endif
    observers = names.map { name in
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.appBecameInactive() }
      }
    }
    timer = Task { [weak self] in
      while !Task.isCancelled {
        guard let wake = self?.schedule.nextCheck(after: Date()) else { return }
        try? await Task.sleep(for: .seconds(max(1, wake.timeIntervalSinceNow)))
        guard let self, !Task.isCancelled else { return }
        if schedule.shouldRun(appActive: Self.appIsActive, at: Date()) {
          await refresh()
        }
      }
    }
  }

  private static var appIsActive: Bool {
    #if os(iOS)
    UIApplication.shared.applicationState == .active
    #elseif os(macOS)
    // `NSApp` is nil in a process without an application (a CLI lab): nothing waits on the writer there.
    NSApp?.isActive ?? false
    #else
    true
    #endif
  }

  private func appBecameInactive() {
    guard schedule.shouldRun(appActive: false, at: Date()) else { return }
    #if os(iOS)
    // Keep running while iOS suspends the app. If the time runs out first, iOS suspends the run mid-statement;
    // the file is in the app's own container, so a held lock cannot get the app killed, and the run resumes on
    // return. An interrupted optimize keeps the old statistics.
    if backgroundTask == .invalid {
      backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Refreshing planner statistics") {
        [weak self] in MainActor.assumeIsolated { self?.endBackgroundTask() }
      }
    }
    Task {
      await refresh()
      endBackgroundTask()
    }
    #else
    Task { await refresh() }
    #endif
  }

  #if os(iOS)
  private var backgroundTask = UIBackgroundTaskIdentifier.invalid

  private func endBackgroundTask() {
    guard backgroundTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(backgroundTask)
    backgroundTask = .invalid
  }
  #endif

  private func refresh() async {
    guard !running else { return }
    running = true
    await AppDatabase.refreshPlannerStatistics(writer)
    schedule.didRun(at: Date())
    running = false
  }
}
