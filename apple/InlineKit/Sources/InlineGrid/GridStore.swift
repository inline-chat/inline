import Auth
import Foundation
import InlineKit
#if os(iOS)
import InlineAudioPlayback
#endif
import InlineProtocol
import InlineRTC
import Logger
import Observation
import RealtimeV2

@MainActor
@Observable
public final class GridRoomService {
  public private(set) var grids: [Int64: InlineProtocol.Grid] = [:]
  public private(set) var enabledSpaceIDs = Set<Int64>()
  public private(set) var homeSpaces: [GridHomeSpace] = []
  public private(set) var currentCall: GridCurrentCall?
  public private(set) var callTransferEnabled = false
  public private(set) var membershipMutationInFlight = false
  /// A room made here keeps its stand-in's identity, so it does not appear
  /// twice when the server's room replaces the stand-in.
  public private(set) var roomIdentityAliases: [Int64: Int64] = [:]
  public var pendingMembership: GridPendingMembership? {
    membershipMutationInFlight ? submittedMembership : nil
  }

  private var submittedMembership: GridPendingMembership?
  private var localAdmission: GridLocalAdmission?
  public var hasLocalAdmission: Bool {
    localAdmission != nil
  }

  public var mediaSessionIdentity: String? {
    currentMediaTarget()?.rtcSessionID.rawValue
  }

  public private(set) var loadingSpaceIDs = Set<Int64>()
  public private(set) var failedLoadSpaceIDs = Set<Int64>()
  public private(set) var lastError: String?
  public private(set) var networkRefreshRevision = 0
  public private(set) var networkAvailable = true
  public private(set) var pendingTranscriptionRequestIDs: [Int64: String] = [:]
  public var connectionRecoveryAttempt: Int {
    media.recoveryAttempt
  }

  public let media: GridMediaPresentation

  public var inputSelection: AudioInputSelection {
    get { media.inputSelection }
    set { mediaCoordinator.setInput(newValue) }
  }

  public var outputSelection: AudioOutputSelection {
    get { media.outputSelection }
    set { mediaCoordinator.setOutput(newValue) }
  }

  public var autoUnmuteOnJoin: Bool {
    get { media.autoUnmuteOnJoin }
    set { mediaCoordinator.setAutoUnmuteOnJoin(newValue) }
  }

  public var autoMuteWhenAlone: Bool {
    get { media.autoMuteWhenAlone }
    set {
      mediaCoordinator.setAutoMuteWhenAlone(newValue)
      reconcileAloneAutoMute()
    }
  }

  /// On by default: a short cue when you open or close your microphone
  /// yourself. Automatic changes stay silent.
  public var playsMicrophoneSounds: Bool {
    didSet { userDefaults.set(playsMicrophoneSounds, forKey: Self.microphoneSoundsKey) }
  }

  @ObservationIgnored private let userDefaults: UserDefaults
  private static let microphoneSoundsKey = "grid.microphoneSounds"
  @ObservationIgnored private var platformEffects = GridPlatformEffects()
  /// A cold start may resume the call the server still lists for this
  /// session, once, until the user's first explicit Grid action in this
  /// process. Resuming can then never undo a choice the user made.
  @ObservationIgnored private var mayResumeAfterRestart = true
  @ObservationIgnored private let realtime: RealtimeV2
  @ObservationIgnored private let auth: AuthHandle
  @ObservationIgnored private var authAuthorityObserver: NSObjectProtocol?
  @ObservationIgnored private var localIntentRevision = 0
  @ObservationIgnored private var selfReadEpoch = 0
  @ObservationIgnored private var selfReadSequence = 0
  @ObservationIgnored private var lastAcceptedSelfReadSequence = 0
  @ObservationIgnored private var cancelPendingMembershipClaim = false
  @ObservationIgnored private var retentionTask: Task<Void, Never>?
  @ObservationIgnored private var pendingRetention: (eligible: Bool, accountToken: AuthAccountMutationToken)?
  @ObservationIgnored private var lastRetainedMediaEligible = false
  @ObservationIgnored private let api: GridRoomAPI
  @ObservationIgnored private let avatarStateSync: GridAvatarStateSync
  @ObservationIgnored private let membershipSync: GridMembershipSync
  @ObservationIgnored private let mediaCoordinator: GridMediaCoordinator
  @ObservationIgnored private let health: GridHealth
  @ObservationIgnored private let homePreferences: GridHomePreferences
  @ObservationIgnored private var lifecycleTask: Task<Void, Never>?
  @ObservationIgnored private var mediaEventsTask: Task<Void, Never>?
  @ObservationIgnored private var membershipEventsTask: Task<Void, Never>?
  @ObservationIgnored private var lastNetworkPathSnapshot: GridNetworkPathSnapshot?
  @ObservationIgnored private let lifecycle: GridRoomLifecycle
  @ObservationIgnored private var pendingReloadSpaceIDs = Set<Int64>()
  @ObservationIgnored private var pendingConnectionSpaceIDs = Set<Int64>()
  @ObservationIgnored private var roomMutationRevisions: [OptimisticRoomMutationKey: Int] = [:]
  @ObservationIgnored private var pendingRoomMutations: [OptimisticRoomMutationKey: OptimisticRoomMutation] = [:]
  @ObservationIgnored private var membershipMutationRevision = 0
  @ObservationIgnored private var retiredMembershipRevision = 0
  @ObservationIgnored private var pendingMembershipMutations: [Int: OptimisticMembershipMutation] = [:]
  /// The newest room the user picked while an earlier change is still at the
  /// server. A tap is never dropped: the latest one shows at once and is sent
  /// as soon as the change in flight settles.
  @ObservationIgnored private var queuedMembership: QueuedMembership?
  /// A change that got no answer. Its wish stays on screen and is sent again
  /// once Grid is reachable, unless a newer tap replaces it.
  @ObservationIgnored private var unanswered: GridUnansweredChange?
  @ObservationIgnored private var resendTask: Task<Void, Never>?
  @ObservationIgnored private var unansweredSends: (wish: GridMembershipIntent, count: Int)?
  /// When the user last tapped Join, Create, Move here or Leave. A change that got no
  /// answer is sent again only while that tap is recent.
  @ObservationIgnored private var lastTapAt: ContinuousClock.Instant?
  private let unansweredTapLifetime: Duration
  /// The read that finds what to leave after a lost or refused claim. Kept apart from
  /// `resendTask`, which a reconnect replaces.
  @ObservationIgnored private var leaveReadTask: Task<Void, Never>?
  private let membershipReplyDeadline: Duration
  @ObservationIgnored private var membershipRollbackBaseline =
    GridOptimisticState.MembershipRollbackBaseline()
  @ObservationIgnored private var acceptedOwnedRoom: GridOwnedRoomAuthority?
  @ObservationIgnored private var lastAcceptedSnapshotRevisions: [Int64: Int64] = [:]
  @ObservationIgnored private var spaceAccessRevisions: [Int64: Int] = [:]
  @ObservationIgnored private var homeLoadRevision = 0
  /// Spaces being read again because a read of theirs was overtaken.
  @ObservationIgnored private var repeatingGridReads: Set<Int64> = []
  @ObservationIgnored private(set) var lastRealtimeConnectionState: RealtimeConnectionState?
  @ObservationIgnored private var pendingCredentialTarget: GridMediaTarget?
  @ObservationIgnored private var credentialRetryTask: Task<Void, Never>?
  @ObservationIgnored private var credentialRetryTarget: GridMediaTarget?
  @ObservationIgnored private var credentialRetryAttempt = 0
  @ObservationIgnored private var aloneAutoMuteTask: Task<Void, Never>?
  @ObservationIgnored private var aloneAutoMuteTarget: GridAloneAutoMuteTarget?
  @ObservationIgnored private var screenShareAloneTask: Task<Void, Never>?
  @ObservationIgnored private var screenShareAloneTarget: GridScreenShareAloneTarget?
  @ObservationIgnored private var screenShareAloneGrace = GridScreenShareAloneGraceState()
  @ObservationIgnored private var screenShareNotificationTarget: GridMediaTarget?
  @ObservationIgnored private var observedRemoteScreenShares: [String: GridScreenShareNotice] = [:]
  @ObservationIgnored private var hasPrimedScreenSharePresentationEdges = false
  @ObservationIgnored private var pendingScreenShareOpenTasks:
    [String: GridPendingScreenShareOpen] = [:]
  @ObservationIgnored private let log = Log.scoped("GridRoomService")
  private static let aloneMediaGraceSeconds = 5
  /// Unanswered sends of one wish before Grid gives up and says so.
  private static let unansweredSendLimit = 3
  private static let connectedCredentialRefreshMargin: TimeInterval = 90

  init(
    realtime: RealtimeV2 = Api.realtime,
    userDefaults: UserDefaults = .standard,
    engine: InlineRTCSession,
    auth: AuthHandle = Auth.shared.handle,
    sendGridTransaction: GridRoomAPI.Send? = nil,
    holdsAudioWhileInRoom: Bool = GridMediaCoordinator.platformHoldsAudioWhileInRoom,
    membershipReplyDeadline: Duration = .seconds(10),
    unansweredTapLifetime: Duration = .seconds(30),
    health: GridHealth? = nil
  ) {
    self.realtime = realtime
    self.auth = auth
    self.userDefaults = userDefaults
    playsMicrophoneSounds = userDefaults.object(forKey: Self.microphoneSoundsKey) as? Bool ?? true
    let api = GridRoomAPI(realtime: realtime, auth: auth, send: sendGridTransaction)
    self.api = api
    avatarStateSync = GridAvatarStateSync(api: api)
    self.membershipReplyDeadline = membershipReplyDeadline
    self.unansweredTapLifetime = unansweredTapLifetime
    let membershipSync = GridMembershipSync(api: api, auth: auth, replyDeadline: membershipReplyDeadline)
    self.membershipSync = membershipSync
    let networkMonitor = GridNetworkMonitor()
    lifecycle = GridRoomLifecycle(realtime: realtime, network: networkMonitor)
    let inputPreferences = AudioInputPreferenceStore(
      defaults: userDefaults,
      deviceIDKey: "grid.preferredInputDeviceID",
      deviceNameKey: "grid.preferredInputDeviceName"
    )
    let outputPreferences = AudioOutputPreferenceStore(
      defaults: userDefaults,
      deviceIDKey: "grid.preferredOutputDeviceID",
      deviceNameKey: "grid.preferredOutputDeviceName"
    )
    homePreferences = GridHomePreferences(defaults: userDefaults)
    let health = health ?? GridHealth(samples: { [engine] in await engine.diagnosticsReport().samples })
    self.health = health
    let mediaCoordinator = GridMediaCoordinator(
      engine: engine,
      defaults: userDefaults,
      inputPreferences: inputPreferences,
      outputPreferences: outputPreferences,
      health: health,
      holdsAudioWhileInRoom: holdsAudioWhileInRoom
    )
    self.mediaCoordinator = mediaCoordinator
    media = mediaCoordinator.presentation
    authAuthorityObserver = auth.observeAccountAuthorityWillChange { [weak self] retirement in
      self?.retireAdmission(for: retirement)
    }
    lifecycleTask = Task { [weak self, lifecycle] in
      for await event in lifecycle.subscribe() {
        guard !Task.isCancelled else { return }
        await self?.handle(event)
      }
    }
    mediaEventsTask = Task { [weak self, mediaCoordinator] in
      for await event in mediaCoordinator.subscribe() {
        guard !Task.isCancelled else { return }
        await self?.handle(event)
      }
    }
    membershipEventsTask = Task { [weak self, membershipSync] in
      for await event in membershipSync.subscribe() {
        guard !Task.isCancelled else { return }
        await self?.handle(event)
      }
    }
  }

  isolated deinit {
    if let authAuthorityObserver {
      NotificationCenter.default.removeObserver(authAuthorityObserver)
    }
    lifecycleTask?.cancel()
    mediaEventsTask?.cancel()
    membershipEventsTask?.cancel()
    credentialRetryTask?.cancel()
    resendTask?.cancel()
    aloneAutoMuteTask?.cancel()
    screenShareAloneTask?.cancel()
    retentionTask?.cancel()
    pendingScreenShareOpenTasks.values.forEach { $0.task.cancel() }
  }

  public func configurePlatformEffects(_ effects: GridPlatformEffects) {
    platformEffects = effects
    mediaCoordinator.configurePlatformEffects(effects)
  }

  public func clearLastError() {
    lastError = nil
  }

  public func isEnabled(spaceID: Int64) -> Bool {
    enabledSpaceIDs.contains(spaceID)
  }

  /// Ends this process's media authority immediately. It does not move or
  /// remove a call owned by another device.
  @discardableResult
  public func withdrawLocalAdmission() -> Task<GridMediaShutdownReceipt, Never> {
    health.left()
    localIntentRevision &+= 1
    selfReadEpoch &+= 1
    discardQueuedMembership()
    if membershipMutationInFlight {
      cancelPendingMembershipClaim = true
    }
    clearLocalAdmission()
    return mediaCoordinator.withdrawLocalMedia()
  }

  /// An older authority transition cannot withdraw a call admitted by a newer login.
  private func retireAdmission(for retirement: AuthAccountAuthorityRetirement) {
    guard retirement.isCurrent,
          localAdmission == nil || localAdmission?.accountToken == retirement.previousAccount
    else { return }
    // Submission is synchronous. Waiting for this receipt cannot enqueue a second shutdown
    // after logout and a successor admission have overtaken this authority transition.
    let receipt = withdrawLocalAdmission()
    // A held RPC cannot keep the old account's worker slot or claim gate. Restore only the
    // confirmed display baseline; neither rollback nor a failed login readmits local media.
    if let pending = pendingMembershipMutations[membershipMutationRevision] {
      rollbackMembershipMutation(pending)
    }
    membershipMutationRevision &+= 1
    retiredMembershipRevision = membershipMutationRevision
    membershipMutationInFlight = false
    cancelPendingMembershipClaim = false
    cancelResend()
    pendingMembershipMutations.removeAll()
    membershipRollbackBaseline.clear()
    membershipSync.reset()
    retirement.requireRetirement(Task { await receipt.value.isLocallyQuiescent })
  }

