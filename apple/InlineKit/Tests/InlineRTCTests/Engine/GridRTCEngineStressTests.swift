import Foundation
import Testing

@testable import InlineRTC

/// People switch rooms, mute and leave while the network, the media server and the microphone each
/// fail in their own way. Whatever the order, the call must end where the person last asked to be,
/// with one room, the right microphone state and nothing left running.
///
/// A failing seed replays the same choices: `GRID_STRESS_SEEDS=1-200` widens the search.
@Suite("Grid RTC engine in random order", .serialized, .timeLimit(.minutes(5)))
struct GridRTCEngineStressTests {
  static let seeds: [UInt64] = GridStress.seeds(default: 1 ... 12)

  @Test("every order settles on the last wish", arguments: seeds)
  func settlesOnTheLastWish(seed: UInt64) async throws {
    var random = GridStressRandom(seed: seed)
    let driver = GridStressRTCDriver(seed: seed &* 31)
    let audioDriver = GridStressAudioDriver(seed: seed &* 37)
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: GridStressPermission(),
      captureCooldown: .milliseconds(5),
      transientRouteRetryDelayOverride: .milliseconds(5)
    )
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.initialConnectWatchdogTimeout = 0.15
    configuration.connection.reconnectWatchdogTimeout = 0.3
    configuration.connection.microphonePublishWatchdogTimeout = 0.1
    configuration.connection.microphoneMuteWatchdogTimeout = 0.1
    configuration.connection.audioPreparationConnectWaitTimeout = 0.05
    configuration.connection.retirementBarrierTimeout = 0.02
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    await audio.setInput(.automatic)
    var history: [String] = []
    var current = InlineRTCDemand()

    for _ in 0 ..< 60 {
      switch Int.random(in: 0 ..< 14, using: &random) {
        case 0 ..< 5:
          let room = Int.random(in: 1 ... 4, using: &random)
          let speaking = Bool.random(using: &random)
          history.append("room \(room) speaking=\(speaking)")
          current = demand(room: room, speaking: speaking, hasCredentials: Int.random(in: 0 ..< 8, using: &random) > 0)
          await rtc.setDemand(current)
        case 5:
          history.append("leave")
          current = InlineRTCDemand()
          await rtc.setDemand(current)
        case 6:
          history.append("network")
          await rtc.networkBecameAvailable()
        case 7:
          history.append("wake")
          await rtc.applicationDidWake()
        case 8 ..< 11:
          let event = GridStressRTCDriver.events.randomElement(using: &random)!
          history.append("\(event)")
          await driver.emit(event)
        case 11:
          // A phone call or an unplugged headset: the app mutes and lets go of the microphone.
          history.append("pause")
          let revision = await audio.currentSnapshot().safetyPauseRevision
          await audioDriver.pause()
          _ = await holds(within: .seconds(2)) { await audio.currentSnapshot().safetyPauseRevision > revision }
          current.microphoneEnabled = false
          current.microphoneCapturePrepared = false
          await rtc.setDemand(current)
        case 12:
          history.append("resume")
          current.microphoneEnabled = current.target != nil
          current.microphoneCapturePrepared = current.target != nil
          await rtc.setDemand(current)
          await audio.retry()
          await rtc.audioAvailabilityChanged()
        default:
          let event: GridAudioDriverEvent = Bool.random(using: &random)
            ? .devicesChanged : .engineStopped(playout: false, recording: true)
          history.append("audio \(event)")
          audioDriver.emit(event)
      }
      if Bool.random(using: &random) {
        try await Task.sleep(for: .milliseconds(Int.random(in: 0 ... 40, using: &random)))
      }
    }

    await driver.calmDown()
    await audioDriver.calmDown()
    let last = Int.random(in: 1 ... 4, using: &random)
    let speaking = Bool.random(using: &random)
    history.append("last wish: room \(last) speaking=\(speaking)")
    let wish = demand(room: last, speaking: speaking)
    await rtc.setDemand(wish)
    await audio.retry()
    await rtc.audioAvailabilityChanged()

