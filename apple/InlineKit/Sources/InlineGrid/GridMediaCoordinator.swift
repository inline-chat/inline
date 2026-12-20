import Foundation
import InlineKit
import InlineRTC

enum GridMediaCoordinatorEvent: Sendable {
  case credentialsNeeded(GridMediaTarget)
  case screenShareContextChanged
  /// The microphone's effective state changed without a user toggle (a
  /// safety pause, its resume, or lost permission); sync it to the room.
  case microphoneEffectiveStateChanged
  case audioEligibilityChanged(Bool)
}

struct GridAutomaticMicrophoneChange: Equatable, Sendable {
  let revision: Int
  let previousEnabled: Bool
  let appliedEnabled: Bool
}

/// Main-actor bridge between room product state and the process-wide media
/// engine. This owns media intent, preference persistence, credentials, and
/// snapshot projection; `GridRoomService` never reaches into audio or RTC.
@MainActor
final class GridMediaCoordinator {
  let presentation: GridMediaPresentation

  private var platformEffects = GridPlatformEffects()
  private let engine: InlineRTCSession
  private let health: GridHealth
  private let presentationController: GridMediaPresentationController
  private let inputPreferences: AudioInputPreferenceStore
  private let outputPreferences: AudioOutputPreferenceStore
  private let defaults: UserDefaults
  private var microphoneEnabled: Bool
  private var microphoneCapturePrepared = false
  /// iOS treats a room like a phone call: while this device is in one, the
  /// audio session and microphone run even alone, so someone who joins later
  /// is heard after the app has gone to the background. The Mac keeps idle
  /// presence without audio.
  private let holdsAudioWhileInRoom: Bool
  private var localAudioHeld = false
  private var lastSafetyPauseRevision: UInt64 = 0
  /// iOS: audio is paused for safety (route lost, interruption). Capture stops
  /// and the room sees the user muted, but their microphone choice is kept
  /// and returns when they resume audio. Nothing reopens it on its own.
  private var microphoneSafetyPaused = false
  private var lastAudioEligibility = false
  private var microphoneIntentRevision = 0
  private var activeAutomaticMicrophoneChange: GridAutomaticMicrophoneChange?
  /// Intent revision of an unsaved Mute When Alone that may lift on arrival.
  private var aloneMuteRevision: Int?
  private var autoUnmuteOnJoin: Bool
  private var autoMuteWhenAlone: Bool
  private var inputSelection: AudioInputSelection
  private var outputSelection: AudioOutputSelection
  private var outputVolume: Float = 1
  private var screenCaptureSource: InlineRTCScreenCaptureSource?
  private var screenShareQualityProfile: InlineRTCScreenShareQualityProfile
  private var screenCaptureSourceRefresh: GridScreenCaptureSourceRefresh?
  private var target: GridMediaTarget?
  private var connectedTarget: GridMediaTarget?
  private var credentials: InlineRTCCredentials?
  private var lastDemand: InlineRTCDemand?
  private var playedConnectionSoundKeys = Set<String>()
  private var engineTask: Task<Void, Never>?
  private var subscribers: [UUID: AsyncStream<GridMediaCoordinatorEvent>.Continuation] = [:]

  private static let microphoneEnabledKey = "grid.microphoneEnabled"
  private static let autoUnmuteOnJoinKey = "grid.autoUnmuteOnJoin"
  /// Mute When Alone is strictly opt-in. It moved to a new key when it became
  /// temporary, so a choice made under the old saved, one-way mute (on
  /// purpose or not) starts off again.
  private static let autoMuteWhenAloneKey = "grid.muteWhenAlone"
  private static let retiredAutoMuteWhenAloneKey = "grid.autoMuteWhenAlone"
  private static let screenShareQualityProfileKey = "grid.screenShareQualityProfile"

