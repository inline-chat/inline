import InlineProtocol
import RealtimeV2

/// Sync's store in memory: which updates were applied, and up to where.
public actor TestStore: ApplyUpdates, SyncStorage {
  public private(set) var state: SyncState
  public private(set) var cursors: [BucketKey: BucketState]
  /// Every applied update, in order.
  public private(set) var applied: [Update] = []
  public private(set) var repairs: [String] = []
  /// The snapshots the account was rebuilt from.
  public private(set) var accounts: [UserRepairSnapshot] = []
  /// Fails the next writes.
  private var failures: [UpdateApplyFailure] = []
  private var failedRepairs = 0
  private var failedRevisions = 0
  /// The removals the store knows of.
  private var removalRevision: Int64 = 0
  private var catalog = AccountCatalog()
  /// What each stored page said it knew of removals.
  public private(set) var expectedRevisions: [Int64?] = []
  private var gate: Gate?
  private var isReadable = true
  /// How often it could not say where sync was.
  public private(set) var refusedReads = 0
  /// What the account's snapshot says of chats and spaces that are behind it.
  private var catchUpTargets: [BucketKey: Int64] = [:]
  private var failedFinalizations = 0
  /// How each try to finish a repair of the account said its targets were reached.
  public private(set) var finalizations: [[BucketKey: UserRepairTargetResolution]] = []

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

  /// While it is not readable, it cannot say where sync was.
  public func setReadable(_ value: Bool) { isReadable = value }

  /// Makes repairs of the account wait until these buckets got there; 0 is for
  /// one whose position the snapshot does not know.
  public func setCatchUpTargets(_ targets: [BucketKey: Int64]) { catchUpTargets = targets }

  /// The bucket is no longer here, and starts from nothing if it comes back.
  public func remove(_ bucket: BucketKey) { cursors[bucket] = nil }

  /// Fails the next times a repair of the account is finished.
  public func failFinalizations(_ times: Int) { failedFinalizations = times }

  struct Unreadable: Error {}

  public func getRemovalRevision() throws -> Int64 {
    if failedRevisions > 0 {
      failedRevisions -= 1
      throw Unreadable()
    }
    return removalRevision
  }

  public func getAccountCatalog() -> AccountCatalog { catalog }

  public func setCatalog(_ value: AccountCatalog) { catalog = value }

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
    accounts.append(snapshot)
    // Like the app's store, it keeps a position that is ahead, and then only looks
    // at the chats if it is told to.
    let stored = getBucketState(for: .user)
    let isAhead = stored.seq >= snapshot.checkpointState.seq
    if isAhead, !snapshot.requiresProjectionAudit {
      return .superseded(currentState: stored, replayThroughState: snapshot.replayThroughState)
    }
    let proposed = isAhead ? stored : snapshot.checkpointState
    guard catchUpTargets.isEmpty else {
      repairs.append("user, pending")
      return .pending(
        finalization: UserRepairFinalization(
          expectedUserState: stored,
          expectedUserStateExists: cursors[.user] != nil,
          proposedUserState: proposed,
          replayThroughState: snapshot.replayThroughState,
          catchUpTargets: catchUpTargets,
          mutationToken: snapshot.mutationToken
        ),
        seededStates: [:]
      )
    }
    repairs.append("user")
    cursors[.user] = proposed
    return .applied(state: proposed, seededStates: [:], replayThroughState: nil, retiredBucketKeys: [])
  }

  public func finalizeUserRepair(
    _ finalization: UserRepairFinalization,
    resolvedTargets: [BucketKey: UserRepairTargetResolution]
  ) -> BucketState? {
    finalizations.append(resolvedTargets)
    // The app's store refuses anything else.
    guard Set(resolvedTargets.keys) == Set(finalization.catchUpTargets.keys),
          finalization.catchUpTargets.allSatisfy({ key, seq in
            guard let resolved = resolvedTargets[key], getBucketState(for: key).seq >= resolved.state.seq
            else { return false }
            return seq == 0 ? resolved.authoritative : resolved.state.seq >= seq
          }),
          getBucketState(for: .user) == finalization.expectedUserState
    else { return nil }
    if failedFinalizations > 0 {
      failedFinalizations -= 1
      return nil
    }
    repairs.append("user")
    cursors[.user] = finalization.proposedUserState
    return finalization.proposedUserState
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

  public func getState() throws -> SyncState {
    guard isReadable else {
      refusedReads += 1
      throw Unreadable()
    }
    return state
  }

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