    let settled = await holds(within: .seconds(20)) {
      let snapshot = await rtc.currentSnapshot()
      let live = await driver.liveRooms
      let sound = await audio.currentSnapshot()
      return sound.state == .ready && sound.isRecording && !sound.isSafetyPaused
        && snapshot.state == .connected(wish.target!) && snapshot.microphonePublicationState == .published
        && snapshot.microphoneMuted == !speaking && live == ["\(last):\(speaking ? "speaking" : "muted")"]
        && snapshot.retiringRoomCount == 0 && snapshot.failedLocalQuiescenceCount == 0
    }
    let ending = "\(await rtc.currentSnapshot()) with \(await driver.liveRooms) and \(await audio.currentSnapshot())"
    #expect(settled, "seed \(seed) ended as \(ending)\n\(history)")

    await rtc.setDemand(InlineRTCDemand())
    let released = await holds(within: .seconds(20)) {
      let snapshot = await rtc.currentSnapshot()
      let leases = await audio.currentSnapshot().captureLeaseCount
      let live = await driver.liveRooms
      return snapshot.state == .idle && live.isEmpty && leases == 0
        && snapshot.retiringRoomCount == 0 && snapshot.failedLocalQuiescenceCount == 0
    }
    let leftover = "\(await rtc.currentSnapshot()) with \(await driver.liveRooms)"
    #expect(released, "seed \(seed) left \(leftover)\n\(history)")
    let violations = await driver.violations
    #expect(violations.isEmpty, "seed \(seed): \(violations)\n\(history)")
  }

  private func demand(room: Int, speaking: Bool, hasCredentials: Bool = true) -> InlineRTCDemand {
    let target = InlineRTCSessionID("grid-stress:\(room)")
    return InlineRTCDemand(
      target: target,
      credentials: hasCredentials ? InlineRTCCredentials(
        target: target,
        serverURL: URL(string: "wss://grid.invalid")!,
        participantIdentity: "\(room)",
        token: "token",
        expiresAt: Date().addingTimeInterval(300)
      ) : nil,
      microphoneEnabled: speaking,
      microphoneCapturePrepared: true
    )
  }

  private func holds(within timeout: Duration, _ condition: () async -> Bool) async -> Bool {
    let deadline = ContinuousClock.now.advanced(by: timeout)
    while ContinuousClock.now < deadline {
      if await condition() { return true }
      try? await Task.sleep(for: .milliseconds(10))
    }
    return false
  }
}

enum GridStress {
  static func seeds(default range: ClosedRange<UInt64>) -> [UInt64] {
    guard let wanted = ProcessInfo.processInfo.environment["GRID_STRESS_SEEDS"] else { return Array(range) }
    let bounds = wanted.split(separator: "-").compactMap { UInt64($0) }
    guard let first = bounds.first, let last = bounds.last, first <= last else { return Array(range) }
    return Array(first ... last)
  }
}

struct GridStressRandom: RandomNumberGenerator {
  private var state: UInt64

  init(seed: UInt64) { state = seed &+ 0x9E37_79B9_7F4A_7C15 }

  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var value = state
    value = (value ^ (value >> 30)) &* 0xBF58_476D_1CE4_E5B9
    value = (value ^ (value >> 27)) &* 0x94D0_49BB_1331_11EB
    return value ^ (value >> 31)
  }
}

private struct GridStressPermission: GridMicrophonePermissionDriver {
  func status() async -> InlineRTCMicrophonePermission { .authorized }
  func request() async -> InlineRTCMicrophonePermission { .authorized }
}

private struct GridStressFailure: Error {}

