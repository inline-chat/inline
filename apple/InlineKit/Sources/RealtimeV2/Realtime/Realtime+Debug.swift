import Foundation

/// What sync has done since the account signed in, for the settings screens.
public struct SyncStats: Sendable {
  public var directUpdatesApplied: Int64 = 0
  public var bucketUpdatesApplied: Int64 = 0
  public var bucketFetchFailures: Int64 = 0
  public var lastSyncDate: Int64 = 0
  public var buckets: [SyncBucketSnapshot] = []
}

public struct SyncBucketSnapshot: Sendable {
  public let key: BucketKey
  public let seq: Int64
  public let date: Int64
  public let isFetching: Bool
  public let needsFetch: Bool
}

extension RealtimeV2 {
  public func getSyncStats() async -> SyncStats {
    await session?.currentStats ?? SyncStats()
  }
}

#if DEBUG || DEBUG_BUILD
extension RealtimeV2 {
  public func runSyncDebugScenario(_ scenario: SyncDebugScenario) async -> SyncDebugScenarioResult {
    let (succeeded, summary): (Bool, String)
    switch scenario {
    case .forceDiscovery:
      await session?.discover()
      (succeeded, summary) = (true, String(localized: "Queued discovery and user bucket catch-up."))
    case .clearStateAndFetch:
      succeeded = await restart { await $0.clearSyncState() }
      summary = succeeded
        ? String(localized: "Cleared sync cursors and queued discovery.")
        : String(localized: "Failed to clear sync state.")
    case .seedZeroDateAndFetch:
      succeeded = await restart { await $0.setState(SyncState(lastSyncDate: 0)) }
      summary = succeeded
        ? String(localized: "Stored lastSyncDate=0 and queued discovery.")
        : String(localized: "Failed to save zero global sync date.")
    case .seedStaleDateAndFetch:
      let date = Int64(Date().timeIntervalSince1970) - 15 * 24 * 3600
      succeeded = await restart { await $0.setState(SyncState(lastSyncDate: date)) }
      summary = succeeded
        ? String(localized: "Stored 15-day-old lastSyncDate and queued discovery.")
        : String(localized: "Failed to save stale global sync date.")
    case .rewindUserBucketAndFetch:
      let result = await rewind(.user, by: 25)
      (succeeded, summary) = (result.succeeded, result.summary)
    }
    return SyncDebugScenarioResult(scenario: scenario, succeeded: succeeded, summary: summary)
  }

  public func runSyncDebugBucketScenario(
    _ scenario: SyncDebugBucketScenario,
    key: BucketKey
  ) async -> SyncDebugActionResult {
    switch scenario {
    case .fetchLatest: await rewind(key, by: 0)
    case .rewind25AndFetch: await rewind(key, by: 25)
    case .rewindToZeroAndFetch: await rewind(key, by: .max)
    }
  }

  public func cycleConnectionForSyncDebug() async -> SyncDebugActionResult {
    guard let session = await currentSession() else {
      return SyncDebugActionResult(
        succeeded: false,
        summary: String(localized: "Sign in before cycling the realtime connection.")
      )
    }
    await session.handle(.routeChanged)
    let deadline = ContinuousClock.now + .seconds(15)
    while await !session.isOnline, ContinuousClock.now < deadline {
      try? await Task.sleep(for: .milliseconds(100))
    }
    return await session.isOnline
      ? SyncDebugActionResult(
        succeeded: true,
        summary: String(localized: "Cycled the real connection owner and reached authenticated open; reconnect discovery is running normally.")
      )
      : SyncDebugActionResult(
        succeeded: false,
        summary: String(localized: "Connection cycle did not reopen within 15 seconds (state: \("connecting")).")
      )
  }

  /// Edits what is stored and starts over from it, as a new launch would.
  private func restart(_ edit: @Sendable (any SyncStorage) async -> Bool) async -> Bool {
    guard await edit(syncStorage) else { return false }
    await restartSession()
    return true
  }

