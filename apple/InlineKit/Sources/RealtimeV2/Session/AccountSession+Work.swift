import Foundation
import InlineProtocol
import RealtimeCore

typealias WorkCaller = CheckedContinuation<RpcResult.OneOf_Result?, any Error>

/// One queued transaction.
struct Work {
  /// Why it does not go yet.
  enum Hold {
    /// Something it depends on does not exist on the server.
    case dependency
    /// Changes to the history it reads are on their way.
    case history
  }

  var record: TransactionWrapper
  var caller: WorkCaller?
  var hold: Hold?
  /// It was started, so what it changes may be changing now.
  var isActive = false
  var applying: Task<Void, Never>?
  /// How it ended, when that was decided here and not by the core.
  var verdict: (any Error)?
}

/// Work that has its place in line while its optimistic change and its record
/// are being saved.
struct Submission {
  let id: TransactionId
  let lane: String?
  let invalidatesHistory: Bool
  var placed: (record: TransactionWrapper, caller: WorkCaller?)?
}

enum Reconsidering {
  case idle, running, again
}

/// Queued transactions. The core decides when each step happens; what a
/// transaction is, its saved record and what its result does stay here.
///
/// A record is saved before the server can see the work and removed after its
/// result is in the database, so a crash at any point leaves either no trace or
/// something the next launch can finish.
extension AccountSession {
  // MARK: - Submitting

  /// Shows the transaction's optimistic change and saves its record. Throws,
  /// after telling the transaction, when it cannot be taken.
  nonisolated func admit(_ record: TransactionWrapper, requiresOptimisticState: Bool = true) async throws {
    let transaction = record.transaction
    if transaction.ephemeralConfig != nil, await !isOnline {
      await transaction.failed(error: .timeout)
      throw TransactionError.timeout
    }
    guard !Task.isCancelled, await reserve(record) else {
      await transaction.cancelled()
      throw CancellationError()
    }
    do {
      // Together: the row appears as soon as it can, and a crash has next to no
      // time to fall between the two.
      async let isSaved = save(record)
      await transaction.optimistic()
      if requiresOptimisticState, await !transaction.validateOptimisticState() {
        throw TransactionError.rejectedBeforeExecution
      }
      guard await isSaved else { throw TransactionError.persistenceFailed }
      await releaseDependents()
      try Task.checkCancellation()
    } catch {
      await abandon(record.id)
      await transaction.cancelled()
      throw error
    }
  }

  private func reserve(_ record: TransactionWrapper) -> Bool {
    guard beginRunning() else { return false }
    submissions.append(Submission(
      id: record.id,
      lane: record.transaction.executionKey?.lane,
      invalidatesHistory: record.transaction.invalidatesHistory
    ))
    return true
  }

  /// Saves a read that nobody waits for when the process ends before it can go
  /// out: the next launch makes it.
  func keep(_ record: TransactionWrapper) async -> Bool {
    guard ending == .terminating, record.transaction.isSavedRead else { return false }
    return await save(record)
  }

  private func abandon(_ id: TransactionId) {
    removeRecord(id)
    submissions.removeAll { $0.id == id }
    finishedRunning()
    submitPlaced()
    reconsiderHeldWork()
  }