/// A media server and network where every call may be slow, fail, or hang until something gives up on it.
private actor GridStressRTCDriver: GridRTCDriver {
  static let events: [GridRTCLifecycleEvent] = [
    .reconnecting(mode: .quick), .reconnected(mode: .quick),
    .reconnecting(mode: .full), .reconnected(mode: .full),
    .disconnected(error: "dropped"), .disconnected(error: nil),
    .localAudioFlow(.missing), .localAudioFlow(.flowing),
    .remoteAudioFlow(identity: "friend", state: .missing),
    .remoteAudioFlow(identity: "friend", state: .flowing),
    .remoteAudioFramesObserved(identity: "friend"),
  ]

  private struct Live {
    var room: String
    var isSpeaking = false
    var isPublished = false
    var mutations = 0
    var isRetired = false
  }

  nonisolated let lifecycleEvents: AsyncStream<GridRTCLifecycleEventEnvelope>
  private nonisolated let continuation: AsyncStream<GridRTCLifecycleEventEnvelope>.Continuation
  private var random: GridStressRandom
  private var isCalm = false
  private var live: [GridRTCRoomHandle: Live] = [:]
  private var newest: GridRTCRoomHandle?
  private(set) var violations: [String] = []

  init(seed: UInt64) {
    random = GridStressRandom(seed: seed)
    (lifecycleEvents, continuation) = AsyncStream.makeStream(of: GridRTCLifecycleEventEnvelope.self)
  }

  /// Rooms that still hold a connection, and whether their microphone is open.
  var liveRooms: [String] {
    live.values.map { "\($0.room):\($0.isSpeaking ? "speaking" : "muted")" }.sorted()
  }

  func calmDown() { isCalm = true }

  func emit(_ event: GridRTCLifecycleEvent) {
    guard let newest, live[newest] != nil else { return }
    continuation.yield(.init(room: newest, event: event))
    // A full reconnect publishes the microphone again, as LiveKit does.
    if event == .reconnected(mode: .full), let room = live[newest], room.isPublished {
      continuation.yield(.init(room: newest, event: .localMicrophonePublished(muted: !room.isSpeaking)))
    }
  }

  func makeRoom(configuration _: InlineRTCConfiguration) async throws -> GridRTCRoomHandle { .init() }

  func connect(_ room: GridRTCRoomHandle, credentials: InlineRTCCredentials) async throws {
    live[room] = Live(room: credentials.participantIdentity)
    newest = room
    try await trouble(failing: 25, hanging: 10)
    if live[room] == nil { throw CancellationError() }
  }

  func publishPreparedMicrophone(_ room: GridRTCRoomHandle, initiallyMuted: Bool) async throws {
    try await mutate(room, failing: 15, hanging: 6) {
      $0.isPublished = true
      $0.isSpeaking = !initiallyMuted
    }
  }

  func setMicrophoneMuted(_ muted: Bool, in room: GridRTCRoomHandle) async throws {
    try await mutate(room, failing: 15, hanging: 6) { $0.isSpeaking = !muted }
  }

  func screenCaptureSources() async throws -> [InlineRTCScreenCaptureSource] { [] }
  func setScreenShare(
    _: InlineRTCScreenCaptureSource?, qualityProfile _: InlineRTCScreenShareQualityProfile, in _: GridRTCRoomHandle
  ) async throws {}

  func quiesceLocally(_ room: GridRTCRoomHandle) async -> GridLocalRoomQuiescenceReceipt {
    live[room]?.isRetired = true
    try? await Task.sleep(for: .milliseconds(roll(15)))
    let mutations = live[room]?.mutations ?? 0
    guard mutations == 0, isCalm || roll(100) >= 15 else {
      return .init(room: room, localResourcesReleased: false, localMediaMutationCount: mutations, failures: ["still busy"])
    }
    live[room] = nil
    return .init(room: room, localResourcesReleased: true, failures: [])
  }

  private func mutate(
    _ room: GridRTCRoomHandle, failing: Int, hanging: Int, _ change: (inout Live) -> Void
  ) async throws {
    guard live[room]?.isRetired == false else { throw GridStressFailure() }
    live[room]?.mutations += 1
    defer {
      if live[room] != nil {
        live[room]?.mutations -= 1
        if live[room]?.isRetired == true, live[room]?.mutations == 0 {
          continuation.yield(.init(room: room, event: .retiredLocalMediaMutationReleased))
        }
      }
    }
    try await trouble(failing: failing, hanging: hanging)
    guard var state = live[room], !state.isRetired else { return }
    change(&state)
    live[room] = state
    let open = live.values.filter(\.isSpeaking).map(\.room)
    if open.count > 1 { violations.append("the microphone was open in rooms \(open) at once") }
  }

  private func trouble(failing: Int, hanging: Int) async throws {
    try? await Task.sleep(for: .milliseconds(roll(12)))
    guard !isCalm else { return }
    let fate = roll(100)
    if fate < hanging {
      // Longer than every watchdog, and deaf to cancellation, as a stuck provider call is.
      let deadline = ContinuousClock.now.advanced(by: .milliseconds(250 + roll(200)))
      while ContinuousClock.now < deadline, !isCalm {
        await withCheckedContinuation { continuation in
          DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(10)) { continuation.resume() }
        }
      }
    } else if fate < hanging + failing {
      throw GridStressFailure()
    }
  }

  private func roll(_ sides: Int) -> Int { Int.random(in: 0 ..< sides, using: &random) }
}