  init(
    engine: InlineRTCSession,
    defaults: UserDefaults,
    inputPreferences: AudioInputPreferenceStore,
    outputPreferences: AudioOutputPreferenceStore,
    health: GridHealth,
    holdsAudioWhileInRoom: Bool = GridMediaCoordinator.platformHoldsAudioWhileInRoom
  ) {
    self.engine = engine
    self.health = health
    self.holdsAudioWhileInRoom = holdsAudioWhileInRoom
    self.defaults = defaults
    self.inputPreferences = inputPreferences
    self.outputPreferences = outputPreferences
    #if os(iOS)
    inputSelection = .automatic
    outputSelection = .automatic
    microphoneEnabled = defaults.bool(forKey: Self.microphoneEnabledKey)
    autoUnmuteOnJoin = false
    autoMuteWhenAlone = false
    #else
    inputSelection = inputPreferences.selection
    outputSelection = outputPreferences.selection
    microphoneEnabled = defaults.bool(forKey: Self.microphoneEnabledKey)
    autoUnmuteOnJoin = defaults.bool(forKey: Self.autoUnmuteOnJoinKey)
    autoMuteWhenAlone = defaults.bool(forKey: Self.autoMuteWhenAloneKey)
    #endif
    defaults.removeObject(forKey: Self.retiredAutoMuteWhenAloneKey)
    screenShareQualityProfile = defaults.string(forKey: Self.screenShareQualityProfileKey)
      .flatMap(InlineRTCScreenShareQualityProfile.init(rawValue:))
      ?? .automatic
    let controller = GridMediaPresentationController(
      microphoneEnabled: microphoneEnabled,
      autoUnmuteOnJoin: autoUnmuteOnJoin,
      autoMuteWhenAlone: autoMuteWhenAlone,
      inputSelection: inputSelection,
      screenShareQualityProfile: screenShareQualityProfile,
      outputSelection: outputSelection
    )
    presentationController = controller
    presentation = controller.presentation

    engineTask = Task { [weak self, engine] in
      await engine.start()
      guard !Task.isCancelled else { return }
      engine.refreshDevices()
      self?.submitDemand()
      let snapshots = await engine.subscribe()
      for await snapshot in snapshots {
        guard !Task.isCancelled else { return }
        self?.apply(snapshot)
      }
    }
  }

  deinit {
    engineTask?.cancel()
    subscribers.values.forEach { $0.finish() }
    engine.requestShutdown()
  }

  func subscribe() -> AsyncStream<GridMediaCoordinatorEvent> {
    let id = UUID()
    let stream = AsyncStream.makeStream(
      of: GridMediaCoordinatorEvent.self,
      // These are edge notifications backed by complete engine snapshots and
      // target-scoped credential retry. A stalled observer must stay bounded.
      bufferingPolicy: .bufferingNewest(16)
    )
    stream.continuation.onTermination = { [weak self] _ in
      Task { @MainActor in self?.subscribers.removeValue(forKey: id) }
    }
    subscribers[id] = stream.continuation
    return stream.stream
  }

  func configurePlatformEffects(_ effects: GridPlatformEffects) {
    platformEffects = effects
  }

  #if os(iOS)
  static let platformHoldsAudioWhileInRoom = true
  #else
  static let platformHoldsAudioWhileInRoom = false
  #endif

  /// Whether this device is in a room on its own authority, with or without a
  /// media room. Entering arms capture like a phone call; leaving disarms it.
  func setInRoom(_ inRoom: Bool) {
    let held = holdsAudioWhileInRoom && inRoom
    guard held != localAudioHeld else { return }
    localAudioHeld = held
    microphoneCapturePrepared = held
    if held { endSafetyPause() }
    if held, presentation.microphonePermission == .notDetermined {
      engine.requestMicrophonePermission()
    }
    submitDemand()
  }

  /// A pause belongs to the call it happened in. Joining another one is a fresh choice.
  private func endSafetyPause() {
    guard microphoneSafetyPaused else { return }
    microphoneSafetyPaused = false
    presentationController.setMicrophoneEnabled(microphoneEnabled)
  }

  func setTarget(_ target: GridMediaTarget?) {
    // A media generation can disappear while the admitted user remains alone.
    // Capture demand already requires a target. Preserve microphone intent and
    // preparation across this transport gap; explicit withdrawal and iOS safety
    // interruptions own the paths that close the microphone.
    guard self.target != target else {
      submitDemand()
      return
    }
    screenCaptureSource = nil
    presentationController.setSelectedScreenCaptureSource(nil)
    presentationController.clearScreenCaptureError()
    platformEffects.updateScreenShareOutline?(nil)
    platformEffects.closeScreenShares?()
    self.target = target
    if credentials?.target != target?.rtcSessionID {
      credentials = nil
    }
    submitDemand()
  }

  func accept(_ credentials: InlineRTCCredentials) -> Bool {
    guard credentials.target == target?.rtcSessionID else { return false }
    self.credentials = credentials
    submitDemand()
    return true
  }

  func hasUsableCredentials(for target: GridMediaTarget, minimumRemaining: TimeInterval = 5) -> Bool {
    credentials?.target == target.rtcSessionID
      && (credentials?.expiresAt.timeIntervalSinceNow ?? 0) > minimumRemaining
  }