  /// Puts admitted work in line and waits for its result.
  func perform(_ record: TransactionWrapper) async throws -> RpcResult.OneOf_Result? {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { place(record, caller: $0) }
    } onCancel: {
      Task { await self.cancel(record.id) }
    }
  }

  /// Puts admitted work in line.
  func enqueue(_ record: TransactionWrapper) {
    place(record, caller: nil)
  }

  private func place(_ record: TransactionWrapper, caller: WorkCaller?) {
    defer { finishedRunning() }
    guard let index = submissions.firstIndex(where: { $0.id == record.id }) else {
      caller?.resume(throwing: CancellationError())
      return
    }
    submissions[index].placed = (record, caller)
    if hasEnded {
      submissions[index].placed!.caller = nil
      caller?.resume(throwing: CancellationError())
    } else {
      submitPlaced()
    }
  }

  /// Hands work to the core in the order it was admitted, whichever was saved
  /// first.
  private func submitPlaced() {
    guard hasRestoredWork, !hasEnded else { return }
    var waitingLanes: Set<String> = []
    var ready: [(TransactionWrapper, WorkCaller?)] = []
    submissions.removeAll { submission in
      if let lane = submission.lane, waitingLanes.contains(lane) { return false }
      guard let placed = submission.placed else {
        if let lane = submission.lane { waitingLanes.insert(lane) }
        return false
      }
      ready.append(placed)
      return true
    }
    for (record, caller) in ready { submit(record, caller: caller) }
  }

  private func submit(_ record: TransactionWrapper, caller: WorkCaller?) {
    let transaction = record.transaction
    var entry = Work(record: record, caller: caller)
    entry.hold = hold(for: record)
    var blocked: OutboxItem.Blocked?
    if let hold = entry.hold {
      let timeout = hold == .dependency ? transaction.dependencyTimeout : nil
      blocked = OutboxItem.Blocked(until: timeout.map { now + $0.milliseconds })
    }
    let ephemeral = transaction.ephemeralConfig.map { config in
      OutboxItem.Ephemeral(
        key: transaction.ephemeralCoalescingKey.map { "\(transaction.method.rawValue):\($0)" },
        expiresAt: now + Millis(config.maxQueueAge * 1000)
      )
    }
    let item = core.submit(
      OutboxItem(
        lane: transaction.executionKey?.lane,
        replay: transaction.replay,
        blocked: blocked,
        ephemeral: ephemeral,
        maybeSent: record.dispatchPhase == .mayHaveExecuted
      ),
      now: now
    )
    // Before the drain: the work may end in it.
    work[item] = entry
    items[record.id] = item
    pump()
    if entry.hold != nil { reconsiderHeldWork() }
  }

  // MARK: - Restoring

  /// Takes up the work the last process left.
  func restoreWork() async {
    let new = Set(submissions.map(\.id))
    for record in await loadRecords().sorted(by: { $0.date < $1.date }) where !new.contains(record.id) {
      guard !hasEnded else { return }
      if !record.transaction.isSaved {
        // Saved by a version that still kept this kind of work. It is made again when needed.
        removeRecord(record.id)
      } else if record.isTooOld {
        await expire(record)
      } else {
        submit(record, caller: nil)
      }
    }
    hasRestoredWork = true
    submitPlaced()
  }

  private func expire(_ record: TransactionWrapper) async {
    if record.dispatchPhase == .mayHaveExecuted {
      await record.transaction.commitOutcomeUnknown()
      SendTelemetry.record(record, .commitUnknown)
    } else {
      await record.transaction.failed(error: .timeout)
      SendTelemetry.record(record, .failed, error: .timeout)
    }
    removeRecord(record.id)
  }

  // MARK: - Holding work back

  private func hold(for record: TransactionWrapper) -> Work.Hold? {
    let transaction = record.transaction
    // What went out before had what it depends on. If that is gone by now, the
    // server says what became of the work.
    if record.dispatchPhase != .mayHaveExecuted,
       transaction.blockers.contains(where: { !satisfiedBlockers.contains($0) }) { return .dependency }
    if transaction.historyReadBucket != nil, !canReadHistory(transaction.historyReadExecutionKeys) { return .history }
    return nil
  }

  /// Whether a page of history read now cannot undo a change that is on its way.
  func canReadHistory(_ keys: Set<TransactionExecutionKey>) -> Bool {
    func covers(_ key: TransactionExecutionKey) -> Bool {
      keys.contains(key) || key.namespace == "space-mutation"
    }
    return !submissions.contains(where: \.invalidatesHistory) && !work.values.contains { entry in
      guard let key = entry.record.transaction.executionKey, covers(key) else { return false }
      return entry.isActive || entry.record.transaction.invalidatesHistory
    }
  }

  func satisfy(_ blockers: [TransactionBlocker]) {
    let count = satisfiedBlockers.count
    satisfiedBlockers.formUnion(blockers)
    if satisfiedBlockers.count != count { reconsiderHeldWork() }
  }

  /// Looks again at everything that waits for something outside the core.
  func reconsiderHeldWork() {
    guard !hasEnded, work.values.contains(where: { $0.hold != nil }) else { return }
    guard reconsidering == .idle else { return reconsidering = .again }
    reconsidering = .running
    run { await $0.reconsiderAll() }
  }

  /// Lets go what waited for something that exists by now, so that newer work
  /// for the same place does not overtake it.
  private func releaseDependents() async {
    for item in work.keys.sorted() where work[item]?.hold == .dependency { await reconsider(item) }
  }

  private func reconsiderAll() async {
    repeat {
      reconsidering = .running
      for item in work.keys.sorted() { await reconsider(item) }
    } while reconsidering == .again
    reconsidering = .idle
  }

  private func reconsider(_ item: ItemID) async {
    held: while !hasEnded, let entry = work[item], entry.hold != nil {
      for blocker in entry.record.transaction.blockers where !satisfiedBlockers.contains(blocker) {
        switch await dependencies.blockerResolver?.state(for: blocker) ?? .blocked {
        case .satisfied: satisfiedBlockers.insert(blocker)
        case .blocked:
          if !satisfiedBlockers.contains(blocker) { return }
        case .failed:
          guard await redirect(item) else { return }
          continue held
        }
        guard !hasEnded, work[item]?.hold != nil else { return }
      }
      let record = work[item]!.record
      switch hold(for: record) {
      case .dependency: continue
      case .history: return
      case nil:
        work[item]!.hold = nil
        withCore { $0.unblock(item, lane: record.transaction.executionKey?.lane, now: $1) }
      }
    }
  }

  /// What the work was waiting for failed: it goes where its target moved, or
  /// fails too. Returns whether it may still go.
  private func redirect(_ item: ItemID) async -> Bool {
    guard let entry = work[item] else { return false }
    let target: (any Transaction)?
    do {
      target = try await entry.record.transaction.redirectedAfterFailedDependency()
    } catch {
      log.warning("Could not look up where a transaction's target moved; it stays queued")
      return false
    }
    guard !hasEnded, work[item]?.hold != nil else { return false }
    guard let target else {
      work[item]!.verdict = TransactionError.dependencyFailed
      withCore { _ = $0.cancelItem(item, now: $1) }
      return false
    }
    let record = entry.record.with(target)
    work[item]!.record = record
    return await save(record)
  }

  // MARK: - What the core asks for

  func prepare(_ item: ItemID) {
    work[item]?.isActive = true
    run { await $0.prepareRequest(item) }
  }

  private func prepareRequest(_ item: ItemID) async {
    guard let entry = work[item] else { return }
    let transaction: any Transaction
    do {
      transaction = try await entry.record.transaction.preparingForDispatch()
    } catch {
      work[item]?.verdict = error
      return handle(.prepared(item, nil))
    }
    guard work[item] != nil else { return }
    if transaction.historyReadBucket != nil, !canReadHistory(transaction.historyReadExecutionKeys) {
      // A change got in while it waited in line: back to waiting for that. A read
      // of a direct chat knows only by now which changes are to that chat.
      work[item]!.record = entry.record.with(transaction)
      work[item]!.hold = .history
      return handle(.prepared(item, nil))
    }
    let record = entry.record.dispatching(transaction)
    work[item]!.record = record
    var isSaved = await save(record)
    while !isSaved {
      // It must not go out without a record that it may have.
      try? await Task.sleep(for: .seconds(1))
      guard !hasEnded, work[item] != nil else { return }
      isSaved = await save(record, isRetry: true)
    }
    handle(.prepared(item, .with {
      $0.method = transaction.method
      if let input = transaction.input { $0.input = input }
    }))
  }

  /// It did not run, and goes again later. Its record says so meanwhile: after the
  /// next launch, work that may have run cannot be cancelled, and is given up on
  /// when it must not run twice.
  func takeBack(_ item: ItemID) {
    guard let record = work[item]?.record.withDispatchPhase(.queued) else { return }
    work[item]!.record = record
    guard record.transaction.isSaved, let persistence = dependencies.persistence else { return }
    records.add { [log, owner] in
      do {
        try await persistence.saveTransaction(record, for: owner)
      } catch {
        log.error("Could not save that a transaction did not run", error: error)
      }
    }
  }

  func apply(_ item: ItemID, _ result: RpcResult) {
    work[item]?.applying = run { await $0.finish(item, result.result) }
  }

  private func finish(_ item: ItemID, _ result: RpcResult.OneOf_Result?) async {
    // The updates the server sent before this result go first.
    await writes.drain()
    guard let record = work[item]?.record else { return }
    let transaction = record.transaction
    var failure: (any Error)?
    var goesAgain = false
    do {
      if let bucket = transaction.historyReadBucket {
        try await admitHistory(result, from: bucket, keys: transaction.historyReadExecutionKeys)
        if let verdict = work[item]?.verdict { throw verdict }
      }
      try await transaction.apply(result)
      SendTelemetry.record(record, .sent)
      satisfiedBlockers.formUnion(transaction.satisfiedBlockersOnSuccess)
    } catch {
      let unavailable = error as? HistoryUnavailableReason
      failure = unavailable == nil ? error : TransactionExecutionError.historyUnavailable
      switch TransactionCompletionFailure(failure!, historyUnavailable: unavailable ?? .admission) {
      case _ where readsAgain(record, after: failure!):
        goesAgain = true
        await pause(before: record)
      case .superseded:
        await transaction.cancelled()
        SendTelemetry.record(record, .canceled)
      case let .failed(reported):
        await transaction.failed(error: reported)
        SendTelemetry.record(record, .failed, error: reported)
      }
    }
    let caller = work[item]?.caller
    work[item]?.caller = nil
    if hasEnded { work[item] = nil }
    handle(.applied(item))
    if goesAgain {
      if !hasEnded { submit(record, caller: caller) }
      return
    }
    if let failure { caller?.resume(throwing: failure) } else { caller?.resume(returning: result) }
    // It may have handed updates to sync, which stores them in their turn. The
    // record goes only then: a crash before this settles the work again.
    await writes.drain()
    // When the process ends first, those updates are lost. Sync brings them
    // again, except for the ID of a message that was sent.
    let isCutShort = failure == nil && ending == .terminating
    if isCutShort, transaction.method == .sendMessage, transaction.replay == .safe { return }
    removeRecord(record.id)
  }

  /// Whether a saved read asks once more: the history changed meanwhile, sync
  /// was late, the server was in trouble, or the app is quitting. Nobody waits
  /// for it, so nobody else would ask.
  private func readsAgain(_ record: TransactionWrapper, after failure: (any Error)? = nil) -> Bool {
    guard record.transaction.isSavedRead else { return false }
    if ending == .terminating { return true }
    if failure is CancellationError || failure as? TransactionExecutionError == .invalid { return false }
    return record.rpcErrorRetryCount < 20
  }

  /// Whatever got in the way of a read has some time to pass.
  private func pause(before record: TransactionWrapper) async {
    await pause(.seconds(min(60, 1 << min(record.rpcErrorRetryCount, 6))))
  }

  func settled(_ item: ItemID, _ settlement: Settlement) {
    guard let entry = work.removeValue(forKey: item) else { return }
    items[entry.record.id] = nil
    switch settlement {
    case .done:
      reconsiderHeldWork()
    case .unprepared where entry.hold != nil:
      submit(entry.record, caller: entry.caller)
    default:
      run { await $0.conclude(entry, settlement) }
    }
  }

  /// Tells the transaction and its caller how it ended without a result.
  private func conclude(_ entry: Work, _ settlement: Settlement) async {
    let (record, transaction) = (entry.record, entry.record.transaction)
    if settlement.isServerTrouble, readsAgain(record) {
      await pause(before: record)
      if !hasEnded { return submit(record, caller: entry.caller) }
      entry.caller?.resume(throwing: CancellationError())
      return
    }
    let error: any Error
    switch settlement {
    case .unknown:
      log.warning("A transaction may have run, and nothing can tell method=\(transaction.method)")
      await transaction.commitOutcomeUnknown()
      SendTelemetry.record(record, .commitUnknown)
      error = TransactionError.commitOutcomeUnknownAfterReconnect
    case let .rejected(.error(rpcError)):
      error = await fail(record, .rpcError(rpcError))
    case .expired:
      error = await fail(record, .timeout)
    default:
      if let reason = entry.verdict as? TransactionError {
        error = await fail(record, reason)
      } else {
        await transaction.cancelled()
        SendTelemetry.record(record, .canceled)
        error = entry.verdict ?? CancellationError()
      }
    }
    removeRecord(record.id)
    entry.caller?.resume(throwing: error)
    reconsiderHeldWork()
  }

  private func fail(_ record: TransactionWrapper, _ error: TransactionError) async -> any Error {
    await record.transaction.failed(error: error)
    SendTelemetry.record(record, .failed, error: error)
    return error
  }

  // MARK: - History

  /// A page of history may be stored once the updates before it are, and only
  /// while no change to that history is on its way.
  private func admitHistory(
    _ result: RpcResult.OneOf_Result?,
    from requested: BucketKey,
    keys: Set<TransactionExecutionKey>
  ) async throws {
    guard let result, let seq = result.historySequence else { throw HistoryUnavailableReason.missingSequence }
    guard seq >= 0, let bucket = RealtimeCore.BucketKey(requested) else { throw HistoryUnavailableReason.bucketUnresolved }
    var read = bucket
    if case let .getChat(page) = result {
      read = try page.bucket(requestedAs: bucket)
      if case let .chat(.user(userID)) = read {
        withCore { $0.directChat(chatID: page.chat.id, userID: userID, now: $1) }
      }
    }
    await noticeRemoval(of: read)
    switch await wait({ $0.reach(read, seq: seq, timeout: 20000, now: $1) }) {
    case .reached: break
    case .expired: throw HistoryUnavailableReason.snapshotTimeout
    case .lost: throw hasEnded ? CancellationError() : HistoryUnavailableReason.bucketUnresolved
    }
    try Task.checkCancellation()
    guard canReadHistory(keys) else { throw TransactionExecutionError.staleHistory }
  }

  /// A chat that was removed and came back starts from nothing in the store. The
  /// core learns of it here, before something relies on where it thinks it is.
  private func noticeRemoval(of bucket: RealtimeCore.BucketKey) async {
    // Read first: the store may move on before this goes on.
    let known = core.cursor(bucket)
    let stored = await writes.run { [storage = dependencies.syncStorage] in
      try? await storage.getBucketState(for: BucketKey(bucket))
    }
    guard let stored, stored.seq < known.seq else { return }
    withCore { $0.moved(bucket, to: Cursor(stored), now: $1) }
  }

  // MARK: - Cancelling

  /// The caller of this work stopped waiting. Work that cannot have run is
  /// cancelled; any other goes on by itself, but nobody needs the page of history
  /// it reads.
  private func cancel(_ id: TransactionId) {
    if let index = submissions.firstIndex(where: { $0.id == id }), let placed = submissions[index].placed {
      submissions.remove(at: index)
      run { await $0.conclude(Work(record: placed.record, caller: placed.caller), .cancelled) }
    }
    guard let item = items[id] else { return }
    let caller = work[item]?.caller
    work[item]?.caller = nil
    if work[item]?.record.transaction.historyReadBucket != nil { work[item]!.verdict = CancellationError() }
    withCore { _ = $0.cancelItem(item, now: $1) }
    caller?.resume(throwing: CancellationError())
  }

  /// Cancels matching work that cannot have run. What may have goes on until the
  /// server says what became of it.
  func cancelWork(where matches: @Sendable (TransactionWrapper) -> Bool) {
    for placed in submissions.compactMap(\.placed) where matches(placed.record) {
      cancel(placed.record.id)
    }
    for item in work.keys.sorted() {
      guard let entry = work[item], matches(entry.record) else { continue }
      withCore { _ = $0.cancelItem(item, now: $1) }
    }
  }

  func hasWork(where matches: @Sendable (TransactionWrapper) -> Bool) -> Bool {
    submissions.compactMap(\.placed).contains { matches($0.record) } || work.values.contains { matches($0.record) }
  }

  func dropWorkCallers() {
    for item in work.keys {
      work[item]!.caller?.resume(throwing: CancellationError())
      work[item]!.caller = nil
    }
    for index in submissions.indices {
      submissions[index].placed?.caller?.resume(throwing: CancellationError())
      submissions[index].placed?.caller = nil
    }
  }

  func endWork(_ ending: Ending) async {
    guard case .signedOut = ending else { return }
    for record in work.values.map(\.record) + submissions.compactMap(\.placed?.record) {
      await record.transaction.cancelled()
    }
    _ = await records.run { [log, owner, persistence = dependencies.persistence] in
      do {
        try await persistence?.deleteAllTransactions(for: owner)
      } catch {
        log.error("Could not delete the saved transactions of an account that signed out", error: error)
      }
    }
  }

  // MARK: - Records

  private func save(_ record: TransactionWrapper, isRetry: Bool = false) async -> Bool {
    guard record.transaction.isSaved, let persistence = dependencies.persistence else { return true }
    return await records.run { [log, owner] in
      do {
        try await persistence.saveTransaction(record, for: owner)
        return true
      } catch {
        // Told once, not every second.
        if isRetry {
          log.warning("Still cannot save a transaction")
        } else {
          log.error("Could not save a transaction", error: error)
        }
        return false
      }
    } ?? false
  }

  private func removeRecord(_ id: TransactionId) {
    guard let persistence = dependencies.persistence else { return }
    records.add { [log, owner] in
      do {
        try await persistence.deleteTransaction(id, for: owner)
      } catch {
        log.error("Could not delete a finished transaction", error: error)
      }
    }
  }

  private func loadRecords() async -> [TransactionWrapper] {
    guard let persistence = dependencies.persistence else { return [] }
    return await records.run { [log, owner] in
      do {
        return try await persistence.loadTransactions(for: owner)
      } catch {
        log.error("Could not load saved transactions", error: error)
        return []
      }
    } ?? []
  }
}