  private func rewind(_ key: BucketKey, by count: Int64) async -> SyncDebugActionResult {
    let bucket = await session?.currentStats.buckets.first { $0.key == key }
    guard let bucket else {
      return SyncDebugActionResult(
        succeeded: false,
        summary: String(localized: "The selected bucket is no longer tracked. Refresh sync stats and try again.")
      )
    }
    let seq = count < bucket.seq ? bucket.seq - count : 0
    let state = BucketState(date: seq == 0 ? 0 : bucket.date, seq: seq)
    guard await restart({ await $0.setBucketState(for: key, state: state) }) else {
      return SyncDebugActionResult(
        succeeded: false,
        summary: String(localized: "Failed to save the rewound user-bucket cursor.")
      )
    }
    await session?.catchUp([key: bucket.seq])
    return SyncDebugActionResult(
      succeeded: true,
      summary: "\(key.kind): \(bucket.seq) → \(seq)"
    )
  }
}

public enum SyncDebugScenario: String, CaseIterable, Identifiable, Sendable {
  case forceDiscovery
  case clearStateAndFetch
  case seedZeroDateAndFetch
  case seedStaleDateAndFetch
  case rewindUserBucketAndFetch

  public var id: String {
    rawValue
  }

  public var title: String {
    switch self {
      case .forceDiscovery:
        String(localized: "Force Discovery")
      case .clearStateAndFetch:
        String(localized: "Clear Cursors + Fetch")
      case .seedZeroDateAndFetch:
        String(localized: "Seed Zero Date + Fetch")
      case .seedStaleDateAndFetch:
        String(localized: "Seed Stale Date + Fetch")
      case .rewindUserBucketAndFetch:
        String(localized: "Rewind User Bucket")
    }
  }

  public var detail: String {
    switch self {
      case .forceDiscovery:
        String(localized: "Queues getUpdatesState and the user bucket without changing local cursors.")
      case .clearStateAndFetch:
        String(localized: "Clears global and bucket cursors, then runs normal discovery from a cold local state.")
      case .seedZeroDateAndFetch:
        String(localized: "Clears the global checkpoint so the next discovery requests a fresh current checkpoint.")
      case .seedStaleDateAndFetch:
        String(localized: "Stores a 15-day-old global cursor so discovery runs from the real persisted date.")
      case .rewindUserBucketAndFetch:
        String(localized: "Moves only the user-bucket cursor back by 25 sequences and runs its normal catch-up path.")
    }
  }

  public var systemImage: String {
    switch self {
      case .forceDiscovery:
        "arrow.clockwise"
      case .clearStateAndFetch:
        "trash.circle.fill"
      case .seedZeroDateAndFetch:
        "0.circle.fill"
      case .seedStaleDateAndFetch:
        "calendar.badge.clock"
      case .rewindUserBucketAndFetch:
        "backward.end.circle.fill"
    }
  }
}

public enum SyncDebugBucketScenario: String, CaseIterable, Identifiable, Sendable {
  case fetchLatest
  case rewind25AndFetch
  case rewindToZeroAndFetch

  public var id: String {
    rawValue
  }

  public var title: String {
    switch self {
      case .fetchLatest:
        String(localized: "Fetch Latest")
      case .rewind25AndFetch:
        String(localized: "Rewind 25 + Fetch")
      case .rewindToZeroAndFetch:
        String(localized: "Rewind to Zero + Fetch")
    }
  }

  public var detail: String {
    switch self {
      case .fetchLatest:
        String(localized: "Runs an authoritative latest fetch without changing the cursor first.")
      case .rewind25AndFetch:
        String(localized: "Rewinds only this bucket by 25 sequences and exercises normal replay.")
      case .rewindToZeroAndFetch:
        String(localized: "Resets only this bucket to zero; a backlog over 1,000 exercises TOO_LONG recovery.")
    }
  }
}

public struct SyncDebugActionResult: Sendable {
  public let succeeded: Bool
  public let summary: String

  public init(succeeded: Bool, summary: String) {
    self.succeeded = succeeded
    self.summary = summary
  }
}

public struct SyncDebugScenarioResult: Sendable {
  public let scenario: SyncDebugScenario
  public let succeeded: Bool
  public let summary: String

  public init(scenario: SyncDebugScenario, succeeded: Bool, summary: String) {
    self.scenario = scenario
    self.succeeded = succeeded
    self.summary = summary
  }
}
#endif