  /// Whether call audio is running or coming back, which is what keeps a backgrounded app alive.
  var isAudioEligible: Bool { lastAudioEligibility }

  func isConnected(to target: GridMediaTarget) -> Bool {
    connectedTarget == target
  }

  func invalidateCredentials(for target: GridMediaTarget) {
    guard credentials?.target == target.rtcSessionID else { return }
    credentials = nil
    submitDemand()
  }

  func clearCredentials() {
    guard credentials != nil else { return }
    credentials = nil
    submitDemand()
  }

  @discardableResult
  func withdrawLocalMedia() -> Task<GridMediaShutdownReceipt, Never> {
    microphoneCapturePrepared = false
    localAudioHeld = false
    clearCredentials()
    setTarget(nil)
    lastDemand = nil
    return engine.requestShutdownReceipt()
  }

  func toggleMicrophone() -> Bool {
    // Toggle what the user sees: during a safety pause that is muted.
    let enabled = setMicrophoneEnabled(!isMicrophoneEnabled)
    // The microphone cannot open while audio is paused, so asking for it resumes audio too. Only a
    // tap does this: a microphone that opens by itself must not bring sound back with it.
    if enabled, presentation.isAudioSafetyPaused { engine.retryAudio() }
    return enabled
  }

  /// Only the user's own choices are saved. `persist: false` changes this
  /// call's intent without rewriting the saved preference (resume, move, Mute
  /// When Alone); the next explicit join returns to the saved choice.
  @discardableResult
  func setMicrophoneEnabled(_ enabled: Bool, persist: Bool = true) -> Bool {
    if holdsAudioWhileInRoom, enabled {
      microphoneCapturePrepared = true
    }
    // Any explicit choice ends a safety pause; the user has decided.
    let wasSafetyPaused = microphoneSafetyPaused
    microphoneSafetyPaused = false
    guard microphoneEnabled != enabled else {
      if wasSafetyPaused {
        presentationController.setMicrophoneEnabled(enabled)
      }
      submitDemand()
      return enabled
    }
    if enabled, presentation.microphonePermission != .authorized {
      engine.requestMicrophonePermission()
    }
    activeAutomaticMicrophoneChange = nil
    microphoneIntentRevision &+= 1
    microphoneEnabled = enabled
    presentationController.setMicrophoneEnabled(enabled)
    if persist {
      defaults.set(enabled, forKey: Self.microphoneEnabledKey)
    }
    submitDemand()
    return enabled
  }

  /// A join uses the user's saved microphone choice, undoing any unsaved
  /// automatic mute from a resume, move or Mute When Alone. Capture for the
  /// new room is armed when its admission lands (`setInRoom`).
  func prepareForExplicitJoin(restoringSavedMicrophone: Bool = true) {
    aloneMuteRevision = nil
    let saved = defaults.bool(forKey: Self.microphoneEnabledKey)
    if restoringSavedMicrophone, microphoneEnabled != saved {
      setMicrophoneEnabled(saved, persist: false)
    }
    if holdsAudioWhileInRoom {
      microphoneCapturePrepared = false
    }
  }

  func applyAutoUnmuteOnJoin() -> GridAutomaticMicrophoneChange? {
    guard autoUnmuteOnJoin else { return nil }
    if microphoneEnabled {
      return activeAutomaticMicrophoneChange
    }
    let previousEnabled = microphoneEnabled
    setMicrophoneEnabled(true)
    let change = GridAutomaticMicrophoneChange(
      revision: microphoneIntentRevision,
      previousEnabled: previousEnabled,
      appliedEnabled: true
    )
    activeAutomaticMicrophoneChange = change
    return change
  }

  @discardableResult
  func restoreAutomaticMicrophoneChangeIfCurrent(
    _ change: GridAutomaticMicrophoneChange?
  ) -> Bool {
    guard let change,
          activeAutomaticMicrophoneChange == change,
          microphoneIntentRevision == change.revision,
          microphoneEnabled == change.appliedEnabled
    else { return false }
    setMicrophoneEnabled(change.previousEnabled)
    return true
  }

  /// Mute When Alone: mutes for now without touching the saved choice.
  func applyAloneMute() {
    setMicrophoneEnabled(false, persist: false)
    aloneMuteRevision = microphoneIntentRevision
  }