private extension TransactionExecutionKey {
  var lane: String { "\(namespace):\(value)" }
}

private extension Transaction {
  /// What may happen when the answer is lost.
  var replay: Replay {
    switch effectiveReconnectReplayPolicy {
    case .neverReplay: return .once
    case .replayIfLost: return .ifLost
    case .replaySafe:
      if case .query = type { return .read }
      return .safe
    }
  }

  var isSaved: Bool {
    if case let .mutation(config) = type { !config.transient } else { false }
  }

  /// Repairs what this device shows, so it is not given up like other reads.
  var isSavedRead: Bool { isSaved && historyReadBucket != nil }
}

private extension TransactionWrapper {
  /// Older than anyone still wants it done. Work the server recognizes when it
  /// comes twice may wait longer.
  var isTooOld: Bool {
    guard !transaction.isSavedRead else { return false }
    let limit: TimeInterval = transaction.effectiveReconnectReplayPolicy == .neverReplay ? 600 : 24 * 3600
    return Date().timeIntervalSince(date) > limit
  }

  func with(_ transaction: any Transaction) -> TransactionWrapper {
    TransactionWrapper(
      id: id,
      date: date,
      transaction: transaction,
      rpcErrorRetryCount: rpcErrorRetryCount,
      dispatchPhase: dispatchPhase
    )
  }

