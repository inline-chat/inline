import Foundation
import GRDB
import Logger

extension AppDatabase {
  /// Refreshes SQLite's query planner statistics in the app, 30 s after the database opens and daily after that.
  ///
  /// Nothing else updates them. The `ANALYZE` migrations of 2025-12-18 ran on whatever the file held that day: an
  /// empty file on a new install, or, right after a login sync, every chat with a few messages each. Statistics from
  /// then plan the chat catalog's last-message join as a scan of every message (0.8 s a fetch on an iPhone SE).
  /// `PRAGMA optimize` re-analyzes only tables whose size changed enough to matter, and `analysis_limit` samples
  /// each index, so a run holds the writer for under 100 ms with 40k messages (a MacBook Air: 70-80 ms).
  func schedulePlannerStatisticsRefresh() {
    // Only the app: an extension's process lives seconds, and the perf harness measures from launch.
    guard dbWriter is DatabasePool, !Bundle.main.bundlePath.hasSuffix(".appex") else { return }
    #if DEBUG
    guard !PerfHarnessFixture.isRequested else { return }
    #endif
    let writer = dbWriter
    Task.detached(priority: .background) {
      try? await Task.sleep(for: .seconds(30))
      while !Task.isCancelled {
        await Self.refreshPlannerStatistics(writer)
        try? await Task.sleep(for: .seconds(24 * 60 * 60))
      }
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