  /// Whether the current mute came from Mute When Alone and the user has not
  /// changed the microphone since.
  var isAloneMuted: Bool {
    aloneMuteRevision == microphoneIntentRevision && !microphoneEnabled
  }

  /// Someone joined: reopen a microphone that only Mute When Alone closed.
  @discardableResult
  func liftAloneMute() -> Bool {
    defer { aloneMuteRevision = nil }
    guard isAloneMuted else { return false }
    setMicrophoneEnabled(true, persist: false)
    return true
  }

  func commitAutomaticMicrophoneChange(_ change: GridAutomaticMicrophoneChange?) {
    guard activeAutomaticMicrophoneChange == change else { return }
    activeAutomaticMicrophoneChange = nil
  }

  func setAutoUnmuteOnJoin(_ enabled: Bool) {
    guard autoUnmuteOnJoin != enabled else { return }
    autoUnmuteOnJoin = enabled
    defaults.set(enabled, forKey: Self.autoUnmuteOnJoinKey)
    presentationController.setAutoUnmuteOnJoin(enabled)
  }

  func setAutoMuteWhenAlone(_ enabled: Bool) {
    guard autoMuteWhenAlone != enabled else { return }
    autoMuteWhenAlone = enabled
    defaults.set(enabled, forKey: Self.autoMuteWhenAloneKey)
    presentationController.setAutoMuteWhenAlone(enabled)
  }

  func requestMicrophonePermission() {
    engine.requestMicrophonePermission()
  }

  func setInput(_ selection: AudioInputSelection) {
    if inputSelection == selection {
      if presentation.isFallingBackToAutomaticInput || presentation.audioState.isFailed {
        engine.retryInput(selection)
      }
      return
    }
    inputSelection = selection
    inputPreferences.setSelection(selection)
    presentationController.setDesiredInputSelection(selection)
    submitDemand()
  }

  func setOutput(_ selection: AudioOutputSelection) {
    if outputSelection == selection {
      if presentation.isFallingBackToAutomaticOutput || presentation.audioState.isFailed {
        engine.retryOutput(selection)
      }
      return
    }
    outputSelection = selection
    outputPreferences.setSelection(selection)
    presentationController.setDesiredOutputSelection(selection)
    submitDemand()
  }

  func setOutputVolume(_ volume: Float) {
    outputVolume = min(max(volume, 0), 1)
    presentationController.setDesiredOutputVolume(outputVolume)
    submitDemand()
  }

  func refreshInputDevices() {
    engine.refreshDevices()
  }

  func refreshOutputDevices() {
    engine.refreshDevices()
  }

  @discardableResult
  func refreshScreenCaptureSources() async -> [InlineRTCScreenCaptureSource] {
    if let refresh = screenCaptureSourceRefresh {
      return await finishScreenCaptureSourceRefresh(
        refresh.task.value,
        id: refresh.id
      )
    }

    let refresh = GridScreenCaptureSourceRefresh(
      id: UUID(),
      task: Task { [engine] in
        do {
          let sources = try await engine.screenCaptureSources()
          guard !sources.isEmpty else {
            return .failure("No displays are available")
          }
          return .success(sources)
        } catch {
          return .failure(error.localizedDescription)
        }
      }
    )
    screenCaptureSourceRefresh = refresh
    presentationController.setRefreshingScreenCaptureSources(true)
    return await finishScreenCaptureSourceRefresh(
      refresh.task.value,
      id: refresh.id
    )
  }

  func startScreenSharing(displayID: UInt32?) async {
    guard let expectedTarget = target else { return }
    let sources = await refreshScreenCaptureSources()
    guard target == expectedTarget else { return }
    let source = displayID.flatMap { displayID in
      sources.first { $0.displayID == displayID }
    } ?? sources.first
    guard let source else { return }
    startScreenSharing(source)
  }

  func startScreenSharing(_ source: InlineRTCScreenCaptureSource) {
    guard target != nil else { return }
    screenCaptureSource = source
    presentationController.setSelectedScreenCaptureSource(source)
    presentationController.clearScreenCaptureError()
    submitDemand()
  }

  func stopScreenSharing() {
    screenCaptureSource = nil
    presentationController.setSelectedScreenCaptureSource(nil)
    presentationController.clearScreenCaptureError()
    platformEffects.updateScreenShareOutline?(nil)
    submitDemand()
  }