  public func prepareForLogout() async {
    withdrawLocalAdmission()
    roomIdentityAliases.removeAll()
    currentCall = nil
    callTransferEnabled = false
    membershipMutationInFlight = false
    cancelPendingMembershipClaim = false
    cancelResend()
    let invalidatedSpaceIDs = Set(spaceAccessRevisions.keys)
      .union(grids.keys)
      .union(enabledSpaceIDs)
      .union(loadingSpaceIDs)
      .union(pendingReloadSpaceIDs)
      .union(pendingConnectionSpaceIDs)
    pendingCredentialTarget = nil
    resetCredentialRetry()
    cancelAloneAutoMute()
    resetScreenShareAloneGrace()
    resetScreenSharePresentationEdges()
    grids.removeAll()
    homeSpaces.removeAll()
    enabledSpaceIDs.removeAll()
    loadingSpaceIDs.removeAll()
    failedLoadSpaceIDs.removeAll()
    pendingReloadSpaceIDs.removeAll()
    pendingConnectionSpaceIDs.removeAll()
    for spaceID in invalidatedSpaceIDs {
      spaceAccessRevisions[spaceID, default: 0] &+= 1
    }
    homeLoadRevision &+= 1
    roomMutationRevisions.removeAll()
    pendingRoomMutations.removeAll()
    pendingTranscriptionRequestIDs.removeAll()
    membershipMutationRevision &+= 1
    retiredMembershipRevision = membershipMutationRevision
    pendingMembershipMutations.removeAll()
    membershipRollbackBaseline.clear()
    lastAcceptedSnapshotRevisions.removeAll()
    acceptedOwnedRoom = nil
    membershipSync.reset()
    avatarStateSync.setOwnedRoom(nil)
    await mediaCoordinator.shutdown()
  }

  /// Stable view identity for a room, across a stand-in becoming real.
  public func displayIdentity(roomID: Int64) -> Int64 {
    roomIdentityAliases[roomID] ?? roomID
  }

  public func grid(spaceID: Int64) -> InlineProtocol.Grid? {
    grids[spaceID]
  }

  public var activeTranscriptionRoom: GridRoom? {
    grids.values.lazy.compactMap { grid in
      guard grid.hasCurrentRoomID,
            let room = grid.rooms.first(where: { $0.id == grid.currentRoomID }),
            room.transcriptionIsRunning,
            room.avatars.contains(where: { $0.ownedByCurrentSession && !$0.membershipID.isEmpty })
      else { return nil }
      return room
    }.first
  }

  public func recentAvatars(spaceID: Int64, limit: Int = 4) -> [GridAvatar] {
    guard let grid = grids[spaceID] else { return [] }
    return Array(
      grid.rooms
        .flatMap(\.avatars)
        .sorted { $0.joinedAt > $1.joinedAt }
        .prefix(limit)
    )
  }

  public func loadHome() async {
    while await !readHome() {}
  }

  /// `loadHome` for the event loops: they never wait for a second round.
  private func refreshHome() async {
    if await !readHome() {
      Task { [weak self] in await self?.loadHome() }
    }
  }

  /// False when the read was overtaken on its way, as in `readGrid`.
  private func readHome() async -> Bool {
    guard realtimeReady else {
      log.debug("GRID_TRACE phase=home_load_deferred reason=realtime_not_ready")
      return true
    }
    homeLoadRevision &+= 1
    let revision = homeLoadRevision
    do {
      guard let read = beginSelfRead() else { return true }
      let response = try await api.home(accountToken: read.accountToken)
      guard revision == homeLoadRevision, isSameAccount(read) else { return true }
      guard isCurrent(read) else { return false }
      applySelfRead(response.currentCall, capability: response.callTransferEnabled, fence: read)
      let nextHomeSpaces = response.spaces
      let previouslyLoadedSpaceIDs = Set(grids.keys)
      homeSpaces = nextHomeSpaces
      let eligibleSpaceIDs = Set(homeSpaces.map(\.spaceID))
      enabledSpaceIDs = eligibleSpaceIDs
      for spaceID in previouslyLoadedSpaceIDs.subtracting(eligibleSpaceIDs) {
        clearLocalGrid(spaceID: spaceID, reason: "home_reconciliation")
      }
      lastError = nil
    } catch {
      guard revision == homeLoadRevision else { return true }
      guard realtimeReady, networkAvailable else {
        log.debug("GRID_TRACE phase=home_load_deferred reason=connection_lost")
        return true
      }
      lastError = String(describing: error)
      log.warning("GRID_TRACE phase=home_load_failed")
      PerformanceTrace.breadcrumb(
        "Grid Home discovery failed",
        category: "Grid.Home",
        level: .warning
      )
    }
    return true
  }

  public var orderedHomeSpaces: [GridHomeSpace] {
    homePreferences.ordered(homeSpaces)
  }

  public func recordGridOpened(spaceID: Int64) {
    homePreferences.recordOpened(spaceID: spaceID)
  }

  public func audioLevel(userID: Int64) -> Float {
    let legacyIdentity = Self.liveKitIdentityPrefix(userID: userID)
    return media.participantAudioLevels
      .filter { $0.key == legacyIdentity || $0.key.hasPrefix("\(legacyIdentity)-") }
      .map(\.value)
      .max() ?? 0
  }

  public func isScreenSharing(avatar: GridAvatar) -> Bool {
    if avatar.ownedByCurrentSession {
      return media.isScreenShareRequested
    }
    let identities = participantIdentities(for: avatar)
    let knownIntents = identities.compactMap { media.participantScreenShareIntents[$0] }
    if !knownIntents.isEmpty {
      return knownIntents.contains(true)
    }
    let shares = screenShares(avatar: avatar)
    return !shares.isEmpty
  }

  public func isScreenShareIntended(participantIdentity: String) -> Bool {
    if let intent = media.participantScreenShareIntents[participantIdentity] {
      return intent
    }
    return media.screenShares.contains { $0.participantIdentity == participantIdentity }
  }

  public func isScreenSharing(userID: Int64) -> Bool {
    let shares = screenShares(userID: userID)
    if isOwnedUser(userID) {
      return shares.contains(where: \.isLocal)
    }
    return !shares.isEmpty
  }

  public func screenShare(userID: Int64) -> InlineRTCScreenShare? {
    let shares = screenShares(userID: userID)
    if isOwnedUser(userID) {
      return shares.first(where: \.isLocal)
    }
    return shares.first
  }

  public func screenShare(avatar: GridAvatar) -> InlineRTCScreenShare? {
    let shares = screenShares(avatar: avatar)
    return avatar.ownedByCurrentSession
      ? shares.first(where: \.isLocal)
      : shares.first
  }

  public func screenShares(avatar: GridAvatar) -> [InlineRTCScreenShare] {
    let identities = participantIdentities(for: avatar)
    return media.screenShares.filter { identities.contains($0.participantIdentity) }
  }

  public func screenShares(userID: Int64) -> [InlineRTCScreenShare] {
    media.screenShares.filter {
      Self.identity($0.participantIdentity, matchesUserID: userID)
    }
  }

  public func screenShares(participantIdentity: String) -> [InlineRTCScreenShare] {
    media.screenShares.filter { $0.participantIdentity == participantIdentity }
  }

  public func screenShare(publicationID: String) -> InlineRTCScreenShare? {
    media.screenShares.first { $0.publicationID == publicationID }
  }

  public func load(spaceID: Int64) async {
    guard realtimeReady else {
      failedLoadSpaceIDs.remove(spaceID)
      pendingConnectionSpaceIDs.insert(spaceID)
      log.debug(
        "GRID_TRACE phase=load_deferred space=\(spaceID) reason=realtime_not_ready"
      )
      return
    }
    pendingConnectionSpaceIDs.remove(spaceID)
    let accessRevision = spaceAccessRevisions[spaceID, default: 0]
    guard loadingSpaceIDs.insert(spaceID).inserted else {
      pendingReloadSpaceIDs.insert(spaceID)
      return
    }
    failedLoadSpaceIDs.remove(spaceID)
    defer {
      loadingSpaceIDs.remove(spaceID)
      if pendingReloadSpaceIDs.remove(spaceID) != nil {
        Task { [weak self] in await self?.load(spaceID: spaceID) }
      }
    }

    do {
      let settings = try await api.settings(spaceID: spaceID)
      guard accessRevision == spaceAccessRevisions[spaceID, default: 0] else { return }
      applyEnabled(settings.gridEnabled, spaceID: spaceID)
      lastError = nil
      guard settings.gridEnabled else {
        reconcileMediaDemand()
        return
      }
      while try await !readGrid(spaceID: spaceID) {}
    } catch {
      guard accessRevision == spaceAccessRevisions[spaceID, default: 0] else { return }
      guard realtimeReady, networkAvailable else {
        pendingConnectionSpaceIDs.insert(spaceID)
        log.debug(
          "GRID_TRACE phase=load_deferred space=\(spaceID) reason=connection_lost"
        )
        return
      }
      failedLoadSpaceIDs.insert(spaceID)
      lastError = String(describing: error)
      log.error("GRID_TRACE phase=load_failed space=\(spaceID)", error: error)
      PerformanceTrace.breadcrumb(
        "Grid snapshot failed",
        category: "Grid.Snapshot",
        level: .error,
        data: ["space_id": spaceID]
      )
    }
  }

  public func setEnabled(_ enabled: Bool, spaceID: Int64) async throws {
    let accessRevision = spaceAccessRevisions[spaceID, default: 0]
    let settings = try await api.setEnabled(enabled, spaceID: spaceID)
    guard accessRevision == spaceAccessRevisions[spaceID, default: 0] else { return }
    applyEnabled(settings.gridEnabled, spaceID: spaceID)
    if enabled {
      try await reloadGrid(spaceID: spaceID)
    } else {
      reconcileMediaDemand()
    }
    await loadHome()
  }

  public func createAndJoin(spaceID: Int64) {
    mayResumeAfterRestart = false
    unansweredSends = nil
    lastTapAt = .now
    if membershipMutationInFlight {
      queueMembership(.create(spaceID: spaceID))
      return
    }
    claimNewRoom(spaceID: spaceID, announce: true, entry: .create)
    reportTapThatDidNotStart(.create)
  }

  private func claimNewRoom(spaceID: Int64, announce: Bool, entry: GridHealth.Entry? = nil) {
    guard let accountToken = beginMembershipClaim(entry: entry) else { return }
    submittedMembership = .create(spaceID: spaceID)
    let expectedMembershipID = observedMembershipFence()
    let startedAt = Date()
    mediaCoordinator.prepareForExplicitJoin()
    let automaticMicrophoneChange = mediaCoordinator.applyAutoUnmuteOnJoin()
    #if os(macOS)
    mediaCoordinator.requestMicrophonePermission()
    #endif
    if announce {
      platformEffects.playSound?(.join)
    }
    if let mutation = optimisticallyCreate(spaceID: spaceID) {
      pendingMembershipMutations[mutation.revision] = mutation
    } else {
      membershipMutationRevision &+= 1
    }
    membershipSync.submit(GridMembershipOperation(
      kind: .create,
      spaceID: spaceID,
      expectedMembershipID: expectedMembershipID,
      intentRevision: localIntentRevision,
      accountToken: accountToken,
      microphoneEnabled: mediaCoordinator.isMicrophoneEnabled,
      automaticMicrophoneChange: automaticMicrophoneChange,
      accessRevision: spaceAccessRevisions[spaceID, default: 0],
      revision: membershipMutationRevision,
      startedAt: startedAt
    ))
  }

  public func join(roomID: Int64) {
    mayResumeAfterRestart = false
    unansweredSends = nil
    lastTapAt = .now
    if membershipMutationInFlight {
      queueMembership(.join(roomID: roomID))
      return
    }
    claimRoom(roomID: roomID, announce: true, entry: .join)
    reportTapThatDidNotStart(.join)
  }

  private func reportTapThatDidNotStart(_ entry: GridHealth.Entry) {
    if !membershipMutationInFlight {
      health.couldNotStart(entry)
    }
  }

  /// `entry` is set when this claim begins a new wait, not when it sends one already under way.
  private func claimRoom(roomID: Int64, announce: Bool, entry: GridHealth.Entry? = nil) {
    guard let destination = grids.values.first(where: { $0.rooms.contains(where: { $0.id == roomID }) }),
          let accountToken = beginMembershipClaim(entry: entry)
    else { return }
    submittedMembership = .join(spaceID: destination.spaceID, roomID: roomID)
    let expectedMembershipID = observedMembershipFence()
    let startedAt = Date()
    mediaCoordinator.prepareForExplicitJoin()
    let automaticMicrophoneChange = mediaCoordinator.applyAutoUnmuteOnJoin()
    guard let mutation = optimisticallyJoin(roomID: roomID) else {
      membershipMutationInFlight = false
      return
    }
    #if os(macOS)
    mediaCoordinator.requestMicrophonePermission()
    #endif
    if announce {
      platformEffects.playSound?(.join)
    }
    pendingMembershipMutations[mutation.revision] = mutation
    membershipSync.submit(GridMembershipOperation(
      kind: .join(roomID: roomID),
      spaceID: mutation.spaceID,
      expectedMembershipID: expectedMembershipID,
      intentRevision: localIntentRevision,
      accountToken: accountToken,
      microphoneEnabled: mediaCoordinator.isMicrophoneEnabled,
      automaticMicrophoneChange: automaticMicrophoneChange,
      accessRevision: spaceAccessRevisions[mutation.spaceID, default: 0],
      revision: mutation.revision,
      startedAt: startedAt
    ))
  }

  /// Explicitly resumes a cold process or moves the same call from another
  /// device. Server ownership alone never admits media after browsing.
  public func moveCallHere() {
    mayResumeAfterRestart = false
    unansweredSends = nil
    lastTapAt = .now
    // Never dropped: while another change is at the server the move waits
    // its turn like any other pick.
    if membershipMutationInFlight {
      queueMembership(.move)
      return
    }
    moveCall(announce: true, entry: .move)
    reportTapThatDidNotStart(.move)
  }

  /// Both paths start listen-only and leave the saved microphone choice
  /// alone; the microphone never opens on its own, and the next explicit join
  /// returns to the user's choice. Sending the move again keeps a microphone
  /// the user opened while waiting, unless the call has since changed rooms:
  /// it was opened for the people in the other one.
  private func moveCall(
    announce: Bool = false, isAutomatic: Bool = false, isResend: Bool = false, entry: GridHealth.Entry? = nil
  ) {
    guard callTransferEnabled, let call = currentCall,
          !membershipMutationInFlight,
          let accountToken = try? auth.beginAccountMutation()
    else { return }
    guard validateNativeAdmission() else { return }
    if let entry { health.joinStarted(entry) }
    localIntentRevision &+= 1
    selfReadEpoch &+= 1
    clearLocalAdmission()
    membershipMutationInFlight = true
    let move = GridPendingMembership.move(spaceID: call.spaceID, roomID: call.roomID)
    let keepsMicrophone = isResend && submittedMembership == move
    submittedMembership = move
    cancelPendingMembershipClaim = false
    mediaCoordinator.prepareForExplicitJoin(restoringSavedMicrophone: false)
    if !keepsMicrophone {
      mediaCoordinator.setMicrophoneEnabled(false, persist: false)
    }
    if announce {
      platformEffects.playSound?(.join)
    }
    // You are in the room from the tap, as with any join.
    let mutation = optimisticallyMove(call)
    pendingMembershipMutations[mutation.revision] = mutation
    membershipSync.submit(GridMembershipOperation(
      kind: .move(callID: call.callID, roomID: call.roomID),
      spaceID: call.spaceID,
      expectedMembershipID: call.membershipID,
      intentRevision: localIntentRevision,
      accountToken: accountToken,
      microphoneEnabled: false,
      automaticMicrophoneChange: nil,
      accessRevision: spaceAccessRevisions[call.spaceID, default: 0],
      revision: membershipMutationRevision,
      startedAt: Date(),
      isAutomatic: isAutomatic
    ))
  }

