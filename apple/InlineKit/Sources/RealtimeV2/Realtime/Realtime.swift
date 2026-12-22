import Auth
import Foundation
import InlineProtocol
import Logger
import RealtimeCore

/// The app's one realtime client.
///
/// It decides which account is served and hands everything else to that
/// account's ``AccountSession``: a session lives from sign-in to sign-out, and
/// replacing it is how an account changes. What outlives an account stays here:
/// the transport, what the device reports, and who listens.
public actor RealtimeV2 {
  public nonisolated let stateObject = RealtimeState()

  let auth: AuthHandle
  let syncStorage: any SyncStorage
  private let transport: any Transport
  private let applyUpdates: any ApplyUpdates
  private let persistence: (any TransactionPersistenceHandler)?
  private let blockerResolver: (any TransactionBlockerResolver)?
  private let storageIsReady: @Sendable () -> Bool
  private let log = Log.scoped("RealtimeV2")

  // The account.
  private(set) var session: AccountSession?
  private var generation: UInt64 = 0
  /// Sessions begin and end one at a time.
  private let changes = SerialQueue()
  private var lastAuth: AuthSnapshot
  /// Signed out here before the stored sign-in is gone.
  private var isPaused = false
  private var isRestarting = false
  private var hasStarted = false
  private var isTerminating = false

  // The device.
  private let lifecycle = AppLifecycle()
  private let network = NetworkPathMonitor()
  /// Off, only the caller says what happens to the device.
  private let watchesDevice: Bool
  private var isForeground: Bool
  private var hasNetwork = true
  private var needs: Set<Need> = []

  /// What needs the connection even when the app is not in front.
  private enum Need: Hashable {
    /// The system lets the app run on for a little while.
    case shortAbsence
    case sends
    case media
    case operation(UUID)
  }

  // What the app sees.
  private let statuses = AsyncStream.makeStream(of: (session: UInt64, status: CoreStatus).self)
  private var state = RealtimeConnectionState.connecting
  private let states = Broadcast<RealtimeConnectionState>()
  private let grid = Broadcast<GridEvent>()
  private var reportedInvalidation: AuthInvalidationReceipt?
  private var hasReportedMissingToken = false
  private var isRestoreFailureReported = false

  private var tasks: [Task<Void, Never>] = []

  public init(
    transport: Transport,
    auth: AuthHandle,
    applyUpdates: ApplyUpdates,
    syncStorage: SyncStorage,
    persistenceHandler: TransactionPersistenceHandler? = nil,
    blockerResolver: (any TransactionBlockerResolver)? = nil,
    storageIsReady: @escaping @Sendable () -> Bool = { true },
    watchesDevice: Bool = true
  ) {
    self.transport = transport
    self.auth = auth
    self.applyUpdates = applyUpdates
    self.syncStorage = syncStorage
    persistence = persistenceHandler
    self.blockerResolver = blockerResolver
    self.storageIsReady = storageIsReady
    self.watchesDevice = watchesDevice
    // A watched device says so itself.
    isForeground = !watchesDevice
    lastAuth = auth.snapshot()
    Task { await self.start() }
  }

  deinit {
    // The transport's last event needs its reader.
    Task { [session, tasks, lifecycle] in
      await session?.end(.terminating)
      for task in tasks { task.cancel() }
      await lifecycle.stop()
    }
  }

  // MARK: - Lifecycle

  /// Starts once the app has its real database. Repeating it is harmless.
  @discardableResult
  public func admitPersistentStorage() async -> Bool {
    guard storageIsReady() else { return false }
    await start()
    return hasStarted
  }

  private func start() async {
    guard !hasStarted, !isTerminating, storageIsReady() else { return }
    hasStarted = true
    // Subscribed before the first look at the account, so no change is missed.
    let snapshots = auth.snapshots
    let (device, report) = AsyncStream.makeStream(of: DeviceEvent.self)
    tasks = [
      Task { [weak self, events = transport.events] in
        for await event in events { await self?.receive(event) }
      },
      Task { [weak self, statuses] in
        for await (session, status) in statuses.stream { await self?.show(status, of: session) }
      },
      Task { [weak self] in
        for await event in device { await self?.deviceChanged(event) }
      },
      Task { [weak self] in
        for await snapshot in snapshots { await self?.authChanged(snapshot) }
      },
    ]
    await transport.setTransferReplyHandler { [weak self] in await self?.session?.receiveTransferReply($0) ?? false }
    await stateObject.start(realtime: self)
    if watchesDevice {
      await lifecycle.start { report.yield($0) }
      network.start { report.yield($0) }
    }
    await serveAccount()
  }

  /// Ends the account's work: queued sends are cancelled, and what they and sync
  /// saved is deleted. Signing in again starts over.
  public func loggedOut() async {
    isPaused = true
    _ = await changes.run { [self] in
      await endSession(.signedOut)
      await syncStorage.clearSyncState()
    }
  }

  /// Starts over after the app deleted its local data but stayed signed in.
  public func resumeAfterLocalDataReset() async {
    isPaused = false
    await serveAccount()
  }

  /// Ends before the process does. Saved work stays for the next launch.
  public func prepareForTermination() async {
    guard !isTerminating else { return }
    isTerminating = true
    network.stop()
    await lifecycle.stop()
    await stateObject.stop()
    _ = await changes.run { [self] in await endSession(.terminating) }
    for task in tasks { task.cancel() }
    tasks.removeAll()
  }

  // MARK: - The account

  /// The account to work for now, if any.
  private var servedAccount: Int64? {
    guard hasStarted, !isPaused, !isRestarting, !isTerminating, !auth.hasPendingAccountTransition() else { return nil }
    return auth.userId()
  }

  /// The session of the signed-in account. Waits for one that is starting.
  func currentSession(for expected: AuthAccountMutationToken? = nil) async -> AccountSession? {
    if let expected {
      guard (try? auth.validateAccountMutation(expected)) != nil else { return nil }
    }
    if let own = AccountSession.current, await !own.isOver {
      return expected == nil || expected?.userID == own.owner.accountID ? own : nil
    }
    // The first send may be faster than the start.
    await start()
    guard let account = servedAccount else { return nil }
    if session?.owner.accountID != account { await serveAccount() }
    guard let session, session.owner.accountID == servedAccount,
          expected == nil || expected?.userID == session.owner.accountID
    else { return nil }
    return session
  }

  /// Makes the session the one of the account that is signed in.
  private func serveAccount() async {
    _ = await changes.run { [weak self] in await self?.changeSession() }
  }

  private func changeSession() async {
    guard let account = servedAccount, session?.owner.accountID != account else { return }
    if session != nil {
      await endSession(.signedOut)
      await syncStorage.clearSyncState()
    }
    let restored: RestoredState
    do {
      restored = try await restoredState()
    } catch {
      // Starting without the saved positions would sync the account from nothing.
      if isRestoreFailureReported {
        log.warning("Still cannot read where sync was")
      } else {
        isRestoreFailureReported = true
        log.error("Could not read where sync was, and will retry", error: error)
      }
      Task { [weak self] in
        try? await Task.sleep(for: .seconds(1))
        await self?.serveAccount()
      }
      return
    }
    isRestoreFailureReported = false
    // Any change meanwhile asks for this again.
    guard servedAccount == account else { return }
    generation += 1
    let session = makeSession(TransactionOwner(accountID: account, generation: generation), restored)
    self.session = session
    await session.start()
  }

  private func makeSession(_ owner: TransactionOwner, _ restored: RestoredState) -> AccountSession {
    var config = CoreConfig()
    config.sync.bootstrap = .snapshot
    // The system decides how long the app may stay connected in the background,
    // which comes as `DeviceEvent.retained`.
    config.backgroundGrace = 0
    // People look at the screen while they wait: notice sooner that an idle link
    // is dead.
    config.link.idlePing = 5000
    let facts: [ClientCore.Input] = [.foreground(isForeground), .network(hasNetwork), .signedIn(auth.isLoggedIn())]
      + Array(repeating: .hold(true), count: needs.count)
    return AccountSession(owner: owner, config: config, restored: restored, facts: facts, dependencies: .init(
      transport: transport,
      auth: auth,
      applyUpdates: applyUpdates,
      syncStorage: syncStorage,
      persistence: persistence,
      blockerResolver: blockerResolver,
      statusChanged: { [statuses] in statuses.continuation.yield((owner.generation, $0)) },
      received: { [weak self] in await self?.received($0) }
    ))
  }

  private func restoredState() async throws -> RestoredState {
    let state = try await syncStorage.getState()
    var cursors: [RealtimeCore.BucketKey: Cursor] = [:]
    for (key, state) in try await syncStorage.getBucketStates() {
      if let bucket = RealtimeCore.BucketKey(key) { cursors[bucket] = Cursor(state) }
    }
    return try await RestoredState(
      lastSyncDate: state.lastSyncDate,
      cursors: cursors,
      directChats: syncStorage.getDirectChats().map { ($0.chatID, $0.userID) }
    )
  }

  private func endSession(_ ending: AccountSession.Ending) async {
    guard let session else { return }
    self.session = nil
    // Its media stopped with it, whether or not anyone says so.
    needs.remove(.media)
    show(.connecting)
    await session.end(ending)
  }

  /// Restarts the account's session from what is stored.
  func restartSession() async {
    // Work of the session that ends may ask for the current one: there is none.
    isRestarting = true
    _ = await changes.run { [weak self] in await self?.endSession(.terminating) }
    isRestarting = false
    await serveAccount()
  }

  private func authChanged(_ snapshot: AuthSnapshot) async {
    let change = RealtimeAuthTransition(from: lastAuth, to: snapshot)
    lastAuth = snapshot
    if change.authorityChanged, snapshot.isLoggedIn, auth.snapshot() == snapshot { isPaused = false }
    let previous = session
    await serveAccount()
    // A new session began with the current sign-in.
    guard let session, session === previous else { return }
    if change.requiresReconnect { await session.handle(.signedIn(false)) }
    await session.handle(.signedIn(snapshot.isLoggedIn))
  }

  // MARK: - The device

  func deviceChanged(_ event: DeviceEvent) async {
    switch event {
    case let .foreground(value):
      isForeground = value
      await session?.handle(.foreground(value))
    case let .retained(value):
      await need(.shortAbsence, value)
    case .activated:
      // Whatever was missed on the way here, the app is in use now.
      isForeground = true
      await session?.handle(.foreground(true))
      await session?.connectNow()
    case .willSleep:
      // Closed now, the server knows at once that this device is away.
      isForeground = false
      await session?.handle(.foreground(false))
    case .didWake:
      isForeground = true
      await session?.handle(.foreground(true))
      await session?.handle(.wake)
    case let .network(isAvailable, routeChanged):
      hasNetwork = isAvailable
      await session?.handle(.network(isAvailable))
      if routeChanged { await session?.handle(.routeChanged) }
    }
  }

  private func need(_ need: Need, _ value: Bool) async {
    guard value ? needs.insert(need).inserted : needs.remove(need) != nil else { return }
    await session?.handle(.hold(value))
  }

  /// Keeps the connection while Grid media plays or records. It gives the app no
  /// background time.
  public func setGridMediaRetention(eligible: Bool, accountToken: AuthAccountMutationToken) async {
    guard !isTerminating, (try? auth.validateAccountMutation(accountToken)) != nil else { return }
    await need(.media, eligible)
  }

  /// Keeps the connection while the app has background time for sends in progress. Release it when
  /// that time ends: a suspended process can't use the socket.
  public func setSendRetention(_ retain: Bool) async {
    guard !(retain && isTerminating) else { return }
    await need(.sends, retain)
  }

  /// Connects now rather than when the next retry is due.
  public func connectIfNeeded() async {
    await currentSession()?.connectNow()
  }

  public func prewarmTransfer() async {
    guard !isTerminating, auth.isLoggedIn() else { return }
    await transport.prewarmTransfer()
  }

  // MARK: - What the session says

  private func receive(_ event: TransportEvent) async {
    await session?.receive(event)
  }

  private func received(_ event: AccountSession.LinkEvent) async {
    switch event {
    case let .grid(event):
      grid.send(event)
    case let .authInvalidated(receipt):
      guard reportedInvalidation != receipt else { return }
      // The platform's logout checks the receipt again before it signs out.
      if RealtimeAuthInvalidationNotification.post(receipt, auth: auth) { reportedInvalidation = receipt }
    case .unauthorized:
      // Not finding a token is no proof that the session was revoked.
      await auth.refreshFromStorage()
      guard auth.snapshot().isMissingToken else { return }
      await session?.handle(.signedIn(false))
      guard !hasReportedMissingToken else { return }
      hasReportedMissingToken = true
      log.error("There is no token to connect with")
      NotificationCenter.default.post(name: .realtimeV2ConnectionInitFailed, object: nil)
    }
  }

  private func show(_ status: CoreStatus, of session: UInt64) {
    guard self.session?.owner.generation == session else { return }
    if status.link == .online {
      hasReportedMissingToken = false
      reportedInvalidation = nil
      show(status.isCatchingUp ? .updating : .connected)
    } else {
      show(.connecting)
    }
  }

  private func show(_ state: RealtimeConnectionState) {
    guard state != self.state else { return }
    self.state = state
    states.send(state)
  }

  /// The connection's state now and from now on.
  public func connectionStates() -> AsyncStream<RealtimeConnectionState> {
    states.stream(startingWith: state, keeping: 1)
  }

  /// Grid events are hints; a snapshot repairs whatever a slow reader missed.
  public func gridEvents() -> AsyncStream<GridEvent> {
    grid.stream(keeping: 128)
  }

  // MARK: - Transactions

  /// Runs a transaction and waits for its result. Its optimistic change is made on the caller's
  /// executor, so a view can show it in the same frame.
  @discardableResult
  public nonisolated func send(
    _ transaction: any Transaction2,
    expectedAccount: AuthAccountMutationToken? = nil
  ) async throws -> RpcResult.OneOf_Result? {
    let record = TransactionWrapper(transaction: transaction)
    guard let session = await currentSession(for: expectedAccount) else {
      await transaction.cancelled()
      throw CancellationError()
    }
    try await session.admit(record)
    return try await session.perform(record)
  }

  /// Runs a transaction without waiting for its result.
  @discardableResult
  public nonisolated func sendQueued(_ transaction: any Transaction2) async -> TransactionId {
    let record = TransactionWrapper(transaction: transaction)
    _ = await enqueue(record, requiresOptimisticState: false)
    return record.id
  }

  /// Runs a transaction without waiting for its result, and returns nil when it was not taken. Use
  /// it when the transaction becomes the owner of what someone wrote: only then may the draft go.
  @discardableResult
  public nonisolated func sendQueuedIfAccepted(_ transaction: any Transaction2) async -> TransactionId? {
    let record = TransactionWrapper(transaction: transaction)
    return await enqueue(record, requiresOptimisticState: true) ? record.id : nil
  }

  private nonisolated func enqueue(_ record: TransactionWrapper, requiresOptimisticState: Bool) async -> Bool {
    guard let session = await currentSession() else {
      await record.transaction.cancelled()
      return false
    }
    do {
      try await session.admit(record, requiresOptimisticState: requiresOptimisticState)
    } catch {
      return await session.keep(record)
    }
    await session.enqueue(record)
    return true
  }

  /// Cancels matching work that was not sent yet.
  public func cancelTransaction(where predicate: @escaping @Sendable (TransactionWrapper) -> Bool) async {
    await session?.cancelWork(where: predicate)
  }

  /// Whether a matching transaction is queued or running.
  public func hasTransaction(where predicate: @Sendable (TransactionWrapper) -> Bool) async -> Bool {
    await session?.hasWork(where: predicate) ?? false
  }

  public func satisfyTransactionBlockers(_ blockers: [TransactionBlocker]) async {
    await session?.satisfy(blockers)
  }

  // MARK: - Updates

  /// Takes updates that came with a result. They are applied in order with the rest.
  public func applyUpdates(_ updates: [InlineProtocol.Update]) async {
    await currentSession()?.take(updates)
  }

  /// Applies updates that came with a result, and returns once the database has them.
  public func applyUpdatesAndWait(_ updates: [InlineProtocol.Update]) async {
    await currentSession()?.applyAndWait(updates)
  }

  /// Applies an external command's response only to the account that sent it.
  public func applyUpdatesAndWait(
    _ updates: [InlineProtocol.Update], accountToken: AuthAccountMutationToken
  ) async throws {
    try auth.validateAccountMutation(accountToken)
    await currentSession(for: accountToken)?.applyAndWait(updates)
  }

  /// Tells sync which buckets a snapshot in the database moved, and which it is newer than.
  public func installSnapshotOutcome(
    seededStates: [BucketKey: BucketState],
    catchUpTargets: [BucketKey: Int64],
    expectedAccount: AuthAccountMutationToken
  ) async throws {
    try auth.validateAccountMutation(expectedAccount)
    guard let session = await currentSession(for: expectedAccount) else { throw RealtimeDirectRpcError.notConnected }
    await session.install(seededStates)
    await session.catchUp(catchUpTargets)
  }

  // MARK: - Direct calls

  /// Makes a call outside the transaction queue. It is never repeated unless it only reads, and
  /// fails at once when there is nothing to connect with.
  public func callRpcDirect(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout: Duration? = .seconds(15),
    accountToken: AuthAccountMutationToken? = nil
  ) async throws -> RpcResult.OneOf_Result? {
    guard !isTerminating else { throw RealtimeDirectRpcError.notConnected }
    if let accountToken { try auth.validateAccountMutation(accountToken) }
    // Signing out has begun by the time its own call is made.
    try auth.requireAccountMutationAllowed(allowDuringLogout: method == .logOut)
    let session = method == .logOut ? session : await currentSession(for: accountToken)
    guard let session else { throw RealtimeDirectRpcError.notConnected }
    return try await session.callDirect(method, input, timeout: timeout)
  }

  /// Runs something the user asked for from outside the app, such as an automation, with the
  /// connection held for as long as it takes.
  public func withUserInitiatedConnection<Value: Sendable>(
    accountToken: AuthAccountMutationToken,
    timeout: Duration = .seconds(20),
    operation: @escaping @Sendable (RealtimeV2) async throws -> Value
  ) async throws -> Value {
    let deadline = ContinuousClock.now + timeout
    return try await withThrowingTaskGroup(of: Value.self) { group in
      group.addTask { try await self.runUserInitiated(accountToken, operation) }
      group.addTask {
        // The request may come before the database or the sign-in is ready, and
        // must not outlive a change of account.
        while ContinuousClock.now < deadline {
          try await self.validateUserInitiated(accountToken)
          try await Task.sleep(for: .milliseconds(50))
        }
        throw RealtimeDirectRpcError.timeout
      }
      defer { group.cancelAll() }
      return try await group.next()!
    }
  }

  private func validateUserInitiated(_ account: AuthAccountMutationToken) throws {
    guard !isTerminating, !isPaused else { throw CancellationError() }
    try auth.validateAccountMutation(account)
  }

  private func runUserInitiated<Value: Sendable>(
    _ account: AuthAccountMutationToken,
    _ operation: @Sendable (RealtimeV2) async throws -> Value
  ) async throws -> Value {
    try validateUserInitiated(account)
    var session = await currentSession(for: account)
    while session == nil {
      try await Task.sleep(for: .milliseconds(50))
      session = await currentSession(for: account)
    }
    // The database must not close under it.
    guard let session, await session.beginRunning() else { throw CancellationError() }
    let need = Need.operation(UUID())
    await self.need(need, true)
    let result: Result<Value, any Error>
    do {
      try await session.waitUntilOnline()
      let value = try await operation(self)
      try validateUserInitiated(account)
      result = .success(value)
    } catch {
      result = .failure(error)
    }
    await self.need(need, false)
    await session.finishedRunning()
    return try result.get()
  }
}

private extension AuthSnapshot {
  var isMissingToken: Bool {
    switch status {
    case .reauthRequired: true
    case let .authenticated(credentials):
      credentials.token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    case .hydrating, .unauthenticated, .locked, .loggingOut, .authenticatedV3: false
    }
  }
}