  func setScreenShareQualityProfile(_ profile: InlineRTCScreenShareQualityProfile) {
    guard screenShareQualityProfile != profile else { return }
    screenShareQualityProfile = profile
    defaults.set(profile.rawValue, forKey: Self.screenShareQualityProfileKey)
    presentationController.setScreenShareQualityProfile(profile)
    submitDemand()
  }

  func retryAudio() {
    #if os(iOS)
    // Resuming audio is the user's action; restore the microphone they chose.
    if microphoneSafetyPaused {
      microphoneSafetyPaused = false
      presentationController.setMicrophoneEnabled(microphoneEnabled)
      broadcast(.microphoneEffectiveStateChanged)
    }
    #endif
    // A safety pause disarms capture whether or not the mic was open; resuming
    // rearms it for the room this device is in.
    if holdsAudioWhileInRoom, target != nil || localAudioHeld {
      microphoneCapturePrepared = true
    }
    submitDemand()
    engine.retryAudio()
  }

  func networkBecameAvailable() {
    engine.networkBecameAvailable()
  }

  func applicationDidWake() {
    engine.applicationDidWake()
  }

  @discardableResult
  func shutdown() async -> GridMediaShutdownReceipt {
    target = nil
    connectedTarget = nil
    credentials = nil
    screenCaptureSource = nil
    screenCaptureSourceRefresh?.task.cancel()
    screenCaptureSourceRefresh = nil
    presentationController.setRefreshingScreenCaptureSources(false)
    presentationController.setSelectedScreenCaptureSource(nil)
    presentationController.clearScreenCaptureError()
    platformEffects.updateScreenShareOutline?(nil)
    platformEffects.closeScreenShares?()
    lastDemand = nil
    engine.setDemand(InlineRTCDemand())
    return await engine.requestShutdownReceipt().value
  }

  /// What the room should see: the user's choice, unless capture is paused
  /// for safety.
  var isMicrophoneEnabled: Bool {
    microphoneEnabled && !microphoneSafetyPaused
  }

  var shouldAutoMuteWhenAlone: Bool {
    autoMuteWhenAlone
  }

  private var microphoneCapturePreparedForDemand: Bool {
    if holdsAudioWhileInRoom {
      // Armed for the room, alone or not, until a safety pause or leaving.
      return microphoneCapturePrepared && (target != nil || localAudioHeld)
    }
    return target != nil
  }

  private func submitDemand() {
    let rtcTarget = target?.rtcSessionID
    if credentials?.target != rtcTarget {
      credentials = nil
    }
    let demand = InlineRTCDemand(
      target: rtcTarget,
      credentials: credentials,
      // What we send is what the person sees: a paused microphone is a muted one.
      microphoneEnabled: isMicrophoneEnabled,
      microphoneCapturePrepared: microphoneCapturePreparedForDemand,
      holdsLocalAudio: localAudioHeld,
      screenCaptureSource: screenCaptureSource,
      screenShareQualityProfile: screenShareQualityProfile,
      input: inputSelection,
      output: outputSelection,
      outputVolume: outputVolume
    )
    guard demand != lastDemand else { return }
    lastDemand = demand
    engine.setDemand(demand)
  }

  private func finishScreenCaptureSourceRefresh(
    _ result: GridScreenCaptureSourceRefreshResult,
    id: UUID
  ) -> [InlineRTCScreenCaptureSource] {
    let sources = result.sources
    guard screenCaptureSourceRefresh?.id == id else { return sources }
    screenCaptureSourceRefresh = nil
    presentationController.setRefreshingScreenCaptureSources(false)
    switch result {
      case let .success(sources):
        presentationController.applyScreenCaptureSources(.success(sources))
      case let .failure(message):
        presentationController.applyScreenCaptureSources(
          .failure(GridScreenCaptureSourceRefreshError(message: message))
        )
    }
    reconcileScreenShareOutline()
    return sources
  }