  public func leaveCurrentRoom(spaceID: Int64) {
    mayResumeAfterRestart = false
    unansweredSends = nil
    lastTapAt = .now
    // A hanging claim must never make Leave or Cancel unable to stop locally.
    if membershipMutationInFlight {
      if case .leave = submittedMembership {} else {
        platformEffects.playSound?(.leave)
      }
      submittedMembership = .leave(spaceID: spaceID)
      withdrawLocalAdmission()
      for spaceID in Array(grids.keys) {
        _ = optimisticallyLeave(spaceID: spaceID)
      }
      pendingMembershipMutations.removeAll()
      return
    }
    let membershipID = observedMembershipFence()
    let roomID = currentCall?.ownedByCurrentSession == true
      ? currentCall?.roomID : grids[spaceID]?.currentRoomID
    let isOwned = currentCall?.ownedByCurrentSession == true
      || grids[spaceID]?.rooms
      .contains(where: { $0.id == roomID && $0.avatars.contains(where: \.ownedByCurrentSession) }) == true
    guard isOwned, let roomID, !membershipID.isEmpty,
          let accountToken = try? auth.beginAccountMutation()
    else {
      withdrawLocalAdmission()
      return
    }
    withdrawLocalAdmission()
    cancelPendingMembershipClaim = false
    let mutation = optimisticallyLeave(spaceID: spaceID)
    if let mutation {
      pendingMembershipMutations[mutation.revision] = mutation
    }
    if mutation == nil {
      membershipMutationRevision &+= 1
    }
    membershipMutationInFlight = true
    submittedMembership = .leave(spaceID: spaceID)
    platformEffects.playSound?(.leave)
    membershipSync.submit(GridMembershipOperation(
      kind: .leave(roomID: roomID),
      spaceID: spaceID,
      expectedMembershipID: membershipID,
      intentRevision: localIntentRevision,
      accountToken: accountToken,
      microphoneEnabled: false,
      automaticMicrophoneChange: nil,
      accessRevision: spaceAccessRevisions[spaceID, default: 0],
      revision: membershipMutationRevision,
      startedAt: Date()
    ))
  }

  /// Shows the newest pick right away and holds it until the change in flight
  /// settles. Picking again replaces it, so only the last tap is sent.
  private func queueMembership(_ intent: QueuedMembership.Intent) {
    let spaceID: Int64
    switch intent {
      case let .create(id):
        spaceID = id
      case let .join(roomID):
        guard let grid = grids.values.first(where: { $0.rooms.contains(where: { $0.id == roomID }) }) else {
          health.couldNotStart(intent.healthEntry)
          return
        }
        spaceID = grid.spaceID
      case .move:
        guard let call = currentCall else {
          health.couldNotStart(intent.healthEntry)
          return
        }
        spaceID = call.spaceID
    }
    let pick: GridPendingMembership = switch intent {
      case .create: .create(spaceID: spaceID)
      case let .join(roomID): .join(spaceID: spaceID, roomID: roomID)
      case .move: .move(spaceID: spaceID, roomID: currentCall?.roomID ?? 0)
    }
    // Tapping the pick already on its way, or already held, again is the same wait.
    guard queuedMembership?.intent != intent,
          queuedMembership != nil || submittedMembership != pick
    else { return }
    // The newer pick's display replaces the held one.
    discardQueuedMembership(restoringDisplay: false)
    if intent == .move {
      mediaCoordinator.prepareForExplicitJoin(restoringSavedMicrophone: false)
      mediaCoordinator.setMicrophoneEnabled(false, persist: false)
    } else {
      // Show the microphone as this join will have it, not as a move before it left it.
      mediaCoordinator.prepareForExplicitJoin()
    }
    let display: OptimisticMembershipMutation? = switch intent {
      case let .join(roomID): optimisticallyJoin(roomID: roomID)
      case let .create(spaceID): optimisticallyCreate(spaceID: spaceID)
      case .move: currentCall.map { optimisticallyMove($0) }
    }
    if let display {
      pendingMembershipMutations[display.revision] = display
    }
    let displayRevision = display?.revision
    queuedMembership = QueuedMembership(intent: intent, displayRevision: displayRevision)
    health.joinStarted(intent.healthEntry)
    submittedMembership = pick
    platformEffects.playSound?(.join)
    log.debug("GRID_TRACE phase=membership_queued revision=\(membershipMutationRevision)")
  }

  /// Drops a held pick. Its optimistic display is undone unless a newer pick
  /// or the follow-up claim is about to replace it.
  private func discardQueuedMembership(restoringDisplay: Bool = true) {
    guard let queued = queuedMembership else { return }
    queuedMembership = nil
    guard let revision = queued.displayRevision,
          let mutation = pendingMembershipMutations.removeValue(forKey: revision)
    else { return }
    if restoringDisplay {
      rollbackMembershipMutation(mutation)
    }
  }

  /// Sends the held pick once the change before it has settled. Runs in the
  /// same main-actor turn as that result, so the display never flickers back.
  private func runQueuedMembership(_ queued: QueuedMembership) {
    let revisionBefore = membershipMutationRevision
    // The pick already played its sound when it was tapped.
    switch queued.intent {
      case let .join(roomID): claimRoom(roomID: roomID, announce: false)
      case let .create(spaceID): claimNewRoom(spaceID: spaceID, announce: false)
      case .move: moveCall(isResend: true)
    }
    if !membershipMutationInFlight {
      health.joinFailed(.unavailable)
    }
    guard let displayRevision = queued.displayRevision,
          let display = pendingMembershipMutations.removeValue(forKey: displayRevision)
    else { return }
    if membershipMutationRevision == revisionBefore {
      // The pick could not start, e.g. the room is gone; show what is confirmed.
      rollbackMembershipMutation(display)
    }
  }

  private func beginMembershipClaim(entry: GridHealth.Entry?) -> AuthAccountMutationToken? {
    guard !membershipMutationInFlight,
          let token = try? auth.beginAccountMutation()
    else { return nil }
    #if os(iOS)
    guard callTransferEnabled else { return nil }
    #endif
    // A call on another of the user's devices never blocks a pick here: the
    // newest pick takes the call over.
    guard validateNativeAdmission() else { return nil }
    if let entry { health.joinStarted(entry) }
    localIntentRevision &+= 1
    selfReadEpoch &+= 1
    clearLocalAdmission()
    membershipMutationInFlight = true
    cancelPendingMembershipClaim = false
    return token
  }

  private func validateNativeAdmission() -> Bool {
    #if os(iOS)
    do {
      try InlineAudioSession.shared.validateGridAdmission()
    } catch {
      lastError = error.localizedDescription
      return false
    }
    #endif
    lastError = nil
    return true
  }

  /// The call this device last saw. The server no longer checks it on a pick
  /// (the newest one wins); Leave, mute and Prepare still name it.
  private func observedMembershipFence() -> String {
    if let currentCall {
      return currentCall.membershipID
    }
    return grids.values.lazy.flatMap(\.rooms).flatMap(\.avatars)
      .first(where: \.ownedByCurrentSession)?.membershipID ?? ""
  }

  public func toggleMicrophone(spaceID: Int64) {
    if !hasLocalAdmission, let pending = pendingMembership, pending.isJoining, pending.spaceID == spaceID {
      // The choice carries into the room once it is admitted.
      let enabled = mediaCoordinator.toggleMicrophone()
      playMicrophoneSound(enabled: enabled)
      let roomID: Int64? = switch pending {
        case let .join(_, roomID), let .move(_, roomID): roomID
        case .create, .leave: grids[spaceID]?.rooms.first(where: \.isLocalPlaceholder)?.id
      }
      if let roomID {
        applyAvatarMicrophoneState(spaceID: spaceID, roomID: roomID, userID: nil, enabled: enabled)
      }
      return
    }
    guard hasLocalAdmission, let grid = grids[spaceID], grid.hasCurrentRoomID,
          let room = grid.rooms.first(where: { $0.id == grid.currentRoomID }),
          room.avatars.contains(where: \.ownedByCurrentSession)
    else { return }
    let enabled = mediaCoordinator.toggleMicrophone()
    playMicrophoneSound(enabled: enabled)
    publishOwnedMicrophoneState(spaceID: spaceID, roomID: grid.currentRoomID, enabled: enabled)
    reconcileMediaDemand()
  }

  private func playMicrophoneSound(enabled: Bool) {
    guard playsMicrophoneSounds else { return }
    platformEffects.playSound?(enabled ? .microphoneOn : .microphoneOff)
  }

  private func publishOwnedMicrophoneState(spaceID: Int64, roomID: Int64, enabled: Bool) {
    applyAvatarMicrophoneState(
      spaceID: spaceID,
      roomID: roomID,
      userID: nil,
      enabled: enabled
    )
    avatarStateSync.submitMicrophoneState(roomID: roomID, enabled: enabled)
  }

  public func openRoomThread(roomID: Int64) async throws -> Int64 {
    let room = try transcriptionRoom(roomID: roomID)
    guard let avatar = room.avatars.first(where: \.ownedByCurrentSession), !avatar.membershipID.isEmpty else {
      throw GridRoomAPIError.invalidResponse
    }
    let chatID = try await api.openRoomThread(roomID: roomID, membershipID: avatar.membershipID)
    let latestRoom = try transcriptionRoom(roomID: roomID)
    guard latestRoom.avatars.contains(where: { $0.ownedByCurrentSession && $0.membershipID == avatar.membershipID })
    else {
      throw GridRoomAPIError.invalidResponse
    }
    // Thread sidecars are applied by the transaction before navigation.
    return chatID
  }

  public func setTranscription(
    room: GridRoom,
    enabled: Bool,
    destination: GridTranscriptionRequest.Destination = .last
  ) async throws {
    let roomID = room.id
    guard pendingTranscriptionRequestIDs[roomID] == nil else { throw GridRoomAPIError.invalidResponse }
    let latestRoom = try transcriptionRoom(roomID: roomID)
    guard let request = GridTranscriptionRequest(room: room, enabled: enabled, destination: destination) else {
      throw GridRoomAPIError.invalidResponse
    }
    guard latestRoom.avatars.contains(where: { $0.ownedByCurrentSession && $0.membershipID == request.membershipID }),
          latestRoom.hasConnection, latestRoom.connection.generation == request.generation
    else { throw GridRoomAPIError.invalidResponse }
    let accessRevision = spaceAccessRevisions[room.spaceID, default: 0]
    pendingTranscriptionRequestIDs[roomID] = request.requestID
    defer {
      if pendingTranscriptionRequestIDs[roomID] == request.requestID {
        pendingTranscriptionRequestIDs.removeValue(forKey: roomID)
      }
    }
    do {
      let grid = try await api.setTranscription(request: request)
      guard accessRevision == spaceAccessRevisions[room.spaceID, default: 0] else { return }
      applySnapshot([grid])
    } catch {
      // A rejected fence or uncertain response must repair from the authority,
      // never synthesize an active/stopped state in the client.
      if accessRevision == spaceAccessRevisions[room.spaceID, default: 0] {
        try? await reloadGrid(spaceID: room.spaceID)
      }
      throw error
    }
  }

  public func listTranscripts(roomID: Int64) async throws -> [GridTranscriptDestinationInfo] {
    let room = try transcriptionRoom(roomID: roomID)
    let membershipID = room.avatars.first(where: \.ownedByCurrentSession)?.membershipID
    let transcripts = try await api.listTranscripts(roomID: roomID)
    let latestRoom = try transcriptionRoom(roomID: roomID)
    guard latestRoom.avatars.contains(where: { $0.ownedByCurrentSession && $0.membershipID == membershipID }) else {
      throw GridRoomAPIError.invalidResponse
    }
    return transcripts
  }

  private func transcriptionRoom(roomID: Int64) throws -> GridRoom {
    guard let grid = grids.values.first(where: { $0.hasCurrentRoomID && $0.currentRoomID == roomID }),
          let room = grid.rooms.first(where: { $0.id == roomID }),
          room.avatars.contains(where: { $0.ownedByCurrentSession && !$0.membershipID.isEmpty })
    else { throw GridRoomAPIError.invalidResponse }
    return room
  }

  /// The room this session is joined to, across all loaded space grids.
  public var currentSessionRoom: GridRoom? {
    for grid in grids.values where grid.hasCurrentRoomID {
      if let room = grid.rooms.first(where: { $0.id == grid.currentRoomID }),
         room.avatars.contains(where: \.ownedByCurrentSession) {
        return room
      }
    }
    return nil
  }

  public func toggleCurrentMicrophone() {
    guard let grid = grids.values.first(where: { grid in
      guard grid.hasCurrentRoomID,
            let room = grid.rooms.first(where: { $0.id == grid.currentRoomID })
      else { return false }
      return room.avatars.contains(where: \.ownedByCurrentSession)
    }) else { return }

    toggleMicrophone(spaceID: grid.spaceID)
  }

  public func toggleScreenShare() {
    guard currentMediaTarget() != nil else { return }
    if media.isScreenShareRequested || media.isScreenSharing {
      mediaCoordinator.stopScreenSharing()
      resetScreenShareAloneGrace()
      return
    }
    let displayID = platformEffects.displayIDUnderPointer?()
    Task { [weak self] in
      guard let self else { return }
      await mediaCoordinator.startScreenSharing(displayID: displayID)
      reconcileScreenShareAloneGrace()
    }
  }

  public func startScreenSharing(_ source: InlineRTCScreenCaptureSource) {
    guard currentMediaTarget() != nil else { return }
    mediaCoordinator.startScreenSharing(source)
    reconcileScreenShareAloneGrace()
  }

  public func setScreenShareQualityProfile(_ profile: InlineRTCScreenShareQualityProfile) {
    mediaCoordinator.setScreenShareQualityProfile(profile)
  }

