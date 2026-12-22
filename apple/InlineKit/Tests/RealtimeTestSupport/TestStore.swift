import InlineProtocol
import RealtimeV2

/// Sync's store in memory: which updates were applied, and up to where.
public actor TestStore: ApplyUpdates, SyncStorage {
  public private(set) var state: SyncState
  public private(set) var cursors: [BucketKey: BucketState]
  /// Every applied update, in order.
  public private(set) var applied: [Update] = []
  public private(set) var repairs: [String] = []
  /// Fails the next writes.
  private var failures: [UpdateApplyFailure] = []
  private var failedRepairs = 0
  private var failedRevisions = 0
  /// The removals the store knows of.
  private var removalRevision: Int64 = 0
  /// What each stored page said it knew of removals.
  public private(set) var expectedRevisions: [Int64?] = []
  private var gate: Gate?

  public init(lastSyncDate: Int64 = 0, cursors: [BucketKey: BucketState] = [:]) {
    state = SyncState(lastSyncDate: lastSyncDate)
    self.cursors = cursors
  }

  public func fail(with failure: UpdateApplyFailure, times: Int = 1) {
    failures += Array(repeating: failure, count: times)
  }

  /// Fails the next repairs of the account.
  public func failRepairs(_ times: Int) { failedRepairs = times }

  /// Fails the next reads of what was removed.
  public func failRevisions(_ times: Int) { failedRevisions = times }

  struct Unreadable: Error {}

  public func getRemovalRevision() throws -> Int64 {
    if failedRevisions > 0 {
      failedRevisions -= 1
      throw Unreadable()
    }
    return removalRevision
  }

  public func setRemovalRevision(_ value: Int64) { removalRevision = value }

  /// Holds every write until the gate opens.
  public func hold(at gate: Gate) { self.gate = gate }

  public func appliedMessages() -> [Int64] { applied.map(\.newMessage.message.id) }

  // MARK: - ApplyUpdates

  public func apply(
    updates: [Update], source: UpdateApplySource, sidecars: UpdateSidecars?
  ) async -> UpdateApplyResult {
    await apply(updates: updates, source: source, sidecars: sidecars, bucketCommit: nil)
  }

  public func apply(
    updates: [Update], source _: UpdateApplySource, sidecars _: UpdateSidecars?, bucketCommit: UpdateBucketCommit?
  ) async -> UpdateApplyResult {
    await gate?.pass()
    if !failures.isEmpty {
      return UpdateApplyResult(appliedCount: 0, failedCount: updates.count, failure: failures.removeFirst())
    }
    if let commit = bucketCommit {
      let current = cursors[commit.key] ?? BucketState(date: 0, seq: 0)
      if let expected = commit.expectedStartState, expected != current {
        return UpdateApplyResult(
          appliedCount: 0, failedCount: updates.count,
          failure: .cursorChanged(bucket: commit.key, expected: expected, actual: current)
        )
      }
      cursors[commit.key] = commit.state
      expectedRevisions.append(commit.expectedRemovalRevision)
    }
    applied += updates
    return UpdateApplyResult(appliedCount: updates.count, failedCount: 0, committedBucketState: bucketCommit?.state)
  }

  public func repairChat(_ snapshot: ChatRepairSnapshot) -> BucketState? {
    repairs.append("chat")
    cursors[.chat(peer: snapshot.peer)] = snapshot.targetState
    return snapshot.targetState
  }

  public func repairSpace(_ snapshot: SpaceRepairSnapshot) -> BucketState? {
    repairs.append("space")
    cursors[.space(id: snapshot.spaceID)] = snapshot.targetState
    return snapshot.targetState
  }

  public func repairUser(_ snapshot: UserRepairSnapshot) -> UserRepairOutcome? {
    // The app's store refuses anything else.
    let window = snapshot.replayThroughState
    guard snapshot.checkpointState.date > 0,
          snapshot.replacesActiveCatalog
            ? window.map({ $0.date > 0 && $0.seq >= snapshot.checkpointState.seq }) ?? false
            : window == nil
    else { return nil }
    if failedRepairs > 0 {
      failedRepairs -= 1
      return nil
    }
    repairs.append("user")
    cursors[.user] = snapshot.checkpointState
    return .applied(state: snapshot.checkpointState, seededStates: [:], replayThroughState: nil, retiredBucketKeys: [])
  }

  public func persistUserBootstrapProjection(
    _ snapshot: UserBootstrapProjectionSnapshot
  ) -> UserBootstrapProjectionPersistence? {
    switch snapshot.projection {
    case .me: .me
    case .settings: .settings
    case .chats:
      .chats(UserBootstrapCatalogPersistence(
        checkpointState: snapshot.checkpointState,
        userStateAtPersistence: cursors[.user] ?? BucketState(date: 0, seq: 0),
        seededStates: [:], catchUpTargets: [:], retiredBucketKeys: []
      ))
    }
  }

  // MARK: - SyncStorage

  public func getState() -> SyncState { state }

  public func setState(_ state: SyncState) -> Bool {
    self.state = state
    return true
  }

  public func getBucketStates() -> [BucketKey: BucketState] { cursors }
  public func getBucketState(for key: BucketKey) -> BucketState { cursors[key] ?? BucketState(date: 0, seq: 0) }

  public func setBucketState(for key: BucketKey, state: BucketState) -> Bool {
    cursors[key] = state
    return true
  }

  public func clearSyncState() -> Bool {
    state = SyncState(lastSyncDate: 0)
    cursors.removeAll()
    return true
  }
}

/// Lets nobody through until it is opened.
public actor Gate {
  private var isOpen = false
  private var waiting: [CheckedContinuation<Void, Never>] = []
  public private(set) var arrivals = 0

  public init() {}

  public func pass() async {
    arrivals += 1
    guard !isOpen else { return }
    await withCheckedContinuation { waiting.append($0) }
  }

  public func open() {
    isOpen = true
    for waiter in waiting { waiter.resume() }
    waiting.removeAll()
  }
}

/// Waits until something is so.
public func eventually(
  within limit: Duration = .seconds(5),
  _ condition: () async -> Bool
) async -> Bool {
  let deadline = ContinuousClock.now + limit
  while await !condition() {
    if ContinuousClock.now >= deadline { return false }
    try? await Task.sleep(for: .milliseconds(5))
  }
  return true
}