  private func apply(_ snapshot: InlineRTCState) {
    #if os(iOS)
    if snapshot.audio.safetyPauseRevision != lastSafetyPauseRevision {
      lastSafetyPauseRevision = snapshot.audio.safetyPauseRevision
      microphoneCapturePrepared = false
      if microphoneEnabled {
        microphoneSafetyPaused = true
        presentationController.setMicrophoneEnabled(false)
      }
      submitDemand()
      broadcast(.microphoneEffectiveStateChanged)
    }
    if snapshot.audio.microphonePermission == .denied || snapshot.audio.microphonePermission == .restricted,
       microphoneEnabled
    {
      microphoneCapturePrepared = false
      setMicrophoneEnabled(false)
      broadcast(.microphoneEffectiveStateChanged)
    }
    #endif
    presentationController.apply(audio: snapshot.audio)
    if let devices = snapshot.devices {
      presentationController.apply(devices: devices)
    }
    if let outputDevices = snapshot.outputDevices {
      presentationController.apply(outputDevices: outputDevices)
    }

    let wasConnected = presentation.connectionState == .connected
    presentationController.apply(rtc: snapshot.rtc)
    reconcileScreenShareOutline()
    broadcast(.screenShareContextChanged)
    if case .failed = snapshot.rtc.screenShareState, screenCaptureSource != nil {
      screenCaptureSource = nil
      presentationController.setSelectedScreenCaptureSource(nil)
      submitDemand()
    }
    if case let .connected(sessionID) = snapshot.rtc.state,
       let target,
       target.rtcSessionID == sessionID
    {
      connectedTarget = target
    } else {
      connectedTarget = nil
    }
    health.mediaChanged(GridHealth.Media(
      isConnected: connectedTarget != nil,
      connectMilliseconds: snapshot.rtc.lastConnectMilliseconds,
      reconnectCount: snapshot.rtc.reconnectCount,
      isMicrophoneSilent: snapshot.rtc.localAudioFlowState == .missing,
      isSomeoneSilent: snapshot.rtc.remoteAudioFlowStates.values.contains(.missing),
      hasAudioFailed: snapshot.audio.state.isFailed
    ))
    // Retain realtime while this call is live or recovering for its target,
    // not only while connected: a background iPhone needs it to renew
    // presence and fetch credentials during a rebuild. A terminal failure
    // or a stopped audio engine ends retention so the app can suspend.
    let isRecoveringTarget = switch snapshot.rtc.state {
    case .idle, .failed: false
    default: snapshot.rtc.target == target?.rtcSessionID
    }
    // Holding audio alone keeps the realtime connection and its presence
    // heartbeat alive in the background, as a connected call does.
    let callAudio = target != nil && (connectedTarget != nil || isRecoveringTarget)
    let audioEligible = (callAudio || (target == nil && localAudioHeld))
      && (snapshot.audio.isCaptureHealthy || snapshot.audio.isPlayoutHealthy)
    if audioEligible != lastAudioEligibility {
      lastAudioEligibility = audioEligible
      broadcast(.audioEligibilityChanged(audioEligible))
    }
    if !wasConnected,
       presentation.connectionState == .connected,
       let sessionID = snapshot.rtc.target,
       let target,
       target.rtcSessionID == sessionID
    {
      let soundKey = sessionID.rawValue
      if playedConnectionSoundKeys.count >= 128 {
        playedConnectionSoundKeys.removeAll(keepingCapacity: true)
      }
      if playedConnectionSoundKeys.insert(soundKey).inserted {
        platformEffects.playSound?(.connected)
      }
    }
    if case let .waitingForCredentials(sessionID) = snapshot.rtc.state,
       let target,
       target.rtcSessionID == sessionID
    {
      broadcast(.credentialsNeeded(target))
    }
  }

  private func broadcast(_ event: GridMediaCoordinatorEvent) {
    subscribers.values.forEach { $0.yield(event) }
  }

  private func reconcileScreenShareOutline() {
    guard let localShare = presentation.screenShares.first(where: \.isLocal),
          let sourceID = localShare.captureSourceID
    else {
      platformEffects.updateScreenShareOutline?(nil)
      return
    }
    let sources = presentation.screenCaptureSources
      + [presentation.selectedScreenCaptureSource].compactMap(\.self)
    guard let source = sources.first(where: { $0.id == sourceID }) else {
      platformEffects.updateScreenShareOutline?(nil)
      return
    }
    platformEffects.updateScreenShareOutline?(source)
  }
}

private struct GridScreenCaptureSourceRefresh {
  let id: UUID
  let task: Task<GridScreenCaptureSourceRefreshResult, Never>
}

private enum GridScreenCaptureSourceRefreshResult: Sendable {
  case success([InlineRTCScreenCaptureSource])
  case failure(String)

  var sources: [InlineRTCScreenCaptureSource] {
    switch self {
      case let .success(sources): sources
      case .failure: []
    }
  }
}

private struct GridScreenCaptureSourceRefreshError: LocalizedError, Sendable {
  let message: String

  var errorDescription: String? {
    message
  }
}

private extension InlineRTCAudioState {
  var isFailed: Bool {
    if case .failed = self {
      return true
    }
    return false
  }
}