  public func stopScreenSharing() {
    mediaCoordinator.stopScreenSharing()
    resetScreenShareAloneGrace()
  }

  public func refreshScreenCaptureSources() {
    Task { [weak self] in
      await self?.mediaCoordinator.refreshScreenCaptureSources()
    }
  }

  public func openScreenShare(for avatar: GridAvatar) {
    guard let participantIdentity = screenShareParticipantIdentity(for: avatar) else { return }
    openScreenShare(
      user: avatar.user,
      participantIdentity: participantIdentity
    )
  }

  public func openScreenShareFromNotification(
    spaceID: Int64,
    roomID: Int64,
    userID: Int64,
    participantIdentity: String
  ) {
    Task { [weak self] in
      guard let self else { return }
      await load(spaceID: spaceID)
      guard let grid = grids[spaceID],
            let room = grid.rooms.first(where: { $0.id == roomID }),
            let avatar = room.avatars.first(where: { $0.user.id == userID })
      else { return }
      openScreenShare(
        user: avatar.user,
        participantIdentity: participantIdentity
      )
    }
  }

  public func toggleRoomLock(roomID: Int64, locked: Bool) async {
    guard let mutation = optimisticallyUpdateRoom(
      roomID: roomID,
      field: .locked,
      update: { $0.locked = locked }
    ) else { return }
    do {
      let grid = try await api.setLocked(locked, roomID: roomID)
      guard isCurrent(mutation) else { return }
      pendingRoomMutations.removeValue(forKey: mutation.key)
      applySnapshot([grid])
    } catch {
      guard isCurrent(mutation) else { return }
      rollbackRoomMutation(mutation)
      lastError = String(describing: error)
      if networkAvailable {
        try? await reloadGrid(spaceID: mutation.change.spaceID)
      }
    }
  }

  public func setRoomTitle(roomID: Int64, title: String) async {
    let normalizedTitle = title.split(whereSeparator: \Character.isWhitespace).joined(separator: " ")
    guard let mutation = optimisticallyUpdateRoom(
      roomID: roomID,
      field: .title,
      update: { room in
        if normalizedTitle.isEmpty {
          room.clearTitle()
        } else {
          room.title = normalizedTitle
        }
      }
    ) else { return }
    do {
      let grid = try await api.setTitle(title, roomID: roomID)
      guard isCurrent(mutation) else { return }
      pendingRoomMutations.removeValue(forKey: mutation.key)
      applySnapshot([grid])
    } catch {
      guard isCurrent(mutation) else { return }
      rollbackRoomMutation(mutation)
      lastError = String(describing: error)
      if networkAvailable {
        try? await reloadGrid(spaceID: mutation.change.spaceID)
      }
    }
  }

  public func deleteRoom(roomID: Int64) async {
    guard let spaceID = grids.first(where: { _, grid in
      grid.rooms.contains(where: { $0.id == roomID })
    })?.key else { return }
    let accessRevision = spaceAccessRevisions[spaceID, default: 0]
    do {
      let grid = try await api.deleteRoom(roomID: roomID)
      guard accessRevision == spaceAccessRevisions[spaceID, default: 0] else { return }
      applySnapshot([grid])
      await loadHome()
    } catch {
      lastError = String(describing: error)
    }
  }

  private func reloadGrid(spaceID: Int64, renewingMembershipID: String? = nil) async throws {
    guard try await !readGrid(spaceID: spaceID, renewingMembershipID: renewingMembershipID),
          repeatingGridReads.insert(spaceID).inserted
    else { return }
    // The event loops must not wait for a second round.
    Task { [weak self] in
      while (try? await self?.readGrid(spaceID: spaceID)) == false {}
      self?.repeatingGridReads.remove(spaceID)
    }
  }

  /// False when a tap or newer news overtook the read on its way, so its answer
  /// can't say where you are. It may still be the only read sent for something,
  /// like a friend walking in, so it has to be asked again.
  private func readGrid(spaceID: Int64, renewingMembershipID: String? = nil) async throws -> Bool {
    let accessRevision = spaceAccessRevisions[spaceID, default: 0]
    guard let read = beginSelfRead() else { return true }
    let response = try await api.grid(
      spaceID: spaceID,
      expectedMembershipID: renewingMembershipID,
      accountToken: read.accountToken
    )
    guard accessRevision == spaceAccessRevisions[spaceID, default: 0], isSameAccount(read) else { return true }
    guard isCurrent(read) else { return false }
    applySnapshot([response.grid])
    applySelfRead(response.currentCall, capability: response.grid.callTransferEnabled, fence: read)
    syncMicrophoneStateIfNeeded(grid: response.grid)
    await prepareConnectionIfNeeded(grid: response.grid)
    return true
  }

  private func apply(grids nextGrids: [InlineProtocol.Grid], credentials: GridConnectionCredentials? = nil) async {
    applySnapshot(nextGrids)
    nextGrids.forEach(syncMicrophoneStateIfNeeded)
    if let credentials {
      await accept(credentials)
    }
  }

  private func applySnapshot(_ nextGrids: [InlineProtocol.Grid]) {
    for incomingGrid in nextGrids {
      let previousRevision = lastAcceptedSnapshotRevisions[incomingGrid.spaceID]
      if let previousRevision, incomingGrid.revision < previousRevision {
        log.debug(
          "GRID_TRACE phase=snapshot_rejected_stale space=\(incomingGrid.spaceID) incoming_revision=\(incomingGrid.revision) current_revision=\(previousRevision)"
        )
        continue
      }
      lastAcceptedSnapshotRevisions[incomingGrid.spaceID] = incomingGrid.revision
      // Undoing a tap returns to the newest thing the server said, whichever read brought it.
      membershipRollbackBaseline.mergeConfirmed([incomingGrid])
      // Record ownership before pending room/membership UI overlays.
      if incomingGrid.enabled,
         let room = incomingGrid.rooms.first(where: { $0.avatars.contains(where: \.ownedByCurrentSession) }),
         let avatar = room.avatars.first(where: \.ownedByCurrentSession), !avatar.membershipID.isEmpty
      {
        acceptedOwnedRoom = GridOwnedRoomAuthority(
          spaceID: incomingGrid.spaceID, roomID: room.id, membershipID: avatar.membershipID
        )
      } else if acceptedOwnedRoom?.spaceID == incomingGrid.spaceID {
        acceptedOwnedRoom = nil
      }
      var grid = incomingGrid
      for mutation in pendingRoomMutations.values where mutation.change.spaceID == grid.spaceID {
        grid = GridOptimisticState.applyingRoomIntent(mutation.change, to: grid)
      }
      grids[grid.spaceID] = grid
      failedLoadSpaceIDs.remove(grid.spaceID)
      pendingConnectionSpaceIDs.remove(grid.spaceID)
      applyEnabled(grid.enabled, spaceID: grid.spaceID)
    }
    applyPendingMembershipIntent()

    reconcileLocalAdmission()
    reconcileAvatarStateOwnership()
    reconcileMediaDemand()
  }

  private func reconcileMediaDemand() {
    let target = currentMediaTarget()
    if credentialRetryTarget != target {
      resetCredentialRetry()
    }
    if screenShareNotificationTarget != target {
      resetScreenSharePresentationEdges(target: target)
    }
    // Arm room audio before the target so being joined by someone never
    // passes through a demand with no audio at all.
    let room = currentAdmittedRoom()?.room
    mediaCoordinator.setInRoom(room != nil)
    mediaCoordinator.setTarget(target)
    if let room {
      health.isInRoom(alone: room.avatars.count <= 1)
    } else {
      health.steppedOut()
    }
    reconcileMediaRetention()
    reconcileAloneAutoMute()
    reconcileScreenShareAloneGrace()
  }

  private func resetScreenSharePresentationEdges(target: GridMediaTarget? = nil) {
    pendingScreenShareOpenTasks.values.forEach { $0.task.cancel() }
    pendingScreenShareOpenTasks.removeAll()
    screenShareNotificationTarget = target
    observedRemoteScreenShares.removeAll()
    hasPrimedScreenSharePresentationEdges = false
  }

  private func reconcileScreenSharePresentationEdges() {
    guard let target = currentMediaTarget(),
          screenShareNotificationTarget == target,
          media.hasParticipantMediaSnapshot,
          let grid = grids[target.spaceID],
          let room = grid.rooms.first(where: { $0.id == target.roomID })
    else { return }

    var next: [String: GridScreenShareNotice] = [:]
    for avatar in room.avatars where !avatar.ownedByCurrentSession && isScreenSharing(avatar: avatar) {
      guard let participantIdentity = screenShareParticipantIdentity(for: avatar) else { continue }
      next[participantIdentity] = GridScreenShareNotice(
        target: target,
        user: avatar.user,
        participantIdentity: participantIdentity
      )
    }

    guard hasPrimedScreenSharePresentationEdges else {
      observedRemoteScreenShares = next
      hasPrimedScreenSharePresentationEdges = true
      return
    }

    let previous = observedRemoteScreenShares
    observedRemoteScreenShares = next
    for (identity, notice) in next where previous[identity] == nil {
      presentScreenShareChange(notice, started: true)
    }
    for (identity, notice) in previous where next[identity] == nil {
      pendingScreenShareOpenTasks.removeValue(forKey: identity)?.task.cancel()
      presentScreenShareChange(notice, started: false)
    }
  }

  private func presentScreenShareChange(
    _ notice: GridScreenShareNotice,
    started: Bool
  ) {
    platformEffects.presentScreenShareChange?(GridScreenShareChange(
      spaceID: notice.target.spaceID,
      roomID: notice.target.roomID,
      user: notice.user,
      participantIdentity: notice.participantIdentity,
      started: started
    ), self)
  }