  func dispatching(_ transaction: any Transaction) -> TransactionWrapper {
    let isRetry = dispatchPhase == .mayHaveExecuted
    return (isRetry ? incrementingRpcErrorRetryCount() : self)
      .with(transaction)
      .withDispatchPhase(.mayHaveExecuted)
  }
}

private extension RpcResult.OneOf_Result {
  /// The position in the chat's updates that a page of its history reflects.
  var historySequence: Int64? {
    switch self {
    case let .getChatHistory(page): page.hasSeq ? page.seq : nil
    case let .searchMessages(page): page.hasSeq ? page.seq : nil
    case let .getMessages(page): page.hasSeq ? page.seq : nil
    case let .getChat(page): page.hasChat && page.chat.hasSeq ? Int64(page.chat.seq) : nil
    default: nil
    }
  }
}

private extension GetChatResult {
  /// The bucket this chat turned out to have. A chat asked for by its own ID can
  /// be a DM, which is named by the other user.
  func bucket(requestedAs requested: RealtimeCore.BucketKey) throws -> RealtimeCore.BucketKey {
    guard hasChat, hasDialog, chat.id > 0,
          dialog.peer.type == chat.peerID.type,
          !dialog.hasChatID || dialog.chatID == chat.id,
          let actual = RealtimeCore.BucketKey(.chat(peer: chat.peerID))
    else { throw TransactionExecutionError.invalid }
    switch (requested, actual) {
    case let (.chat(.chat(id)), .chat(.user(userID))) where id == chat.id && userID > 0: return actual
    case _ where requested == actual: return actual
    default: throw TransactionExecutionError.invalid
    }
  }
}

extension Duration {
  var milliseconds: Millis {
    components.seconds * 1000 + components.attoseconds / 1_000_000_000_000_000
  }
}
