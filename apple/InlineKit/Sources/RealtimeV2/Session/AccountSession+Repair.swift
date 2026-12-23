import Auth
import Foundation
import InlineProtocol
import Logger
import RealtimeCore

/// Rebuilding a bucket from a snapshot: what the server skipped, what is too far
/// behind to replay, and a new account.
extension AccountSession {
  func repair(
    _ bucket: RealtimeCore.BucketKey,
    expected: Cursor,
    target: Cursor,
    reason: RepairReason
  ) async -> StoreResult {
    guard let token = mutationToken() else { return .failed(permanent: false) }
    let started = ContinuousClock.now
    log.info("Rebuilding a bucket from a snapshot bucket=\(BucketKey(bucket).kind) reason=\(reason)")
    let result: StoreResult
    do {
      switch bucket {
      case let .chat(peer): result = try await repairChat(peer, target, "\(reason)", token)
      case let .space(id): result = try await repairSpace(id, target, "\(reason)", token)
      case .user: result = try await repairAccount(target, expected: expected, reason, token)
      }
    } catch let TransactionError.rpcError(error) where error.meansNoAccess {
      return .failed(permanent: true)
    } catch {
      let cause = (error as? TransactionError)?.privacySafeErrorCategory ?? "\(type(of: error))"
      syncHealth.snapshotFailed(bucket, cause)
      return .failed(permanent: false)
    }
    let milliseconds = started.duration(to: .now).milliseconds
    PerformanceTrace.slowBreadcrumb(
      "sync repair was slow",
      category: "sync.repair",
      durationMs: Int(milliseconds),
      thresholdMs: 5000,
      data: ["bucket": BucketKey(bucket).kind, "reason": "\(reason)"]
    )
    return result
  }

  // MARK: - A chat

  private func repairChat(
    _ chatPeer: ChatPeer,
    _ target: Cursor,
    _ reason: String,
    _ token: AuthAccountMutationToken
  ) async throws -> StoreResult {
    let (peer, storage) = (Peer(chatPeer), dependencies.syncStorage)
    let key = BucketKey.chat(peer: peer)
    let historyRevision = try await storage.getHistoryRevision(for: key)
    let removalRevision = try await storage.getRemovalRevision()
    guard case let .getChat(chat) = try await fetch(.getChat, .getChat(.with {
      $0.peerID = peer.toInputPeer()
      $0.includeRecentMessages = true
    })) else { throw TransactionError.invalid }
    if case let .chat(id) = chatPeer, case let .user(user) = chat.chat.peerID.type, chat.chat.id == id {
      // It is a DM, and has its bucket under the other user's name.
      withCore { $0.directChat(chatID: id, userID: user.userID, now: $1) }
      return .failed(permanent: false)
    }
    guard chat.isCoherent(for: peer) else { throw TransactionError.invalid }
    var keys: Set<TransactionExecutionKey> = [.init(namespace: "chat-mutation", value: "thread:\(chat.chat.id)")]
    if case let .user(id) = chatPeer { keys.insert(.init(namespace: "chat-mutation", value: "user:\(id)")) }
    let snapshot = ChatRepairSnapshot(
      peer: peer,
      chat: chat,
      pinnedMessages: [],
      targetState: BucketState(target),
      mutationToken: token,
      reason: reason,
      expectedRemovalRevision: removalRevision,
      expectedHistoryRevision: historyRevision,
      allowsHistoryRows: canReadHistory(keys)
    )
    let state = await writes.run { [applyUpdates = dependencies.applyUpdates] in
      await applyUpdates.repairChat(snapshot)
    }
    return state.map { .committed(Cursor($0), probe: false) } ?? .failed(permanent: false)
  }

  // MARK: - A space

  private func repairSpace(
    _ id: Int64,
    _ target: Cursor,
    _ reason: String,
    _ token: AuthAccountMutationToken
  ) async throws -> StoreResult {
    let removalRevision = try await dependencies.syncStorage.getRemovalRevision()
    guard case let .getSpace(space) = try await fetch(.getSpace, .getSpace(.with { $0.spaceID = id })),
          space.hasSpace, space.space.id == id
    else { throw TransactionError.invalid }
    let snapshot = SpaceRepairSnapshot(
      spaceID: id,
      snapshot: space,
      targetState: BucketState(target),
      mutationToken: token,
      reason: reason,
      expectedRemovalRevision: removalRevision
    )
    let state = await writes.run { [applyUpdates = dependencies.applyUpdates] in
      await applyUpdates.repairSpace(snapshot)
    }
    return state.map { .committed(Cursor($0), probe: false) } ?? .failed(permanent: false)
  }