  private func reconcileAloneAutoMute() {
    liftAloneMuteIfJoined()
    guard hasLocalAdmission, mediaCoordinator.shouldAutoMuteWhenAlone else {
      cancelAloneAutoMute()
      return
    }
    let target = grids.values.lazy.compactMap { grid -> GridAloneAutoMuteTarget? in
      guard grid.hasCurrentRoomID,
            let room = grid.rooms.first(where: { $0.id == grid.currentRoomID }),
            room.avatars.count == 1,
            let avatar = room.avatars.first,
            avatar.ownedByCurrentSession,
            avatar.microphoneEnabled,
            self.mediaCoordinator.isMicrophoneEnabled
      else { return nil }
      return GridAloneAutoMuteTarget(
        spaceID: grid.spaceID,
        roomID: room.id,
        userID: avatar.user.id
      )
    }.first

    guard target != aloneAutoMuteTarget else { return }
    cancelAloneAutoMute()
    guard let target else { return }

    aloneAutoMuteTarget = target
    aloneAutoMuteTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(Self.aloneMediaGraceSeconds))
      guard !Task.isCancelled else { return }
      self?.autoMuteIfStillAlone(target)
    }
  }

  private func autoMuteIfStillAlone(_ target: GridAloneAutoMuteTarget) {
    guard aloneAutoMuteTarget == target else { return }
    aloneAutoMuteTask = nil
    aloneAutoMuteTarget = nil

    guard hasLocalAdmission,
          mediaCoordinator.shouldAutoMuteWhenAlone,
          let grid = grids[target.spaceID],
          grid.hasCurrentRoomID,
          grid.currentRoomID == target.roomID,
          let room = grid.rooms.first(where: { $0.id == target.roomID }),
          room.avatars.count == 1,
          let avatar = room.avatars.first,
          avatar.ownedByCurrentSession,
          avatar.user.id == target.userID,
          avatar.microphoneEnabled,
          mediaCoordinator.isMicrophoneEnabled
    else { return }

    log.debug("GRID_TRACE phase=alone_auto_mute room=\(target.roomID)")
    // Temporary and never saved: someone joining reopens it, and leaving or
    // joining another room returns to the user's own choice.
    mediaCoordinator.applyAloneMute()
    publishOwnedMicrophoneState(spaceID: target.spaceID, roomID: target.roomID, enabled: false)
    reconcileMediaDemand()
  }

  /// Reopens a microphone that only Mute When Alone closed once someone else
  /// is in the room. Any change by the user since then wins.
  private func liftAloneMuteIfJoined() {
    guard mediaCoordinator.isAloneMuted,
          let (admission, room) = currentAdmittedRoom(),
          room.avatars.count > 1
    else { return }
    guard mediaCoordinator.liftAloneMute() else { return }
    log.debug("GRID_TRACE phase=alone_auto_mute_lifted room=\(room.id)")
    publishOwnedMicrophoneState(spaceID: admission.spaceID, roomID: room.id, enabled: true)
  }

  private func cancelAloneAutoMute() {
    aloneAutoMuteTask?.cancel()
    aloneAutoMuteTask = nil
    aloneAutoMuteTarget = nil
  }

  private func reconcileScreenShareAloneGrace() {
    let context = screenShareAloneContext()
    let action = screenShareAloneGrace.reconcile(context)

    guard case let .scheduleStop(publicationIDs) = action,
          let mediaTarget = currentMediaTarget()
    else {
      cancelScreenShareAloneTask()
      return
    }

    let target = GridScreenShareAloneTarget(
      mediaTarget: mediaTarget,
      episodeID: context.episodeID,
      publicationIDs: publicationIDs
    )
    guard target != screenShareAloneTarget else { return }
    cancelScreenShareAloneTask()
    screenShareAloneTarget = target
    screenShareAloneTask = Task { [weak self] in
      try? await Task.sleep(for: GridScreenShareAloneGraceState.graceDuration)
      guard !Task.isCancelled else { return }
      self?.stopScreenShareIfStillAlone(target)
    }
  }

  private func screenShareAloneContext() -> GridScreenShareAloneGraceState.Context {
    let localShares = media.screenShares.filter(\.isLocal)
    let localPublicationIDs = Set(localShares.map(\.publicationID))
    let localParticipantIdentities = Set(localShares.map(\.participantIdentity))
    let hasRemoteParticipant = media.connectedParticipantIdentities.contains {
      !localParticipantIdentities.contains($0)
    }
    return .init(
      episodeID: media.screenShareEpisodeID,
      isConnected: media.connectionState == .connected,
      isShareRequested: media.isScreenShareRequested,
      localPublicationIDs: localPublicationIDs,
      hasRemoteParticipant: hasRemoteParticipant
    )
  }

  private func stopScreenShareIfStillAlone(_ target: GridScreenShareAloneTarget) {
    guard screenShareAloneTarget == target else { return }
    screenShareAloneTask = nil
    screenShareAloneTarget = nil
    guard currentMediaTarget() == target.mediaTarget,
          GridScreenShareAloneGraceState.shouldCommitScheduledStop(
            screenShareAloneContext(),
            expectedEpisodeID: target.episodeID,
            expectedPublicationIDs: target.publicationIDs
          )
    else { return }

    log.debug(
      "GRID_TRACE phase=alone_auto_stop_screen_share room=\(target.mediaTarget.roomID)"
    )
    mediaCoordinator.stopScreenSharing()
    resetScreenShareAloneGrace()
  }

  private func cancelScreenShareAloneTask() {
    screenShareAloneTask?.cancel()
    screenShareAloneTask = nil
    screenShareAloneTarget = nil
  }

  private func resetScreenShareAloneGrace() {
    cancelScreenShareAloneTask()
    screenShareAloneGrace.reset()
  }

  private func optimisticallyUpdateRoom(
    roomID: Int64,
    field: GridOptimisticState.RoomField,
    update: (inout GridRoom) -> Void
  ) -> OptimisticRoomMutation? {
    guard let change = GridOptimisticState.updatingRoom(
      in: grids,
      roomID: roomID,
      update: update
    ) else { return nil }

    guard change.fields == Set([field]) else { return nil }
    let key = OptimisticRoomMutationKey(roomID: roomID, field: field)
    let revision = (roomMutationRevisions[key] ?? 0) + 1
    roomMutationRevisions[key] = revision
    grids[change.spaceID] = change.nextGrid
    let mutation = OptimisticRoomMutation(
      key: key,
      revision: revision,
      accessRevision: spaceAccessRevisions[change.spaceID, default: 0],
      change: change
    )
    pendingRoomMutations[key] = mutation
    return mutation
  }

  private func rollbackRoomMutation(_ mutation: OptimisticRoomMutation) {
    guard isCurrent(mutation) else { return }
    pendingRoomMutations.removeValue(forKey: mutation.key)
    guard let currentGrid = grids[mutation.change.spaceID] else { return }
    grids[mutation.change.spaceID] = GridOptimisticState.rollingBackRoomIntent(
      mutation.change,
      in: currentGrid
    )
  }

  private func isCurrent(_ mutation: OptimisticRoomMutation) -> Bool {
    roomMutationRevisions[mutation.key] == mutation.revision
      && spaceAccessRevisions[mutation.change.spaceID, default: 0] == mutation.accessRevision
  }

  private func optimisticallyJoin(roomID: Int64) -> OptimisticMembershipMutation? {
    let fallbackAvatar = makeCurrentUserAvatar()
    let joinedAt = Int64(Date().timeIntervalSince1970)
    guard let change = GridOptimisticState.joining(
      roomID: roomID,
      in: grids,
      avatar: fallbackAvatar,
      microphoneEnabled: mediaCoordinator.isMicrophoneEnabled,
      joinedAt: joinedAt
    ) else { return nil }

    membershipRollbackBaseline.beginIfNeeded(with: change.previousGrids)

    membershipMutationRevision &+= 1
    let mutation = OptimisticMembershipMutation(
      roomID: roomID,
      spaceID: change.spaceID,
      revision: membershipMutationRevision,
      previousGrids: change.previousGrids,
      intent: .join(fallbackAvatar: fallbackAvatar, joinedAt: joinedAt)
    )
    for (spaceID, grid) in change.nextGrids {
      grids[spaceID] = grid
    }
    reconcileAvatarStateOwnership()
    log.debug("GRID_TRACE phase=join_optimistic_applied room=\(roomID) revision=\(mutation.revision)")
    return mutation
  }

  /// A call can be brought here before its grid is loaded. The tap is then drawn
  /// on that grid as soon as it arrives, like on any other fresh read.
  private func optimisticallyMove(_ call: GridCurrentCall) -> OptimisticMembershipMutation {
    if let mutation = optimisticallyJoin(roomID: call.roomID) {
      return mutation
    }
    membershipRollbackBaseline.beginIfNeeded(with: grids)
    membershipMutationRevision &+= 1
    return OptimisticMembershipMutation(
      roomID: call.roomID,
      spaceID: call.spaceID,
      revision: membershipMutationRevision,
      previousGrids: grids,
      intent: .join(fallbackAvatar: makeCurrentUserAvatar(), joinedAt: Int64(Date().timeIntervalSince1970))
    )
  }

  /// Puts the user in a stand-in room until the server makes the real one.
  private func optimisticallyCreate(spaceID: Int64) -> OptimisticMembershipMutation? {
    let fallbackAvatar = makeCurrentUserAvatar()
    let joinedAt = Int64(Date().timeIntervalSince1970)
    let revision = membershipMutationRevision &+ 1
    // Server room ids are positive, so a negative revision id never collides.
    let placeholderRoomID = -Int64(revision)
    guard let change = GridOptimisticState.creating(
      placeholderRoomID: placeholderRoomID,
      spaceID: spaceID,
      in: grids,
      avatar: fallbackAvatar,
      microphoneEnabled: mediaCoordinator.isMicrophoneEnabled,
      joinedAt: joinedAt
    ) else { return nil }

    membershipRollbackBaseline.beginIfNeeded(with: change.previousGrids)

    membershipMutationRevision = revision
    let mutation = OptimisticMembershipMutation(
      roomID: placeholderRoomID,
      spaceID: spaceID,
      revision: revision,
      previousGrids: change.previousGrids,
      intent: .create(fallbackAvatar: fallbackAvatar, joinedAt: joinedAt)
    )
    for (changedSpaceID, grid) in change.nextGrids {
      grids[changedSpaceID] = grid
    }
    reconcileAvatarStateOwnership()
    log.debug("GRID_TRACE phase=create_optimistic_applied revision=\(revision)")
    return mutation
  }

  private func optimisticallyLeave(spaceID: Int64) -> OptimisticMembershipMutation? {
    guard let change = GridOptimisticState.leaving(spaceID: spaceID, in: grids) else {
      return nil
    }

    membershipRollbackBaseline.beginIfNeeded(with: change.previousGrids)

    membershipMutationRevision &+= 1
    let mutation = OptimisticMembershipMutation(
      roomID: change.roomID,
      spaceID: spaceID,
      revision: membershipMutationRevision,
      previousGrids: change.previousGrids,
      intent: .leave
    )
    for (changedSpaceID, grid) in change.nextGrids {
      grids[changedSpaceID] = grid
    }
    reconcileAvatarStateOwnership()
    log.debug("GRID_TRACE phase=leave_optimistic_applied room=\(change.roomID) revision=\(mutation.revision)")
    return mutation
  }

  private func rollbackMembershipMutation(_ mutation: OptimisticMembershipMutation) {
    guard undoMembershipMutation(mutation) else { return }
    reconcileAvatarStateOwnership()
    reconcileMediaDemand()
  }

  /// Takes a tap back off the screen, without acting on the result yet.
  @discardableResult
  private func undoMembershipMutation(_ mutation: OptimisticMembershipMutation) -> Bool {
    guard membershipMutationRevision == mutation.revision else { return false }
    grids = GridOptimisticState.rollingBackMembershipIntent(
      .init(
        roomID: mutation.roomID,
        spaceID: mutation.spaceID,
        previousGrids: membershipRollbackBaseline.grids ?? mutation.previousGrids,
        nextGrids: [:]
      ),
      in: grids
    )
    return true
  }

  private func makeCurrentUserAvatar() -> GridAvatar? {
    guard let userID = auth.userId() else { return nil }

    let user = ObjectCache.shared.getUser(id: userID)?.user
    return .with {
      $0.user = Self.gridFace(of: user, id: userID)
      $0.joinedAt = Int64(Date().timeIntervalSince1970)
      $0.ownedByCurrentSession = true
      $0.microphoneEnabled = mediaCoordinator.isMicrophoneEnabled
    }
  }

  /// Your name and photo as the server's Grid sends them. The photo's ID matters:
  /// without it your face would load a second copy when the answer arrives.
  static func gridFace(of user: InlineKit.User?, id: Int64) -> InlineProtocol.User {
    .with { face in
      face.id = id
      guard let user else { return }
      if let firstName = user.firstName { face.firstName = firstName }
      if let lastName = user.lastName { face.lastName = lastName }
      if let username = user.username { face.username = username }
      guard user.profilePhotoId != nil || user.profileCdnUrl != nil else { return }
      face.profilePhoto = .with { photo in
        if let cdnURL = user.profileCdnUrl { photo.cdnURL = cdnURL }
        if let uniqueID = user.profileFileUniqueId { photo.fileUniqueID = uniqueID }
        if let photoID = user.profilePhotoId { photo.photoID = photoID }
        if let thumb = user.profileStrippedThumb { photo.strippedThumb = thumb }
        if let transparent = user.profilePhotoTransparent { photo.transparent = transparent }
      }
    }
  }

  private func applyEnabled(_ enabled: Bool, spaceID: Int64) {
    if enabled {
      enabledSpaceIDs.insert(spaceID)
    } else {
      enabledSpaceIDs.remove(spaceID)
      grids[spaceID] = .with { $0.spaceID = spaceID
        $0.enabled = false
      }
      if acceptedOwnedRoom?.spaceID == spaceID {
        acceptedOwnedRoom = nil
      }
      if localAdmission?.spaceID == spaceID {
        clearLocalAdmission()
      }
      if currentCall?.spaceID == spaceID {
        currentCall = nil
      }
      reconcileAvatarStateOwnership()
    }
  }

  func handle(_ event: GridRoomLifecycleEvent) async {
    switch event {
      case let .grid(event):
        await handle(event)
      case let .realtimeConnection(state):
        await handleConnectionState(state)
      case let .network(snapshot):
        await handleNetworkPath(snapshot)
      case .heartbeat:
        await refreshOwnedPresence()
    }
  }

  private func handle(_ event: GridMediaCoordinatorEvent) async {
    switch event {
      case let .credentialsNeeded(target):
        guard let grid = grids[target.spaceID] else { return }
        // Not awaited: a slow server must not hold back the media events behind this one.
        Task { [weak self] in await self?.prepareConnectionIfNeeded(grid: grid) }
      case .microphoneEffectiveStateChanged:
        if let grid = grids.values.first(where: { $0.hasCurrentRoomID }) {
          syncMicrophoneStateIfNeeded(grid: grid)
        }
        reconcileMediaDemand()
      case .audioEligibilityChanged:
        reconcileMediaRetention()
      case .screenShareContextChanged:
        reconcileMediaRetention()
        reconcileScreenSharePresentationEdges()
        reconcileScreenShareAloneGrace()
    }
  }

  func handle(_ event: GridMembershipSyncEvent) async {
    let operation: GridMembershipOperation = switch event {
      case let .created(value, _), let .joined(value, _), let .moved(value, _),
           let .left(value, _), let .failed(value, _):
        value
    }
    // A reply can already be buffered when auth resets its executor. Implicit replacement
    // may preserve the account token, so an auth-only revision fence must precede all edits.
    guard operation.revision > retiredMembershipRevision,
          (try? auth.validateAccountMutation(operation.accountToken)) != nil
    else { return }
    // Reads concurrent with the claim may linearize before its transaction.
    // Their self projection must not be relabeled as a later ownership fact.
    selfReadEpoch &+= 1
    let mutation = pendingMembershipMutations.removeValue(forKey: operation.revision)
    let accessCurrent = operation.accessRevision == spaceAccessRevisions[operation.spaceID, default: 0]
    let intentCurrent = operation.intentRevision == localIntentRevision
    let wasCancelled = cancelPendingMembershipClaim || !intentCurrent
    // The sole executor is done. A cancellation may enqueue one fenced cleanup
    // only after this outcome identifies the claim that actually committed.
    membershipMutationInFlight = false
    cancelPendingMembershipClaim = false
    var queued = queuedMembership
    queuedMembership = nil

    // A membership response can have committed before access was revoked.
    // Its complete snapshot cannot restore that space after the revocation.
    // Repair global call display through a fresh, fenced Home read instead.
    guard accessCurrent else {
      if let revision = queued?.displayRevision, let display = pendingMembershipMutations.removeValue(forKey: revision) {
        rollbackMembershipMutation(display)
      }
      if pendingMembershipMutations.isEmpty {
        membershipRollbackBaseline.clear()
      }
      health.joinFailed(.unavailable)
      await refreshHome()
      return
    }

    // No answer: the change may or may not have landed, so the newest wish is sent again.
    if case let .failed(_, failure) = event, failure.isUnknown {
      if resendAfterLostAnswer(operation: operation, mutation: mutation, queued: queued, wasCancelled: wasCancelled) {
        return
      }
      // Given up: a pick held behind it comes off the screen too.
      if let revision = queued?.displayRevision, let display = pendingMembershipMutations.removeValue(forKey: revision) {
        rollbackMembershipMutation(display)
      }
      queued = nil
    }
    if !event.isFailure {
      unansweredSends = nil
    }

    // The newest tap always wins: one made while this change was out is sent now,
    // even for the room this change joined, since your other device may have
    // taken the call since. When nothing changed, the server keeps the call as it is.
    if let queued {
      settleSuperseded(event)
      runQueuedMembership(queued)
      if pendingMembershipMutations.isEmpty {
        membershipRollbackBaseline.clear()
      }
      return
    }

    switch event {
      case let .created(_, response), let .joined(_, response), let .moved(_, response):
        mediaCoordinator.commitAutomaticMicrophoneChange(operation.automaticMicrophoneChange)
        if case .created = event, let mutation, case .create = mutation.intent,
           let roomID = response.grids.first(where: { $0.spaceID == operation.spaceID })?.rooms
           .first(where: { $0.avatars.contains(where: \.ownedByCurrentSession) })?.id
        {
          roomIdentityAliases[roomID] = mutation.roomID
        }
        applySnapshot(response.grids)
        if accessCurrent, intentCurrent, !wasCancelled, response.moved,
           let admission = admission(from: response.currentCall, operation: operation, grids: response.grids)
        {
          currentCall = response.currentCall
          localAdmission = admission
          reconcileAvatarStateOwnership()
          reconcileMediaDemand()
          response.grids.forEach(syncMicrophoneStateIfNeeded)
          if let credentials = response.credentials {
            await accept(credentials)
          }
          if let grid = grids[admission.spaceID] {
            await prepareConnectionIfNeeded(grid: grid)
          }
        } else {
          // Not in the room after all, and the reply may carry no grid to say so.
          if !wasCancelled, let mutation {
            rollbackMembershipMutation(mutation)
          }
          health.joinFailed(.refused)
          clearLocalAdmission()
        }
        if wasCancelled, accessCurrent, response.moved,
           let claim = admission(from: response.currentCall, operation: operation, grids: response.grids)
        {
          let call = response.currentCall ?? GridCurrentCall.with {
            $0.callID = claim.callID
            $0.membershipID = claim.membershipID
            $0.spaceID = claim.spaceID
            $0.roomID = claim.roomID
            $0.ownedByCurrentSession = true
          }
          submitCancelledClaimCleanup(call, accountToken: operation.accountToken)
        } else {
          await refreshHome()
        }
      case let .left(_, response):
        applySnapshot(response.grids)
        clearLocalAdmission()
        // The leave result is the newest self read. Without it the call just
        // left would show as paused here until the Home read below lands.
        if callTransferEnabled {
          currentCall = response.currentCall
        }
        await refreshHome()
      case let .failed(_, failure):
        health.joinFailed(failure.isUnknown ? .unreachable : .refused)
        if intentCurrent, let mutation {
          rollbackMembershipMutation(mutation)
        }
        // A failed leave or uncertain claim can restore display membership, but
        // never restore local permission/capture/admission.
        clearLocalAdmission()
        mediaCoordinator.restoreAutomaticMicrophoneChangeIfCurrent(operation.automaticMicrophoneChange)
        // You left while this claim was out: the room you were in before may still be yours.
        if wasCancelled, !failure.isUnknown, operation.kind.isClaim {
          resendLeave(after: operation)
          return
        }
        let revision = membershipMutationRevision
        await refreshHome()
        if accessCurrent {
          try? await reloadGrid(spaceID: operation.spaceID)
        }
        // Said after the reads, which clear older errors, unless a newer tap went out meanwhile.
        if !wasCancelled, !operation.isAutomatic, membershipMutationRevision == revision {
          lastError = failure.isUnknown ? Self.unreachableMessage : failure.message
        }
    }
    if pendingMembershipMutations.isEmpty {
      membershipRollbackBaseline.clear()
    }
  }

  /// Records a result the user has already moved past, without admitting
  /// media for it. The next claim is fenced on the membership it reports.
  private func settleSuperseded(_ event: GridMembershipSyncEvent) {
    switch event {
      case let .created(operation, response), let .joined(operation, response), let .moved(operation, response),
           let .left(operation, response):
        mediaCoordinator.commitAutomaticMicrophoneChange(operation.automaticMicrophoneChange)
        if callTransferEnabled {
          currentCall = response.currentCall
        }
        applySnapshot(response.grids)
      case let .failed(operation, _):
        mediaCoordinator.restoreAutomaticMicrophoneChangeIfCurrent(operation.automaticMicrophoneChange)
    }
  }

  private func submitCancelledClaimCleanup(_ call: GridCurrentCall, accountToken: AuthAccountMutationToken) {
    // The reply put you back in the room you already left.
    if let mutation = optimisticallyLeave(spaceID: call.spaceID) {
      pendingMembershipMutations[mutation.revision] = mutation
    } else {
      membershipMutationRevision &+= 1
    }
    membershipMutationInFlight = true
    submittedMembership = .leave(spaceID: call.spaceID)
    membershipSync.submit(GridMembershipOperation(
      kind: .leave(roomID: call.roomID),
      spaceID: call.spaceID,
      expectedMembershipID: call.membershipID,
      intentRevision: localIntentRevision,
      accountToken: accountToken,
      microphoneEnabled: false,
      automaticMicrophoneChange: nil,
      accessRevision: spaceAccessRevisions[call.spaceID, default: 0],
      revision: membershipMutationRevision,
      startedAt: Date()
    ))
  }

  /// A change got no answer, so it may or may not have landed. Nothing is undone:
  /// the newest wish stays on screen, later taps wait behind it, and it is sent
  /// again once Grid is reachable. Join, move and Leave are harmless to repeat; a
  /// repeated create finds the room it made while you are still alone in it.
  /// False gives up.
  private func resendAfterLostAnswer(
    operation: GridMembershipOperation,
    mutation: OptimisticMembershipMutation?,
    queued: QueuedMembership?,
    wasCancelled: Bool
  ) -> Bool {
    // An automatic resume is never repeated on its own; the user's Resume decides.
    guard !operation.isAutomatic || queued != nil || wasCancelled else { return false }
    // Leave and Cancel drop any held pick, so a held pick is always newer.
    let wish: GridMembershipIntent = if let queued {
      queued.intent.membershipIntent
    } else if wasCancelled {
      .leave
    } else {
      GridMembershipIntent(operation.kind, spaceID: operation.spaceID)
    }
    // A pick held behind the lost change has not gone out yet, so this loss isn't one of its sends.
    let sends = queued != nil ? 0 : unansweredSends?.wish == wish ? (unansweredSends?.count ?? 0) + 1 : 1
    guard sends < Self.unansweredSendLimit else {
      unansweredSends = nil
      log.warning("GRID_TRACE phase=membership_resend_exhausted sends=\(sends)")
      return false
    }
    unansweredSends = (wish, sends)
    membershipMutationInFlight = true
    queuedMembership = queued
    unanswered = GridUnansweredChange(wish: wish, operation: operation, displayRevision: mutation?.revision)
    if let mutation {
      pendingMembershipMutations[mutation.revision] = mutation
    }
    // A pick made after this change has not been tried yet.
    if queued == nil {
      health.joinRetried()
    }
    mediaCoordinator.restoreAutomaticMicrophoneChangeIfCurrent(operation.automaticMicrophoneChange)
    log.warning(
      "GRID_TRACE phase=membership_resend_scheduled wish=\(wish.logDescription) send=\(sends) realtime_ready=\(realtimeReady)"
    )
    // A later send gives a slow original change time to commit first.
    scheduleResend(after: .seconds(max(sends - 1, 0)))
    return true
  }

  private func scheduleResend(after delay: Duration = .zero) {
    resendTask?.cancel()
    resendTask = Task { [weak self] in
      if delay > .zero {
        try? await Task.sleep(for: delay)
      }
      guard !Task.isCancelled else { return }
      self?.resendNewestWish()
    }
  }

  /// Sends the user's newest wish again, in the same main-actor turn that takes
  /// the unanswered one off the screen, so it never flickers. Offline it waits;
  /// the connection coming back resumes it.
  private func resendNewestWish() {
    guard let change = unanswered, realtimeReady else { return }
    unanswered = nil
    resendTask = nil
    membershipMutationInFlight = false
    selfReadEpoch &+= 1
    let userLeft = cancelPendingMembershipClaim || change.wish == .leave
    cancelPendingMembershipClaim = false
    let display = change.displayRevision.flatMap { pendingMembershipMutations.removeValue(forKey: $0) }
    let revisionBefore = membershipMutationRevision
    if let lastTapAt, lastTapAt.duration(to: .now) > unansweredTapLifetime {
      // Too old to act on: a tap from minutes ago never moves or ends a call. Nothing goes
      // out, and what the server says shows, with no error.
      if let queued = queuedMembership {
        queuedMembership = nil
        if let revision = queued.displayRevision, let held = pendingMembershipMutations.removeValue(forKey: revision) {
          undoMembershipMutation(held)
        }
      }
      if let display, !userLeft { undoMembershipMutation(display) }
      health.joinFailed(.unreachable)
      log.warning("GRID_TRACE phase=membership_resend_expired wish=\(change.wish.logDescription)")
    } else if let queued = queuedMembership {
      // A tap made since is the newest wish: wherever the lost change put the call, it moves it.
      if let display { undoMembershipMutation(display) }
      queuedMembership = nil
      runQueuedMembership(queued)
    } else if userLeft {
      // You stay shown out the whole time.
      resendLeave(after: change.operation)
    } else {
      if let display { undoMembershipMutation(display) }
      log.info("GRID_TRACE phase=membership_resend wish=\(change.wish.logDescription)")
      switch change.wish {
        case let .join(roomID): claimRoom(roomID: roomID, announce: false)
        case let .create(spaceID): claimNewRoom(spaceID: spaceID, announce: false)
        case .move: moveCall(isResend: true)
        case .leave: break
      }
      if !membershipMutationInFlight || membershipMutationRevision == revisionBefore {
        // The wish could not go out again, e.g. its room is gone.
        health.joinFailed(.unavailable)
      }
    }
    if !membershipMutationInFlight || membershipMutationRevision == revisionBefore {
      // Nothing went out: what the server says is what shows. Its reads of your call were
      // set aside while the change was out, and the lost change may have landed, so ask again.
      unansweredSends = nil
      if pendingMembershipMutations.isEmpty {
        membershipRollbackBaseline.clear()
      }
      let spaceID = change.operation.spaceID
      let accessCurrent = change.operation.accessRevision == spaceAccessRevisions[spaceID, default: 0]
      Task { [weak self] in
        await self?.refreshHome()
        if accessCurrent {
          try? await self?.reloadGrid(spaceID: spaceID)
        }
      }
    }
  }

  /// You left while a change was out and its answer can't say which call this device
  /// holds: it was lost, or the change was refused. Only Leaves go out. The server ends a
  /// call only for this device, in that room, with that membership, so a Leave never
  /// touches a call your other device holds. A lost Leave goes again as it was; after a
  /// claim, the server says what this device holds now, and that is left.
  private func resendLeave(after operation: GridMembershipOperation) {
    guard let accountToken = try? auth.beginAccountMutation() else {
      clearLocalAdmission()
      return
    }
    membershipMutationRevision &+= 1
    membershipMutationInFlight = true
    cancelPendingMembershipClaim = true
    submittedMembership = .leave(spaceID: operation.spaceID)
    let leave = GridMembershipOperation(
      kind: operation.kind,
      spaceID: operation.spaceID,
      expectedMembershipID: operation.expectedMembershipID,
      intentRevision: localIntentRevision,
      accountToken: accountToken,
      microphoneEnabled: false,
      automaticMicrophoneChange: nil,
      accessRevision: spaceAccessRevisions[operation.spaceID, default: 0],
      revision: membershipMutationRevision,
      startedAt: Date()
    )
    if case .leave = operation.kind {
      log.info("GRID_TRACE phase=membership_resend wish=leave")
      membershipSync.submit(leave)
      return
    }
    log.info("GRID_TRACE phase=membership_resend wish=leave read=home")
    let api = api
    let deadline = membershipReplyDeadline
    leaveReadTask = Task { [weak self] in
      // A claim that was only slow commits first, so the read sees it.
      try? await Task.sleep(for: .seconds(1))
      guard !Task.isCancelled else { return }
      let home: GridHomeResult
      do {
        home = try await gridWithinDeadline(deadline) { try await api.home(accountToken: accountToken) }
      } catch {
        guard !Task.isCancelled else { return }
        // No answer to the read either: counted as one more lost send.
        await self?.handle(.failed(leave, .unknown(Self.unreachableMessage)))
        return
      }
      guard !Task.isCancelled else { return }
      self?.leaveHeldCall(home.currentCall, as: leave)
    }
  }

  private func leaveHeldCall(_ call: GridCurrentCall?, as leave: GridMembershipOperation) {
    // Only logout or another account ends this Leave; a tap made meanwhile is queued and runs below.
    guard leave.revision > retiredMembershipRevision,
          (try? auth.validateAccountMutation(leave.accountToken)) != nil
    else { return }
    leaveReadTask = nil
    if let call, call.ownedByCurrentSession, queuedMembership == nil {
      membershipSync.submit(GridMembershipOperation(
        kind: .leave(roomID: call.roomID),
        spaceID: call.spaceID,
        expectedMembershipID: call.membershipID,
        intentRevision: leave.intentRevision,
        accountToken: leave.accountToken,
        microphoneEnabled: false,
        automaticMicrophoneChange: nil,
        accessRevision: spaceAccessRevisions[call.spaceID, default: 0],
        revision: leave.revision,
        startedAt: Date()
      ))
      return
    }
    membershipMutationInFlight = false
    cancelPendingMembershipClaim = false
    unansweredSends = nil
    if let queued = queuedMembership {
      // A room picked since is the newest wish.
      queuedMembership = nil
      runQueuedMembership(queued)
    } else {
      // This device holds no call: nothing to leave.
      Task { [weak self] in await self?.refreshHome() }
    }
    if !membershipMutationInFlight, pendingMembershipMutations.isEmpty {
      membershipRollbackBaseline.clear()
    }
  }

  private func cancelResend() {
    resendTask?.cancel()
    resendTask = nil
    leaveReadTask?.cancel()
    leaveReadTask = nil
    unanswered = nil
    unansweredSends = nil
  }

  private static let unreachableMessage = "Grid isn't answering. Check your connection and try again."

  func handle(_ event: GridEvent) async {
    switch event.event {
      case let .changed(changed):
        selfReadEpoch &+= 1
        if let target = aloneAutoMuteTarget,
           changed.spaceIds.contains(target.spaceID)
           || (changed.hasRoomID && changed.roomID == target.roomID)
        {
          cancelAloneAutoMute()
        }
        log.debug(
          "GRID_TRACE phase=changed_event_received spaces=\(changed.spaceIds.map { String($0) }.joined(separator: ",")) room=\(changed.hasRoomID ? String(changed.roomID) : "none")"
        )
        for spaceID in changed.spaceIds {
          if enabledSpaceIDs.contains(spaceID) {
            try? await reloadGrid(spaceID: spaceID)
          } else {
            // A Grid-changed event is also the cross-session enablement signal.
            // Refresh settings when this process still believes Grid is disabled.
            await load(spaceID: spaceID)
          }
        }
        await refreshHome()
      case let .connectionReady(ready):
        guard ready.hasCredentials else { return }
        log.debug(
          "GRID_TRACE phase=ready_event_received room=\(ready.credentials.connection.roomID) generation=\(ready.credentials.connection.generation)"
        )
        await accept(ready.credentials)
      case let .avatarStateChanged(changed):
        log.debug(
          "GRID_TRACE phase=avatar_state_event_received room=\(changed.roomID) user=\(changed.userID) microphone=\(changed.microphoneEnabled) revision=\(changed.microphoneRevision)"
        )
        applyRemoteAvatarMicrophoneState(
          spaceID: changed.spaceID,
          roomID: changed.roomID,
          userID: changed.userID,
          enabled: changed.microphoneEnabled,
          membershipID: changed.membershipID,
          revision: changed.microphoneRevision
        )
      case let .accessRevoked(revoked):
        selfReadEpoch &+= 1
        clearLocalGrid(spaceID: revoked.spaceID, reason: "server_revoked")
      case nil:
        break
    }
  }

  private func clearLocalGrid(spaceID: Int64, reason: String) {
    if acceptedOwnedRoom?.spaceID == spaceID {
      acceptedOwnedRoom = nil
    }
    if currentCall?.spaceID == spaceID {
      currentCall = nil
    }
    if localAdmission?.spaceID == spaceID {
      clearLocalAdmission()
    }
    let hadMediaDemand = currentMediaTarget()?.spaceID == spaceID
    spaceAccessRevisions[spaceID, default: 0] &+= 1
    homeLoadRevision &+= 1
    pendingMembershipMutations = pendingMembershipMutations.filter { _, mutation in
      mutation.spaceID != spaceID
    }
    membershipRollbackBaseline.remove(spaceID: spaceID)
    if pendingMembershipMutations.isEmpty {
      membershipRollbackBaseline.clear()
    }
    roomMutationRevisions = roomMutationRevisions.filter { key, _ in
      grids[spaceID]?.rooms.contains(where: { $0.id == key.roomID }) != true
    }
    pendingRoomMutations = pendingRoomMutations.filter { _, mutation in
      mutation.change.spaceID != spaceID
    }
    grids.removeValue(forKey: spaceID)
    enabledSpaceIDs.remove(spaceID)
    homeSpaces.removeAll { $0.spaceID == spaceID }
    pendingReloadSpaceIDs.remove(spaceID)
    pendingConnectionSpaceIDs.remove(spaceID)
    failedLoadSpaceIDs.remove(spaceID)
    reconcileAvatarStateOwnership()

    if hadMediaDemand {
      pendingCredentialTarget = nil
      resetCredentialRetry()
      mediaCoordinator.clearCredentials()
    }
    reconcileMediaDemand()
    log.info("GRID_TRACE phase=local_grid_cleared space=\(spaceID) reason=\(reason)")
    PerformanceTrace.breadcrumb(
      "Local Grid access cleared",
      category: "Grid.Access",
      level: .info,
      data: ["space_id": spaceID, "reason": reason]
    )
  }

  private func prepareConnectionIfNeeded(grid: InlineProtocol.Grid) async {
    guard let target = currentMediaTarget(), target.spaceID == grid.spaceID,
          let room = grid.rooms.first(where: { $0.id == target.roomID }),
          let admission = localAdmission
    else {
      reconcileMediaDemand()
      return
    }
    reconcileMediaDemand()
    // While connected, keep this generation's token fresh: a rebuild needs one,
    // and the client may not be able to reach the server then (an iPhone in
    // the background suspends realtime as soon as media drops). The presence
    // heartbeat calls this every 30 s, so a refresh lands well before expiry.
    if mediaCoordinator.isConnected(to: target) {
      guard !mediaCoordinator.hasUsableCredentials(
        for: target,
        minimumRemaining: Self.connectedCredentialRefreshMargin
      ) else {
        resetCredentialRetry()
        return
      }
    } else if mediaCoordinator.hasUsableCredentials(for: target) {
      resetCredentialRetry()
      return
    } else {
      mediaCoordinator.invalidateCredentials(for: target)
    }
    guard pendingCredentialTarget != target else { return }

    pendingCredentialTarget = target
    defer {
      if pendingCredentialTarget == target {
        pendingCredentialTarget = nil
      }
    }
    let startedAt = Date()
    log.debug(
      "GRID_ENGINE phase=credentials_fetch_start room=\(room.id) generation=\(room.connection.generation)"
    )
    do {
      // Without a deadline, one lost reply would keep this room from ever asking again.
      let connection = try await gridWithinDeadline(Self.credentialFetchDeadline) { [api] in
        try await api.prepareConnection(
          roomID: room.id,
          generation: room.connection.generation,
          expectedMembershipID: target.membershipID,
          accountToken: admission.accountToken
        )
      }
      guard let connection else {
        log.debug(
          "GRID_ENGINE phase=credentials_fetch_unavailable room=\(room.id) generation=\(room.connection.generation) elapsed_ms=\(Self.elapsedMilliseconds(since: startedAt))"
        )
        scheduleCredentialRetry(for: target)
        return
      }
      log.debug(
        "GRID_ENGINE phase=credentials_fetch_done room=\(room.id) generation=\(room.connection.generation) elapsed_ms=\(Self.elapsedMilliseconds(since: startedAt))"
      )
      await accept(connection)
    } catch {
      guard currentMediaTarget() == target,
            (try? auth.validateAccountMutation(admission.accountToken)) != nil
      else { return }
      // Retried below with backoff, so only a try that keeps failing is worth a report.
      let message = "GRID_ENGINE phase=credentials_fetch_failed room=\(room.id) generation=\(room.connection.generation)"
      if credentialRetryAttempt == 3 {
        // Unlike one lost reply, no answer three times in a row is not a hiccup.
        log.error(message, error: error is GridMembershipDeadlineExceeded ? GridCredentialsUnanswered() : error)
      } else {
        log.warning(message)
      }
      scheduleCredentialRetry(for: target)
    }
  }

  private func accept(_ credentials: GridConnectionCredentials) async {
    guard let serverURL = URL(string: credentials.serverURL),
          let target = currentMediaTarget(),
          let admission = localAdmission,
          GridCredentialBinding.accepts(
            credentials: credentials, target: target,
            userID: admission.accountToken.userID,
            callTransferEnabled: callTransferEnabled
          )
    else {
      log.debug(
        "GRID_ENGINE phase=credentials_ignored_stale room=\(credentials.connection.roomID) generation=\(credentials.connection.generation)"
      )
      return
    }
    let accepted = mediaCoordinator.accept(InlineRTCCredentials(
      target: target.rtcSessionID,
      serverURL: serverURL,
      participantIdentity: credentials.participantIdentity,
      token: credentials.token,
      expiresAt: Self.localExpiry(of: credentials.expiresAt, receivedAt: Date())
    ))
    guard accepted else { return }
    resetCredentialRetry()
    log.debug(
      "GRID_ENGINE phase=credentials_accepted room=\(target.roomID) generation=\(target.generation)"
    )
  }

  private func scheduleCredentialRetry(for target: GridMediaTarget) {
    guard currentMediaTarget() == target,
          credentialRetryTask == nil
    else { return }
    if credentialRetryTarget != target {
      credentialRetryTarget = target
      credentialRetryAttempt = 0
    }
    credentialRetryAttempt &+= 1
    let attempt = credentialRetryAttempt
    let delay = Self.credentialRetryDelay(attempt: attempt)
    log.debug(
      "GRID_ENGINE phase=credentials_retry_scheduled room=\(target.roomID) generation=\(target.generation) attempt=\(attempt) delay_s=\(delay)"
    )
    credentialRetryTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(delay))
      guard !Task.isCancelled else { return }
      await self?.credentialRetryFired(target: target, attempt: attempt)
    }
  }

  private func credentialRetryFired(target: GridMediaTarget, attempt: Int) async {
    guard credentialRetryTarget == target,
          credentialRetryAttempt == attempt
    else { return }
    credentialRetryTask = nil
    guard currentMediaTarget() == target,
          let grid = grids[target.spaceID]
    else {
      resetCredentialRetry()
      return
    }
    await prepareConnectionIfNeeded(grid: grid)
  }

  private func resetCredentialRetry() {
    credentialRetryTask?.cancel()
    credentialRetryTask = nil
    credentialRetryTarget = nil
    credentialRetryAttempt = 0
  }

  private func refreshOwnedPresence() async {
    guard let admission = localAdmission else { return }
    try? await reloadGrid(spaceID: admission.spaceID, renewingMembershipID: admission.membershipID)
  }

  private func syncMicrophoneStateIfNeeded(grid: InlineProtocol.Grid) {
    guard let admission = localAdmission, admission.spaceID == grid.spaceID, grid.hasCurrentRoomID,
          let room = grid.rooms.first(where: { $0.id == grid.currentRoomID }),
          let avatar = room.avatars.first(where: \.ownedByCurrentSession),
          avatar.membershipID == admission.membershipID
    else { return }
    let microphoneEnabled = mediaCoordinator.isMicrophoneEnabled
    guard avatar.microphoneEnabled != microphoneEnabled else { return }
    applyAvatarMicrophoneState(
      spaceID: grid.spaceID,
      roomID: room.id,
      userID: nil,
      enabled: microphoneEnabled
    )
    avatarStateSync.submitMicrophoneState(roomID: room.id, enabled: microphoneEnabled)
  }

  private func applyAvatarMicrophoneState(
    spaceID: Int64,
    roomID: Int64,
    userID: Int64?,
    enabled: Bool,
    revision: Int32? = nil
  ) {
    guard var grid = grids[spaceID],
          let roomIndex = grid.rooms.firstIndex(where: { $0.id == roomID }),
          let avatarIndex = grid.rooms[roomIndex].avatars.firstIndex(where: { avatar in
            if let userID {
              return avatar.user.id == userID
            }
            return avatar.ownedByCurrentSession
          })
    else { return }
    grid.rooms[roomIndex].avatars[avatarIndex].microphoneEnabled = enabled
    if let revision {
      grid.rooms[roomIndex].avatars[avatarIndex].microphoneRevision = revision
    }
    grids[spaceID] = grid
  }

  /// Inline's local microphone intent remains authoritative for the avatar
  /// owned by this process. A delayed echo from an earlier rapid toggle must
  /// not repaint that avatar with stale server state; other avatars always use
  /// the transient state sent by their owning session.
  private func applyRemoteAvatarMicrophoneState(
    spaceID: Int64,
    roomID: Int64,
    userID: Int64,
    enabled: Bool,
    membershipID: String,
    revision: Int32
  ) {
    guard let grid = grids[spaceID],
          let room = grid.rooms.first(where: { $0.id == roomID }),
          let avatar = room.avatars.first(where: { $0.user.id == userID }),
          avatar.membershipID == membershipID,
          revision >= avatar.microphoneRevision
    else { return }
    applyAvatarMicrophoneState(
      spaceID: spaceID,
      roomID: roomID,
      userID: userID,
      enabled: avatar.ownedByCurrentSession ? mediaCoordinator.isMicrophoneEnabled : enabled,
      revision: revision
    )
  }

  private func handleConnectionState(_ state: RealtimeConnectionState) async {
    let previousState = lastRealtimeConnectionState
    lastRealtimeConnectionState = state
    switch state {
      case .connecting:
        // Inline realtime and LiveKit have independent transports. Keep media
        // alive while the app server reconnects; LiveKit handles its own recovery.
        break
      case .connected, .updating:
        if previousState == nil || previousState == .connecting {
          if unanswered != nil {
            scheduleResend()
          }
          selfReadEpoch &+= 1
          networkRefreshRevision &+= 1
          avatarStateSync.retryLatestFailure()
          mediaCoordinator.networkBecameAvailable()
          await refreshHome()
          await retryPendingConnectionLoads()
          await refreshOwnedPresence()
        }
    }
  }

  private var realtimeReady: Bool {
    switch lastRealtimeConnectionState {
      case .connected, .updating:
        true
      case .connecting, nil:
        false
    }
  }

  private func handleNetworkPath(_ snapshot: GridNetworkPathSnapshot) async {
    let previousSnapshot = lastNetworkPathSnapshot
    lastNetworkPathSnapshot = snapshot
    networkAvailable = snapshot.available
    log.debug(
      "GRID_TRACE phase=network_path_changed available=\(snapshot.available) interface=\(snapshot.interfaceDescription) constrained=\(snapshot.constrained) expensive=\(snapshot.expensive)"
    )
    if previousSnapshot == nil {
      return
    }
    if snapshot.available {
      if unanswered != nil {
        scheduleResend()
      }
      networkRefreshRevision &+= 1
      avatarStateSync.retryLatestFailure()
      mediaCoordinator.networkBecameAvailable()
      await refreshHome()
      await retryPendingConnectionLoads()
      await refreshOwnedPresence()
    }
  }

  private func retryPendingConnectionLoads() async {
    let deferredSpaceIDs = pendingConnectionSpaceIDs.sorted()
    pendingConnectionSpaceIDs.removeAll()
    for spaceID in deferredSpaceIDs {
      await load(spaceID: spaceID)
    }
  }

  public func applicationDidWake() async {
    avatarStateSync.retryLatestFailure()
    mediaCoordinator.applicationDidWake()
    await refreshHome()
    await refreshOwnedPresence()
  }

  private func reconcileAvatarStateOwnership() {
    guard let admission = localAdmission else {
      avatarStateSync.setOwnedRoom(nil)
      return
    }
    avatarStateSync.setOwnedRoom(
      admission.roomID,
      membershipID: admission.membershipID,
      accountToken: admission.accountToken
    )
  }

  /// The room this device is in on its own authority, with or without a
  /// media room (alone has none).
  private func currentAdmittedRoom() -> (admission: GridLocalAdmission, room: GridRoom)? {
    guard let admission = localAdmission,
          (try? auth.validateAccountMutation(admission.accountToken)) != nil,
          acceptedOwnedRoom?.spaceID == admission.spaceID,
          acceptedOwnedRoom?.roomID == admission.roomID,
          acceptedOwnedRoom?.membershipID == admission.membershipID,
          let grid = grids[admission.spaceID], grid.enabled,
          let room = grid.rooms.first(where: { $0.id == admission.roomID }),
          room.avatars.contains(where: { $0.ownedByCurrentSession && $0.membershipID == admission.membershipID })
    else { return nil }
    if callTransferEnabled {
      guard let call = currentCall, call.ownedByCurrentSession,
            call.callID == admission.callID, call.membershipID == admission.membershipID
      else { return nil }
    }
    return (admission, room)
  }

  private func currentMediaTarget() -> GridMediaTarget? {
    guard let admitted = currentAdmittedRoom(), admitted.room.hasConnection else { return nil }
    let admission = admitted.admission
    let room = admitted.room
    return GridMediaTarget(
      callID: admission.callID,
      membershipID: admission.membershipID,
      spaceID: admission.spaceID,
      roomID: admission.roomID,
      generation: room.connection.generation
    )
  }

  private func isOwnedUser(_ userID: Int64) -> Bool {
    grids.values.lazy
      .flatMap(\.rooms)
      .flatMap(\.avatars)
      .contains { $0.ownedByCurrentSession && $0.user.id == userID }
  }

  private static func liveKitIdentityPrefix(userID: Int64) -> String {
    "inline-grid-user-\(userID)"
  }

  private static func identity(_ identity: String, matchesUserID userID: Int64) -> Bool {
    let prefix = liveKitIdentityPrefix(userID: userID)
    return identity == prefix || identity.hasPrefix("\(prefix)-")
  }

  private func participantIdentities(for avatar: GridAvatar) -> Set<String> {
    if !avatar.membershipID.isEmpty {
      return [
        "\(Self.liveKitIdentityPrefix(userID: avatar.user.id))-\(avatar.membershipID)",
      ]
    }
    return Set(
      media.connectedParticipantIdentities.filter {
        Self.identity($0, matchesUserID: avatar.user.id)
      }
    )
  }

  private func screenShareParticipantIdentity(for avatar: GridAvatar) -> String? {
    let identities = participantIdentities(for: avatar)
    if let identity = identities.sorted().first(where: {
      media.participantScreenShareIntents[$0] == true
    }) {
      return identity
    }
    if let identity = screenShares(avatar: avatar).first?.participantIdentity {
      return identity
    }
    return identities.sorted().first
  }

  private func openScreenShare(
    user: InlineProtocol.User,
    participantIdentity: String
  ) {
    if let share = screenShares(participantIdentity: participantIdentity).first {
      platformEffects.openScreenShare?(user, share, self)
      return
    }
    guard isScreenShareIntended(participantIdentity: participantIdentity) else { return }

    pendingScreenShareOpenTasks.removeValue(forKey: participantIdentity)?.task.cancel()
    let requestID = UUID()
    let task = Task { [weak self] in
      for _ in 0 ..< 80 {
        guard !Task.isCancelled, let self else { return }
        if let share = screenShares(participantIdentity: participantIdentity).first {
          finishPendingScreenShareOpen(
            requestID: requestID,
            participantIdentity: participantIdentity
          )
          platformEffects.openScreenShare?(user, share, self)
          return
        }
        guard isScreenShareIntended(participantIdentity: participantIdentity) else {
          finishPendingScreenShareOpen(
            requestID: requestID,
            participantIdentity: participantIdentity
          )
          return
        }
        try? await Task.sleep(for: .milliseconds(100))
      }
      guard !Task.isCancelled, let self else { return }
      finishPendingScreenShareOpen(
        requestID: requestID,
        participantIdentity: participantIdentity
      )
      if isScreenShareIntended(participantIdentity: participantIdentity) {
        platformEffects.showError?("The shared screen hasn’t arrived yet")
      }
    }
    pendingScreenShareOpenTasks[participantIdentity] = GridPendingScreenShareOpen(
      id: requestID,
      task: task
    )
  }

  private func finishPendingScreenShareOpen(
    requestID: UUID,
    participantIdentity: String
  ) {
    guard pendingScreenShareOpenTasks[participantIdentity]?.id == requestID else { return }
    pendingScreenShareOpenTasks[participantIdentity] = nil
  }

  public func setInputSelection(_ selection: AudioInputSelection) {
    mediaCoordinator.setInput(selection)
  }

  public func setOutputSelection(_ selection: AudioOutputSelection) {
    mediaCoordinator.setOutput(selection)
  }

  public func setOutputVolume(_ volume: Float) {
    mediaCoordinator.setOutputVolume(volume)
  }

  public func refreshInputDevices() {
    mediaCoordinator.refreshInputDevices()
  }

  public func refreshOutputDevices() {
    mediaCoordinator.refreshOutputDevices()
  }

  public func retryAudio() {
    mediaCoordinator.retryAudio()
  }

  private static func elapsedMilliseconds(since date: Date) -> Int {
    Int(Date().timeIntervalSince(date) * 1_000)
  }

  private static let credentialFetchDeadline: Duration = .seconds(20)

  /// The server's expiry, believed only as far as a token just issued can live. On a device whose
  /// clock is wrong, a new token would otherwise look expired and be fetched again forever, or look
  /// valid long after the server stopped accepting it.
  static func localExpiry(of serverExpiry: Int64, receivedAt now: Date) -> Date {
    let claimed = Date(timeIntervalSince1970: TimeInterval(serverExpiry))
    return min(max(claimed, now.addingTimeInterval(60)), now.addingTimeInterval(300))
  }

  private static func credentialRetryDelay(attempt: Int) -> Int {
    switch attempt {
      case 1: 1
      case 2: 2
      case 3: 4
      case 4: 8
      case 5: 15
      default: 30
    }
  }

  private func operationRoomID(_ operation: GridMembershipOperation) -> Int64? {
    switch operation.kind {
      case .create: nil
      case let .join(roomID), let .leave(roomID), let .move(_, roomID): roomID
    }
  }

  private func applyPendingMembershipIntent() {
    // You left while a change was still at the server. A read that sees it
    // land must not bring you back, whether its answer is late or lost.
    if cancelPendingMembershipClaim || unanswered?.wish == .leave,
       case .leave = submittedMembership
    {
      for spaceID in Array(grids.keys) {
        guard let change = GridOptimisticState.leaving(spaceID: spaceID, in: grids) else { continue }
        grids.merge(change.nextGrids) { _, next in next }
      }
      return
    }
    guard let mutation = pendingMembershipMutations[membershipMutationRevision],
          grids[mutation.spaceID] != nil
    else { return }

    let change: GridOptimisticState.MembershipChange? = switch mutation.intent {
      case let .join(fallbackAvatar, joinedAt):
        GridOptimisticState.joining(
          roomID: mutation.roomID,
          in: grids,
          avatar: fallbackAvatar,
          microphoneEnabled: mediaCoordinator.isMicrophoneEnabled,
          joinedAt: joinedAt
        )
      case let .create(fallbackAvatar, joinedAt):
        GridOptimisticState.creating(
          placeholderRoomID: mutation.roomID,
          spaceID: mutation.spaceID,
          in: grids,
          avatar: fallbackAvatar,
          microphoneEnabled: mediaCoordinator.isMicrophoneEnabled,
          joinedAt: joinedAt
        )
      case .leave:
        GridOptimisticState.leaving(spaceID: mutation.spaceID, in: grids)
    }
    guard let change else { return }
    for (spaceID, grid) in change.nextGrids {
      grids[spaceID] = grid
    }
  }

  private func beginSelfRead() -> GridSelfReadFence? {
    guard let token = try? auth.beginAccountMutation() else { return nil }
    selfReadSequence &+= 1
    return GridSelfReadFence(epoch: selfReadEpoch, sequence: selfReadSequence, accountToken: token)
  }

  private func isCurrent(_ read: GridSelfReadFence) -> Bool {
    read.epoch == selfReadEpoch && isSameAccount(read)
  }

  private func isSameAccount(_ read: GridSelfReadFence) -> Bool {
    (try? auth.validateAccountMutation(read.accountToken)) != nil
  }

  private func applySelfRead(_ call: GridCurrentCall?, capability: Bool, fence: GridSelfReadFence) {
    guard isCurrent(fence), !membershipMutationInFlight,
          fence.sequence >= lastAcceptedSelfReadSequence else { return }
    lastAcceptedSelfReadSequence = fence.sequence
    callTransferEnabled = capability
    currentCall = call
    #if os(iOS)
    if !capability {
      clearLocalAdmission()
    }
    #endif
    reconcileLocalAdmission()
    reconcileAvatarStateOwnership()
    reconcileMediaDemand()
    resumeAfterRestartIfNeeded()
  }

  /// After a normal restart the server still lists this session in its call.
  /// Resume it so a restart never pushes the user out of the room.
  private func resumeAfterRestartIfNeeded() {
    guard mayResumeAfterRestart, callTransferEnabled,
          let call = currentCall, call.ownedByCurrentSession, !call.callID.isEmpty,
          localAdmission == nil, !membershipMutationInFlight,
          platformEffects.isApplicationActive?() ?? true
    else { return }
    mayResumeAfterRestart = false
    log.debug("GRID_TRACE phase=resume_after_restart")
    moveCall(isAutomatic: true, entry: .resume)
    reportTapThatDidNotStart(.resume)
  }

  private func admission(
    from call: GridCurrentCall?,
    operation: GridMembershipOperation,
    grids snapshots: [InlineProtocol.Grid]
  ) -> GridLocalAdmission? {
    if let call, GridCallClaimAdmission.accepts(
      committedCall: call, newestGrid: grids[call.spaceID], acceptedAuthority: acceptedOwnedRoom
    ) {
      return GridLocalAdmission(
        callID: call.callID, membershipID: call.membershipID,
        spaceID: call.spaceID, roomID: call.roomID, accountToken: operation.accountToken
      )
    }
    #if os(macOS)
    // Legacy OFF mode remains usable by explicit Create/Join only. Browsing
    // never creates an admission even if its auth session is still the owner.
    if !callTransferEnabled {
      for grid in snapshots where grid.hasCurrentRoomID {
        if let room = grid.rooms.first(where: { $0.id == grid.currentRoomID }),
           let avatar = room.avatars.first(where: \.ownedByCurrentSession),
           !avatar.membershipID.isEmpty,
           acceptedOwnedRoom?.spaceID == grid.spaceID,
           acceptedOwnedRoom?.roomID == room.id,
           acceptedOwnedRoom?.membershipID == avatar.membershipID,
           self.grids[grid.spaceID]?.rooms.first(where: { $0.id == room.id })?.avatars.contains(where: {
             $0.ownedByCurrentSession && $0.membershipID == avatar.membershipID
           }) == true
        {
          return GridLocalAdmission(
            callID: "", membershipID: avatar.membershipID,
            spaceID: grid.spaceID, roomID: room.id, accountToken: operation.accountToken
          )
        }
      }
    }
    #endif
    return nil
  }

  private func reconcileLocalAdmission() {
    guard let admission = localAdmission else { return }
    let avatarMatches = grids[admission.spaceID]?.rooms.first(where: { $0.id == admission.roomID })?.avatars
      .contains(where: {
        $0.ownedByCurrentSession && $0.membershipID == admission.membershipID
      }) == true
    let callMatches = !callTransferEnabled || (currentCall?.ownedByCurrentSession == true
      && currentCall?.callID == admission.callID && currentCall?.membershipID == admission.membershipID)
    let authorityMatches = acceptedOwnedRoom?.spaceID == admission.spaceID
      && acceptedOwnedRoom?.roomID == admission.roomID
      && acceptedOwnedRoom?.membershipID == admission.membershipID
    if !avatarMatches || !callMatches || !authorityMatches
      || (try? auth.validateAccountMutation(admission.accountToken)) == nil
    {
      clearLocalAdmission()
    }
  }

  private func clearLocalAdmission() {
    publishMediaRetention(false)
    localAdmission = nil
    pendingCredentialTarget = nil
    resetCredentialRetry()
    avatarStateSync.setOwnedRoom(nil)
    mediaCoordinator.clearCredentials()
    mediaCoordinator.setTarget(nil)
    mediaCoordinator.setInRoom(false)
    health.steppedOut()
    resetScreenSharePresentationEdges()
  }

  /// Reads the current state instead of trusting an event to arrive: losing one would let iOS
  /// suspend the app in the middle of a background call.
  private func reconcileMediaRetention() {
    publishMediaRetention(mediaCoordinator.isAudioEligible && hasLocalAdmission)
  }

  private func publishMediaRetention(_ eligible: Bool) {
    guard eligible != lastRetainedMediaEligible,
          let accountToken = localAdmission?.accountToken ?? (try? auth.beginAccountMutation())
    else { return }
    lastRetainedMediaEligible = eligible
    pendingRetention = (eligible, accountToken)
    guard retentionTask == nil else { return }
    retentionTask = Task { [weak self] in
      guard let self else { return }
      while !Task.isCancelled, let next = pendingRetention {
        pendingRetention = nil
        await realtime.setGridMediaRetention(eligible: next.eligible, accountToken: next.accountToken)
      }
      retentionTask = nil
    }
  }
}

