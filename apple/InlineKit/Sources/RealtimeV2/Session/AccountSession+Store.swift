import Auth
import Foundation
import InlineProtocol
import RealtimeCore

/// What sync writes, one write at a time in the order the core gave them. Every
/// one is a single transaction that names the cursor it expects, so a stale
/// writer is refused inside it.
extension AccountSession {
  func store(_ id: OperationID, _ write: StoreWrite) {
    if case let .repair(bucket, expected, target, reason) = write {
      // It fetches first. Only its writes take their turn.
      run { session in
        let result = await session.repair(bucket, expected: expected, target: target, reason: reason)
        await session.stored(id, result)
      }
    } else {
      writes.add { [weak self] in await self?.perform(id, write) }
    }
  }

  private func stored(_ id: OperationID, _ result: StoreResult) {
    handle(.stored(id, result))
    // What work waited for may have come from another device.
    if case .committed = result { reconsiderHeldWork() }
  }

  /// Proves, inside each write, that the data still belongs to this account.
  func mutationToken() -> AuthAccountMutationToken? {
    guard !hasEnded, let token = try? dependencies.auth.beginAccountMutation(), token.userID == owner.accountID
    else { return nil }
    return token
  }

  private func perform(_ id: OperationID, _ write: StoreWrite) async {
    guard !hasEnded else { return }
    stored(id, await result(of: write))
  }

  private func result(of write: StoreWrite) async -> StoreResult {
    guard let token = mutationToken() else { return .failed(permanent: false) }
    switch write {
    case let .apply(bucket, fetched, expected, through, updates, sidecars):
      return await apply(
        updates,
        sidecars: sidecars,
        source: fetched ? .syncCatchup : .realtime,
        commit: UpdateBucketCommit(
          key: BucketKey(bucket),
          state: BucketState(through),
          expectedStartState: BucketState(expected),
          expectedRemovalRevision: fetched && expected.seq == 0 ? removalRevisions[bucket] : nil
        ),
        token: token
      )
    case let .seed(bucket, expected, cursor):
      let commit = UpdateBucketCommit(
        key: BucketKey(bucket),
        state: BucketState(cursor),
        expectedStartState: BucketState(expected)
      )
      return await apply([], sidecars: nil, source: .syncCatchup, commit: commit, token: token)
    case let .applyDirect(updates):
      let result = await dependencies.applyUpdates.apply(
        updates: updates,
        source: .realtime,
        sidecars: nil,
        bucketCommit: nil,
        mutationToken: token
      )
      stats.directUpdatesApplied += Int64(result.appliedCount)
      if result.succeeded { return .done }
      // A grant names people and chats that may not be here yet. The bucket it
      // came from has it again, with everything it needs.
      return .failed(permanent: !updates.contains(where: \.changesAccess))
    case let .saveCheckpoint(date):
      return await dependencies.syncStorage.setState(SyncState(lastSyncDate: date)) ? .done : .failed(permanent: false)
    case .repair:
      return .failed(permanent: false)
    }
  }

  private func apply(
    _ updates: [Update],
    sidecars: UpdateSidecars?,
    source: UpdateApplySource,
    commit: UpdateBucketCommit,
    token: AuthAccountMutationToken
  ) async -> StoreResult {
    let result = await dependencies.applyUpdates.apply(
      updates: updates,
      source: source,
      sidecars: sidecars,
      bucketCommit: commit,
      mutationToken: token
    )
    if result.succeeded {
      stats.bucketUpdatesApplied += Int64(result.appliedCount)
      return .committed(Cursor(result.committedBucketState ?? commit.state), probe: false)
    }
    switch result.failure {
    case let .cursorChanged(_, _, actual): return .conflict(current: Cursor(actual))
    case let .rejected(category): return .failed(permanent: UpdateApplyFailure.isPermanent(category))
    // Something was removed while the page was on its way: read it again.
    case .removalRevisionChanged, nil: return .failed(permanent: false)
    }
  }

  func note(_ problem: SyncProblem, _ bucket: RealtimeCore.BucketKey?) {
    let place = bucket.map { "\(BucketKey($0).kind)" } ?? "account"
    switch problem {
    case .requestFailed:
      stats.bucketFetchFailures += 1
      log.warning("Sync could not fetch updates, and will retry bucket=\(place)")
    case .retired, .behindTarget:
      log.info("Sync: \(problem.rawValue) bucket=\(place)")
    case .malformed, .storeFailed, .storeRefused, .liveConflict:
      log.error("Sync: \(problem.rawValue) bucket=\(place)")
    }
  }
}

extension AccountSession {
  var currentStats: SyncStats {
    var stats = stats
    stats.lastSyncDate = core.lastSyncDate
    stats.buckets = core.positions.sorted { $0.bucket < $1.bucket }.map {
      SyncBucketSnapshot(
        key: BucketKey($0.bucket),
        seq: $0.cursor.seq,
        date: $0.cursor.date,
        isFetching: $0.isFetching,
        needsFetch: $0.needsFetch
      )
    }
    return stats
  }

  func discover() {
    withCore { $0.discover(now: $1) }
  }
}

extension UpdateApplyFailure {
  /// The same updates will fail the same way next time: only a snapshot helps.
  static func isPermanent(_ category: String) -> Bool {
    ["sync_apply:reducer_failed", "sync_apply:sidecars", "sync_apply:dialog_counts"].contains {
      category.hasPrefix($0)
    } && !category.hasSuffix(":database_busy")
  }
}

private extension Update {
  var changesAccess: Bool {
    switch update {
    case .participantAdd, .participantDelete, .participantGroupAdd, .participantGroupDelete, .chatPermissions: true
    default: false
    }
  }
}

// MARK: - The core's names and the store's

extension RealtimeCore.BucketKey {
  init?(_ key: BucketKey) {
    switch key {
    case .user: self = .user
    case let .space(id): self = .space(id)
    case let .chat(peer):
      switch peer.type {
      case let .user(user): self = .chat(.user(user.userID))
      case let .chat(chat): self = .chat(.chat(chat.chatID))
      case nil: return nil
      }
    }
  }

  init?(_ bucket: UpdateBucket) {
    switch bucket.type {
    case .user: self = .user
    case let .space(space): self = .space(space.spaceID)
    case let .chat(chat):
      switch chat.peerID.type {
      case let .user(user): self = .chat(.user(user.userID))
      case let .chat(chat): self = .chat(.chat(chat.chatID))
      default: return nil
      }
    case nil: return nil
    }
  }
}

extension BucketKey {
  init(_ key: RealtimeCore.BucketKey) {
    self = switch key {
    case .user: .user
    case let .space(id): .space(id: id)
    case let .chat(peer): .chat(peer: Peer(peer))
    }
  }

  var kind: String {
    switch self {
    case .user: "user"
    case .space: "space"
    case .chat: "chat"
    }
  }
}

extension Peer {
  init(_ peer: ChatPeer) {
    self = .with {
      switch peer {
      case let .user(id): $0.user.userID = id
      case let .chat(id): $0.chat.chatID = id
      }
    }
  }
}

extension Cursor {
  init(_ state: BucketState) {
    self.init(seq: state.seq, date: state.date)
  }
}

extension BucketState {
  init(_ cursor: Cursor) {
    self.init(date: cursor.date, seq: cursor.seq)
  }
}