private actor GridStressAudioDriver: GridAudioDriver {
  nonisolated let events: AsyncStream<GridAudioDriverEvent>
  private nonisolated let continuation: AsyncStream<GridAudioDriverEvent>.Continuation
  private var random: GridStressRandom
  private var isCalm = false
  private var isRecording = false
  private var isPlaying = false
  private var isPaused = false

  init(seed: UInt64) {
    random = GridStressRandom(seed: seed)
    (events, continuation) = AsyncStream.makeStream(of: GridAudioDriverEvent.self)
  }

  func calmDown() { isCalm = true }
  nonisolated func emit(_ event: GridAudioDriverEvent) { continuation.yield(event) }

  func configure(_: InlineRTCConfiguration) async throws { try await trouble() }

  func setMediaDemandActive(_ active: Bool, epoch _: UInt64) async throws {
    if active, !isPlaying, isPaused { resume() }
    isPlaying = active
  }

  func pause() {
    isPaused = true
    isRecording = false
    emit(.safetyPaused)
  }

  func resumeListeningAfterSafetyPause() async throws {
    guard isPaused else { return }
    try await trouble()
    if isPaused { resume() }
  }

  private func resume() {
    isPaused = false
    emit(.listeningResumed)
  }

  func setPrepared(_ prepared: Bool) async throws {
    if prepared {
      try await trouble()
      guard !isPaused else { throw GridStressFailure() }
    }
    isRecording = prepared
  }

  func recoverPreparedAudio(preserving _: AudioInputRouteTarget?) async throws {
    try await trouble()
    if !isPaused { isRecording = true }
  }

  func recoverPlayout(preserving _: AudioOutputRouteTarget?) async throws {
    try await trouble()
    isPlaying = true
  }

  func stopForShutdown() async -> GridAudioDriverShutdownReceipt {
    isRecording = false
    isPlaying = false
    return .init(recordingStopped: true, playoutStopped: true, failures: [])
  }

  func runtimeHealth() async -> GridAudioRuntimeHealth {
    .init(isEngineRunning: true, isRecording: isRecording, isPlaying: isPlaying, route: nil)
  }

  func applyInputRoute(
    _: AudioInputRouteTarget, restartPreparedAudio _: Bool
  ) async throws -> GridAudioInputRouteApplication {
    .committed
  }

  func inputDeviceInventory() async -> AudioInputDeviceInventory {
    .init(automaticDeviceID: "mic", automaticDeviceName: "Microphone", devices: [], routeEpoch: 0)
  }

  private func trouble() async throws {
    try? await Task.sleep(for: .milliseconds(Int.random(in: 0 ..< 10, using: &random)))
    if !isCalm, Int.random(in: 0 ..< 100, using: &random) < 15 { throw GridStressFailure() }
  }
}