private struct OptimisticRoomMutationKey: Hashable {
  let roomID: Int64
  let field: GridOptimisticState.RoomField
}

private struct GridAloneAutoMuteTarget: Equatable {
  let spaceID: Int64
  let roomID: Int64
  let userID: Int64
}

private struct GridScreenShareAloneTarget: Equatable {
  let mediaTarget: GridMediaTarget
  let episodeID: UInt64
  let publicationIDs: Set<String>
}

private struct GridScreenShareNotice {
  let target: GridMediaTarget
  let user: InlineProtocol.User
  let participantIdentity: String
}

private struct GridPendingScreenShareOpen {
  let id: UUID
  let task: Task<Void, Never>
}

private struct OptimisticRoomMutation {
  let key: OptimisticRoomMutationKey
  let revision: Int
  let accessRevision: Int
  let change: GridOptimisticState.RoomChange
}

private struct OptimisticMembershipMutation {
  enum Intent {
    case join(fallbackAvatar: GridAvatar?, joinedAt: Int64)
    /// `roomID` is the stand-in's negative id.
    case create(fallbackAvatar: GridAvatar?, joinedAt: Int64)
    case leave
  }

  let roomID: Int64
  let spaceID: Int64
  let revision: Int
  let previousGrids: [Int64: InlineProtocol.Grid]
  let intent: Intent
}