  // MARK: - The account

  /// The account's snapshot is its chats, profile and settings. They are asked
  /// for after a position is captured, and everything since that position is
  /// replayed on top, so nothing falls between them.
  private func repairAccount(
    _ target: Cursor,
    expected: Cursor,
    _ reason: RepairReason,
    _ token: AuthAccountMutationToken
  ) async throws -> StoreResult {
    let isStart = reason == .bootstrap
    let replacesCatalog = isStart || reason == .tooLong
    // The position goes past changes that were never applied.
    let dropsUnlisted = reason == .skipped || reason == .refused
    // What is stored may be ahead of the server here. The store then keeps what
    // is newer, and takes the rest.
    let isAudit = isStart || reason == .serverRewound
    var checkpoint = if isStart, target.seq > expected.seq {
      BucketState(target)
    } else {
      try await capturePosition(atLeast: isAudit ? Cursor() : target)
    }
    // What happened to the account since its position is fetched after this, not
    // skipped: only that says which chats it lost.
    if reason == .serverRewound {
      checkpoint = BucketState(date: checkpoint.date, seq: min(checkpoint.seq, expected.seq))
    }

    let removalRevision = try await dependencies.syncStorage.getRemovalRevision()
    // Before the list is made: a chat that comes after it is not missing there.
    let catalogBefore = try await dependencies.syncStorage.getAccountCatalog()
    async let fetchedMe = fetch(.getMe, .getMe(.init()))
    async let fetchedSettings = fetch(.getUserSettings, .getUserSettings(.init()))
    guard case let .getChats(chats) = try await fetch(.getChats, .getChats(.init())) else {
      throw TransactionError.invalid
    }
    let admission = ColdHistoryBootstrapAdmission(
      expectedRemovalRevision: removalRevision,
      allowedChatIDs: Set(chats.chats.map(\.id))
    )
    var catalog: UserBootstrapCatalogPersistence?
    if isStart {
      // The chat list of a new account shows as soon as it is there.
      let part = UserBootstrapProjectionSnapshot(
        projection: .chats(chats),
        checkpointState: checkpoint,
        mutationToken: token,
        catalogHistoryAdmission: admission,
        catalogBefore: catalogBefore
      )
      guard case let .chats(persisted)? = await persist(part) else { return .failed(permanent: false) }
      install(persisted.seededStates)
      catalog = persisted
    }
    guard case let .getMe(me) = try await fetchedMe, case let .getUserSettings(settings) = try await fetchedSettings
    else { throw TransactionError.invalid }
    if isStart {
      for projection in [UserBootstrapProjection.me(me), .settings(settings)] {
        let part = UserBootstrapProjectionSnapshot(
          projection: projection, checkpointState: checkpoint, mutationToken: token
        )
        guard await persist(part) != nil else { return .failed(permanent: false) }
      }
    }
    // Chats and spaces that go beyond the checkpoint are followed up to here.
    let replayThrough = replacesCatalog ? try await capturePosition(atLeast: Cursor(checkpoint)) : nil
    let snapshot = UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: settings,
      checkpointState: checkpoint,
      replayThroughState: replayThrough,
      targetState: checkpoint.seq < target.seq ? checkpoint : BucketState(target),
      mutationToken: token,
      bootstrapCatalogPersistence: catalog,
      catalogHistoryAdmission: admission,
      replacesActiveCatalog: replacesCatalog,
      dropsUnlisted: dropsUnlisted,
      catalogBefore: catalogBefore,
      requiresProjectionAudit: isAudit,
      reason: "\(reason)"
    )
    let outcome = await writes.run { [applyUpdates = dependencies.applyUpdates] in
      await applyUpdates.repairUser(snapshot)
    }
    // What came after the position may bring back what the list did not have.
    let probe = replacesCatalog || dropsUnlisted || isAudit
    switch outcome {
    case let .applied(state, seeded, _, retired):
      retire(retired)
      install(seeded)
      return .committed(Cursor(state), probe: probe)
    case let .pending(finalization, seeded):
      retire(finalization.retiredBucketKeys)
      install(seeded)
      return await finalize(finalization, probe: probe)
    case let .superseded(current, _):
      return .conflict(current: Cursor(current))
    case nil:
      return .failed(permanent: false)
    }
  }

  private func capturePosition(atLeast target: Cursor) async throws -> BucketState {
    guard case let .getUpdatesState(state) = try await fetch(.getUpdatesState, .getUpdatesState(.init())),
          state.hasSeq, state.date > 0, Int64(state.seq) >= target.seq
    else { throw TransactionError.invalid }
    return BucketState(date: state.date, seq: Int64(state.seq))
  }

  private func persist(_ part: UserBootstrapProjectionSnapshot) async -> UserBootstrapProjectionPersistence? {
    await writes.run { [applyUpdates = dependencies.applyUpdates] in
      await applyUpdates.persistUserBootstrapProjection(part)
    }
  }

  /// The account's position may pass the snapshot only once each chat and space
  /// in it is as new as the snapshot says it is.
  private func finalize(_ finalization: UserRepairFinalization, probe: Bool) async -> StoreResult {
    let resolved = await withTaskGroup(of: (BucketKey, UserRepairTargetResolution?).self) { group in
      for (key, seq) in finalization.catchUpTargets {
        group.addTask { (key, await self.resolve(key, seq)) }
      }
      var resolved: [BucketKey: UserRepairTargetResolution] = [:]
      for await (key, resolution) in group { resolved[key] = resolution }
      return resolved
    }
    guard resolved.count == finalization.catchUpTargets.count else { return .failed(permanent: false) }
    let state = await writes.run { [applyUpdates = dependencies.applyUpdates] in
      await applyUpdates.finalizeUserRepair(finalization, resolvedTargets: resolved)
    }
    return state.map { .committed(Cursor($0), probe: probe) } ?? .failed(permanent: false)
  }

  private func resolve(_ key: BucketKey, _ seq: Int64) async -> UserRepairTargetResolution? {
    guard let bucket = RealtimeCore.BucketKey(key) else { return nil }
    if seq > 0 {
      guard await reach(bucket, seq) else { return nil }
      return UserRepairTargetResolution(state: BucketState(core.cursor(bucket)), authoritative: false)
    }
    // The snapshot did not say how new it is: ask, until there is nothing left.
    for _ in 0 ..< 5 {
      let cursor = core.cursor(bucket)
      guard case let .getUpdates(page)? = try? await fetch(.getUpdates, .getUpdates(.with {
        $0.bucket = key.toProtocolBucket()
        $0.startSeq = cursor.seq
        $0.totalLimit = 1
      })) else { return nil }
      if page.seq <= cursor.seq {
        return UserRepairTargetResolution(state: BucketState(cursor), authoritative: true)
      }
      guard await reach(bucket, page.seq) else { return nil }
    }
    return nil
  }

  private func reach(_ bucket: RealtimeCore.BucketKey, _ seq: Int64) async -> Bool {
    await wait { $0.reach(bucket, seq: seq, timeout: 120_000, now: $1) } == .reached
  }

  // MARK: - Buckets a snapshot moved

  func install(_ states: [BucketKey: BucketState]) {
    for (key, state) in states {
      guard let bucket = RealtimeCore.BucketKey(key) else { continue }
      withCore { $0.moved(bucket, to: Cursor(state), now: $1) }
    }
  }

  private func retire(_ keys: Set<BucketKey>) {
    for key in keys where key != .user {
      guard let bucket = RealtimeCore.BucketKey(key) else { continue }
      withCore { $0.retire(bucket, now: $1) }
    }
  }
}

private extension RpcError {
  var meansNoAccess: Bool {
    [.peerIDInvalid, .chatIDInvalid, .spaceIDInvalid].contains(errorCode)
  }
}

private extension GetChatResult {
  /// It is the chat that was asked for, and its recent messages are its newest
  /// ones without a hole at the end.
  func isCoherent(for peer: Peer) -> Bool {
    guard hasChat, hasDialog, chat.id > 0, dialog.chatID == chat.id, chat.peerID == peer,
          pinnedMessageIds.allSatisfy({ $0 > 0 }), Set(pinnedMessageIds).count == pinnedMessageIds.count,
          messages.count <= 100,
          messages.allSatisfy({ $0.id > 0 && $0.chatID == chat.id && $0.peerID == chat.peerID }),
          zip(messages, messages.dropFirst()).allSatisfy({ $0.id > $1.id })
    else { return false }
    let last = chat.hasLastMsgID ? chat.lastMsgID : 0
    return last > 0 ? messages.first?.id == last : messages.isEmpty
  }
}
