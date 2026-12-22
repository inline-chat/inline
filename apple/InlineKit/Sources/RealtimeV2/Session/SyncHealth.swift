import Logger
import RealtimeCore

/// What goes wrong in sync, and how loudly to say so. Sync recovers from all of
/// it by trying again, so a trouble is an error once, and a warning each time it
/// comes back before the bucket works again.
struct SyncHealth {
  struct Report: Equatable {
    enum Level { case info, warning, error }

    var level: Level
    var message: String
    /// Telemetry groups errors by it.
    var category: String
  }

  private struct Trouble: Hashable {
    var bucket: RealtimeCore.BucketKey?
    var problem: String
  }

  /// How often fetching a bucket failed in a row. Without a bucket: asking which
  /// ones have news.
  private var failures: [RealtimeCore.BucketKey?: Int] = [:]
  /// Why the server did not serve the last request.
  private var refusals: [RealtimeCore.BucketKey?: String] = [:]
  /// Why the last snapshot could not be fetched.
  private var snapshotFailures: [RealtimeCore.BucketKey: String] = [:]
  private var told: Set<Trouble> = []

  /// Failures in a row that are no longer just a bad moment.
  private static let manyFailures = 5

  /// Something could not be fetched for a while now.
  var isStuck: Bool { failures.values.contains { $0 >= Self.manyFailures } }

  mutating func refused(_ bucket: RealtimeCore.BucketKey?, _ cause: String) {
    refusals[bucket] = cause
  }

  mutating func fetched(_ bucket: RealtimeCore.BucketKey?) {
    failures[bucket] = nil
    refusals[bucket] = nil
  }

  mutating func snapshotFailed(_ bucket: RealtimeCore.BucketKey, _ cause: String) {
    snapshotFailures[bucket] = cause
  }

  /// The bucket moved on: whatever comes next is new trouble.
  mutating func stored(_ bucket: RealtimeCore.BucketKey) {
    fetched(bucket)
    snapshotFailures[bucket] = nil
    told = told.filter { $0.bucket != bucket }
  }

  mutating func note(_ problem: SyncProblem, _ bucket: RealtimeCore.BucketKey?) -> Report {
    let place = bucket.map { BucketKey($0).kind } ?? "account"
    let snapshotFailure = bucket.flatMap { snapshotFailures.removeValue(forKey: $0) }
    func report(_ level: Report.Level, _ name: String, _ details: String) -> Report {
      Report(level: level, message: "Sync: \(name) bucket=\(place) \(details)", category: "sync:\(place):\(name)")
    }
    switch problem {
    case .requestFailed:
      return fetchFailed(bucket, "requestFailed", refusals.removeValue(forKey: bucket) ?? "no_answer", report)
    // The store never saw it.
    case .storeFailed where snapshotFailure != nil:
      return fetchFailed(bucket, "snapshotFailed", snapshotFailure!, report)
    case .retired:
      // Nobody asks for it any more.
      if let bucket { stored(bucket) }
      return report(.info, problem.name, "")
    case .malformed, .behindTarget, .storeFailed, .storeRefused, .liveConflict:
      let isNew = told.insert(Trouble(bucket: bucket, problem: problem.name)).inserted
      let details = if case let .malformed(reason) = problem { "reason=\(reason)" } else { "" }
      return report(isNew ? .error : .warning, problem.name, details)
    }
  }

  private mutating func fetchFailed(
    _ bucket: RealtimeCore.BucketKey?,
    _ name: String,
    _ cause: String,
    _ report: (Report.Level, String, String) -> Report
  ) -> Report {
    let count = failures[bucket, default: 0] + 1
    failures[bucket] = count
    return report(count == Self.manyFailures ? .error : .warning, name, "cause=\(cause) in_a_row=\(count)")
  }
}

/// Names a trouble so that telemetry can group it: what happened, never to whom.
struct SessionTrouble: PrivacySafeErrorCategoryProviding {
  let privacySafeErrorCategory: String
}