private struct GridCredentialsUnanswered: Error, PrivacySafeErrorCategoryProviding {
  var privacySafeErrorCategory: String { "grid:credentials_unanswered" }
}

private struct QueuedMembership {
  enum Intent: Equatable {
    case create(spaceID: Int64)
    case join(roomID: Int64)
    case move

    var membershipIntent: GridMembershipIntent {
      switch self {
        case let .create(spaceID): .create(spaceID: spaceID)
        case let .join(roomID): .join(roomID: roomID)
        case .move: .move
      }
    }

    var healthEntry: GridHealth.Entry {
      switch self {
        case .create: .create
        case .join: .join
        case .move: .move
      }
    }
  }

  let intent: Intent
  /// The optimistic join shown while the pick waits, if any.
  let displayRevision: Int?
}

/// The user's newest wish for their call.
private enum GridMembershipIntent: Equatable {
  case join(roomID: Int64)
  case create(spaceID: Int64)
  case move
  case leave

  init(_ kind: GridMembershipOperation.Kind, spaceID: Int64) {
    self = switch kind {
      case let .join(roomID): .join(roomID: roomID)
      case .create: .create(spaceID: spaceID)
      case .move: .move
      case .leave: .leave
    }
  }

  var logDescription: String {
    switch self {
      case let .join(roomID): "join:\(roomID)"
      case let .create(spaceID): "create:\(spaceID)"
      case .move: "move"
      case .leave: "leave"
    }
  }
}

/// A change that got no answer, waiting to be sent again as the user's newest wish.
private struct GridUnansweredChange {
  let wish: GridMembershipIntent
  /// The change that got no answer.
  let operation: GridMembershipOperation
  /// The optimistic display of the change that got no answer.
  let displayRevision: Int?
}

private extension GridMembershipSyncEvent {
  var isFailure: Bool {
    if case .failed = self { true } else { false }
  }
}

private struct GridLocalAdmission {
  let callID: String
  let membershipID: String
  let spaceID: Int64
  let roomID: Int64
  let accountToken: AuthAccountMutationToken
}

private struct GridSelfReadFence {
  let epoch: Int
  let sequence: Int
  let accountToken: AuthAccountMutationToken
}
