import Foundation
import Testing

@testable import InlineRTC
@testable import InlineAudioPlayback

@Suite("Grid RTC engine", .serialized)
struct GridRTCEngineTests {
  @Test("process mailbox coalesces replaceable work without dropping shutdown")
  func processMailboxCoalescing() throws {
    let mailbox = GridEngineCommandMailbox()
    let target = InlineRTCSessionID("grid-test:1:9:1")
    for index in 0 ..< 1_000 {
      mailbox.enqueue(.setDemand(demand(
        target: target,
        microphoneEnabled: index.isMultiple(of: 2)
      )))
    }
    #expect(mailbox.pendingCount == 1)

    for _ in 0 ..< 1_000 {
      mailbox.enqueue(.networkBecameAvailable)
      mailbox.enqueue(.requestMicrophonePermission)
    }
    #expect(mailbox.pendingCount == 3)

    let firstShutdownID = UUID()
    let secondShutdownID = UUID()
    mailbox.enqueue(.shutdown(requestID: firstShutdownID))
    mailbox.enqueue(.shutdown(requestID: secondShutdownID))
    #expect(mailbox.pendingCount == 5)

    let commands = try (0 ..< 5).map { _ in try #require(mailbox.dequeue()) }
    guard case let .setDemand(latestDemand) = commands[0] else {
      Issue.record("Expected the coalesced demand first")
      return
    }
    #expect(latestDemand.target == target)
    #expect(latestDemand.microphoneEnabled == false)
    #expect(commands[1] == .networkBecameAvailable)
    #expect(commands[2] == .requestMicrophonePermission)
    #expect(commands[3] == .shutdown(requestID: firstShutdownID))
    #expect(commands[4] == .shutdown(requestID: secondShutdownID))
    mailbox.finish()
  }

  @Test("connect publishes one already-muted microphone track")
  func mutedPublicationOrder() async throws {
    let audioDriver = RTCFakeAudioDriver()
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(20)
    )
    let rtcDriver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: rtcDriver)
    let target = InlineRTCSessionID("grid-test:1:10:2")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(target) && snapshot.microphonePublicationState == .published
    }

    let operations = await rtcDriver.operations()
    let connectIndex = try #require(operations.firstIndex(of: "connect:10"))
    let publishIndex = try #require(operations.firstIndex(of: "publish:10:muted=true"))
    #expect(connectIndex < publishIndex)
    #expect(await rtc.currentSnapshot().microphonePublished)
    #expect(await rtc.currentSnapshot().microphoneMuted)
  }

  @Test("remote output gain follows demand independently of the audio device backend")
  func outputVolumeFollowsDemand() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:12:1")

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      outputVolume: 0.4
    ))
    try await eventuallyRTC {
      await driver.operations().contains("volume:12:0.4")
    }

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      outputVolume: 0.7
    ))
    try await eventuallyRTC {
      await driver.operations().contains("volume:12:0.7")
    }
  }

  @Test("RTC room creation is fenced until audio bootstrap succeeds")
  func audioBootstrapFailureFencesRoomCreation() async throws {
    // Setup can reconcile more than once. Keep the fault active until the test
    // explicitly recovers, rather than racing a transient one-call failure.
    let audioDriver = RTCFakeAudioDriver(configureFailures: .max)
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:52:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      guard case .failed = await audio.currentSnapshot().state,
            case .failed = await rtc.currentSnapshot().state
      else { return false }
      return true
    }
    #expect(await driver.operations().contains("make") == false)

    await audioDriver.allowConfiguration()
    await audio.retry()
    await rtc.audioAvailabilityChanged()
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .connected(target)
    }
    #expect(await driver.operations().contains("make"))
  }

  @Test("screen sharing follows demand without microphone permission")
  func screenSharingFollowsDemandWithoutMicrophonePermission() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:13:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:7",
      name: "Main Display",
      displayID: 7
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await driver.operations().contains("screen:13:display:7")
    }
    #expect(await rtc.currentSnapshot().screenShareState == .published)
    #expect(await driver.operations().contains("publish:13:muted=true") == false)

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await driver.operations().contains("screen:13:off")
    }
    #expect(await rtc.currentSnapshot().screenShareState == .off)
  }

  @Test("changing screen-share quality reconciles only the screen publication")
  func screenShareQualityChangeReconcilesPublication() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:48:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:8",
      name: "Main Display",
      displayID: 8
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source,
      screenShareQualityProfile: .detail
    ))
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:48:display:8" }.count == 1
    }

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source,
      screenShareQualityProfile: .motion
    ))
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:48:display:8" }.count == 2
    }
    #expect(await driver.operations().filter { $0.hasPrefix("connect:") }.count == 1)
  }

  @Test("screen sharing fails when its local publication projection never arrives")
  func screenSharePublishProjectionTimeout() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:57:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:57",
      name: "Main Display",
      displayID: 57
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState
        == .failed("Screen sharing could not be confirmed")
    }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      let isActive = await driver.isScreenShareActive(roomID: 57)
      return snapshot.screenShareState == .off && !isActive
    }
  }

  @Test("a timely local publication projection cancels the publish timeout")
  func screenSharePublishProjectionConfirmation() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 0.2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:58:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:58",
      name: "Main Display",
      displayID: 58
    )
    let localShare = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_publish_confirmation",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC { await driver.isScreenShareActive(roomID: 58) }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [localShare])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [localShare]
    }
    try await Task.sleep(for: .milliseconds(250))

    #expect(await rtc.currentSnapshot().screenShareState == .published)
  }

  @Test("failed screen publication is explicitly cleaned up")
  func failedScreenPublicationIsCleanedUp() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(screenShareFailures: 1)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:14:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:8",
      name: "Second Display",
      displayID: 8
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      if case .failed = await rtc.currentSnapshot().screenShareState { return true }
      return false
    }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await driver.operations().contains("screen:14:off")
    }
    #expect(await rtc.currentSnapshot().screenShareState == .off)
  }

  @Test("stop intent arriving during screen publication is reconciled")
  func stopIntentDuringScreenPublication() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(blockedScreenShareRoomID: 15)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:15:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:9",
      name: "Main Display",
      displayID: 9
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await driver.operations().contains("screen:15:display:9")
    }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    await driver.releaseBlockedScreenShare()

    try await eventuallyRTC {
      await driver.operations().contains("screen:15:off")
    }
    #expect(await rtc.currentSnapshot().screenShareState == .off)
    #expect(await driver.operations().filter { $0 == "screen:15:display:9" }.count == 1)
  }

  @Test("failed screen-share Stop reconstructs the room and releases local capture")
  func failedScreenShareStopReconstructsRoom() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(failScreenShareStopRoomID: 45)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:45:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:45",
      name: "Main Display",
      displayID: 45
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC { await driver.isScreenShareActive(roomID: 45) }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))

    try await eventuallyRTC {
      let operations = await driver.operations()
      let isActive = await driver.isScreenShareActive(roomID: 45)
      return operations.contains("quiesce-done:45") && !isActive
    }
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "connect:45" }.count >= 2
    }
  }

  @Test("hung screen-share Stop is fenced and local capture is released")
  func hungScreenShareStopIsFenced() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(blockedScreenShareStopRoomID: 46)
    defer { Task { await driver.releaseBlockedScreenShare() } }
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 5
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:46:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:46",
      name: "Main Display",
      displayID: 46
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC { await driver.isScreenShareActive(roomID: 46) }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await driver.operations().contains("screen:46:off")
    }
    try await eventuallyRTC {
      let operations = await driver.operations()
      let isActive = await driver.isScreenShareActive(roomID: 46)
      return operations.contains("quiesce-done:46") && !isActive
    }
  }

  @Test("stop during a hung source switch fences its late completion")
  func stopDuringHungScreenShareSwitchIsFenced() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(
      blockedScreenShareRoomID: 48,
      blockedScreenShareSourceID: "display:48:replacement"
    )
    defer { Task { await driver.releaseBlockedScreenShare() } }
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:48:1")
    let initialSource = InlineRTCScreenCaptureSource(
      id: "display:48:initial",
      name: "Main Display",
      displayID: 48
    )
    let replacementSource = InlineRTCScreenCaptureSource(
      id: "display:48:replacement",
      name: "Second Display",
      displayID: 49
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: initialSource
    ))
    try await eventuallyRTC { await driver.isScreenShareActive(roomID: 48) }

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: replacementSource
    ))
    try await eventuallyRTC {
      await driver.operations().contains("screen:48:display:48:replacement")
    }
    await rtc.setDemand(demand(target: target, microphoneEnabled: false))

    try await eventuallyRTC {
      let operations = await driver.operations()
      let isActive = await driver.isScreenShareActive(roomID: 48)
      return operations.contains("quiesce-done:48") && !isActive
    }
    await driver.releaseBlockedScreenShare()
    try await Task.sleep(for: .milliseconds(20))
    #expect(await driver.isScreenShareActive(roomID: 48) == false)
  }

  @Test("successful Stop waits for an empty publication projection")
  func successfulStopRequiresEmptyPublicationProjection() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:47:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:47",
      name: "Main Display",
      displayID: 47
    )
    let localShare = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_stop_confirmation",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC { await driver.isScreenShareActive(roomID: 47) }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [localShare])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [localShare]
    }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .stopping
    }
    try await eventuallyRTC(timeout: .seconds(4)) {
      await driver.operations().contains("quiesce-done:47")
    }
  }

  @Test("system-ended screen capture is not automatically restarted")
  func systemEndedScreenCapture() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:16:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:10",
      name: "Main Display",
      displayID: 10
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .published
    }

    let localShare = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_local_system_stop",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [localShare])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [localShare]
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 2, shares: [])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .failed("Screen sharing stopped")
    }
    try await Task.sleep(for: .milliseconds(20))
    #expect(await driver.operations().filter { $0 == "screen:16:display:10" }.count == 1)

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await driver.operations().contains("screen:16:off")
    }
    #expect(await rtc.currentSnapshot().screenShareState == .off)
  }

  @Test("a stopped capturer clears the still-live screen publication")
  func stoppedCapturerClearsLivePublication() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:48:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:48",
      name: "Main Display",
      displayID: 48
    )
    let localShare = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_stale_capture",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await driver.isScreenShareActive(roomID: 48)
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [localShare])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [localShare]
    }

    await driver.emitToCurrentRoom(.localScreenShareCaptureStopped)
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .failed("Screen sharing stopped")
    }
    #expect(await rtc.currentSnapshot().screenShares == [localShare])
    #expect(await driver.operations().filter { $0 == "screen:48:display:48" }.count == 1)

    // The app coordinator reacts to the failure by clearing product intent.
    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await driver.operations().contains("screen:48:off")
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 2, shares: [])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .off
    }
  }

  @Test("participant snapshots carry screen-share intent independently of publications")
  func participantMediaSnapshots() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:49:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .connected(target)
    }
    #expect(await rtc.currentSnapshot().hasParticipantMediaSnapshot == false)

    await driver.emitParticipantsToCurrentRoom([])
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.hasParticipantMediaSnapshot && snapshot.participants.isEmpty
    }

    let participants = [
      InlineRTCParticipant(
        identity: "inline-grid-user-1-local",
        isSpeaking: false,
        audioLevel: 0,
        screenShareIntent: false
      ),
      InlineRTCParticipant(
        identity: "inline-grid-user-2-remote",
        isSpeaking: true,
        audioLevel: 0.7,
        screenShareIntent: true
      ),
    ]
    await driver.emitParticipantsToCurrentRoom(participants)

    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.hasParticipantMediaSnapshot && snapshot.participants == participants
    }
  }

  @Test("a delayed publish callback cannot confirm newer screen-share intent")
  func delayedScreenPublishCannotConfirmNewerIntent() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(blockedScreenShareRoomID: 17)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:17:1")
    let firstSource = InlineRTCScreenCaptureSource(
      id: "display:11",
      name: "First Display",
      displayID: 11
    )
    let latestSource = InlineRTCScreenCaptureSource(
      id: "display:12",
      name: "Second Display",
      displayID: 12
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: firstSource
    ))
    try await eventuallyRTC {
      await driver.operations().contains("screen:17:display:11")
    }
    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: latestSource
    ))
    let delayedOldPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_delayed_old",
      captureSourceID: firstSource.id,
      isLocal: true,
      videoTrack: nil
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [delayedOldPublication])
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(await rtc.currentSnapshot().screenShareState == .publishing)

    await driver.releaseBlockedScreenShare()
    try await eventuallyRTC {
      await driver.operations().contains("screen:17:display:12")
    }
    #expect(await rtc.currentSnapshot().screenShareState == .published)
  }

  @Test("complete screen-share snapshots preserve simultaneous sharers")
  func simultaneousScreenShareSnapshots() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:18:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .connected(target)
    }

    let local = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_local",
      captureSourceID: "display:1",
      isLocal: true,
      videoTrack: nil
    )
    let firstRemote = InlineRTCScreenShare(
      participantIdentity: "remote-1",
      publicationID: "TR_remote_1",
      isLocal: false,
      videoTrack: nil
    )
    let secondRemote = InlineRTCScreenShare(
      participantIdentity: "remote-2",
      publicationID: "TR_remote_2",
      isLocal: false,
      videoTrack: nil
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(
        revision: 1,
        shares: [local, firstRemote, secondRemote]
      )
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares.map(\.publicationID)
        == ["TR_local", "TR_remote_1", "TR_remote_2"]
    }

    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 3, shares: [local, secondRemote])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares.map(\.publicationID)
        == ["TR_local", "TR_remote_2"]
    }

    await driver.emitToCurrentRoom(
      .screenSharesChanged(
        revision: 2,
        shares: [local, firstRemote, secondRemote]
      )
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(
      await rtc.currentSnapshot().screenShares.map(\.publicationID)
        == ["TR_local", "TR_remote_2"]
    )
  }

  @Test("full reconnect waits for LiveKit to replace the screen publication")
  func fullReconnectWaitsForScreenRepublish() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:19:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:19",
      name: "Main Display",
      displayID: 19
    )
    let oldPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_old",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let replacementPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_replacement",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .published
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [oldPublication])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [oldPublication]
    }

    await driver.emitToCurrentRoom(.reconnecting(mode: .full))
    await driver.emitToCurrentRoom(.reconnected(mode: .full))
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 2, shares: [oldPublication])
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 3, shares: [])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .publishing
    }
    #expect(
      await driver.operations().filter { $0 == "screen:19:display:19" }.count == 1
    )

    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 4, shares: [replacementPublication])
    )
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.screenShareState == .published
        && snapshot.screenShares == [replacementPublication]
    }
    #expect(
      await driver.operations().filter { $0 == "screen:19:display:19" }.count == 1
    )
  }

  @Test("full reconnect screen republish timeout reconstructs the provider room")
  func fullReconnectScreenRepublishTimeout() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 2
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(
      audio: audio,
      driver: driver,
      configuration: configuration
    )
    let target = InlineRTCSessionID("grid-test:1:29:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:29",
      name: "Main Display",
      displayID: 29
    )
    let oldPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_timeout_old",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let latePublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_timeout_late",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let replacementPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_timeout_replacement",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .published
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [oldPublication])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [oldPublication]
    }
    let oldRoom = try #require(await driver.currentRoom())
    await driver.emit(.reconnecting(mode: .full), to: oldRoom)
    await driver.emit(.reconnected(mode: .full), to: oldRoom)
    await driver.emit(.screenSharesChanged(revision: 2, shares: []), to: oldRoom)

    try await eventuallyRTC(timeout: .seconds(4)) {
      let operations = await driver.operations()
      return operations.filter { $0 == "connect:29" }.count == 2
        && operations.filter { $0 == "screen:29:display:29" }.count == 2
    }
    let replacementRoom = try #require(await driver.currentRoom())
    #expect(replacementRoom != oldRoom)
    await driver.emit(
      .screenSharesChanged(revision: 1, shares: [replacementPublication]),
      to: replacementRoom
    )
    try await eventuallyRTC(timeout: .seconds(4)) {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(target)
        && snapshot.screenShareState == .published
        && snapshot.screenShares == [replacementPublication]
    }

    await driver.emit(
      .screenSharesChanged(revision: 3, shares: [latePublication]),
      to: oldRoom
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(await rtc.currentSnapshot().screenShares == [replacementPublication])
  }

  @Test("quick reconnect escalation fences full replacement before Stop")
  func stopDuringFullReconnectScreenRepublish() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:30:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:30",
      name: "Main Display",
      displayID: 30
    )
    let oldPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_stop_old",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let replacementPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_stop_replacement",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .published
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [oldPublication])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [oldPublication]
    }
    await driver.emitToCurrentRoom(.reconnecting(mode: .quick))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .reconnecting(target)
    }
    // Mirrors LiveKit's didUpdateReconnectMode callback when a quick recovery
    // escalates to full before didCompleteReconnectWithMode(.full).
    await driver.emitToCurrentRoom(.reconnecting(mode: .full))
    try await Task.sleep(for: .milliseconds(20))

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false
    ))
    await driver.emitToCurrentRoom(.reconnected(mode: .full))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .connected(target)
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 2, shares: [oldPublication])
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 3, shares: [])
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(
      await driver.operations().filter { $0 == "screen:30:off" }.isEmpty
    )

    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 4, shares: [replacementPublication])
    )
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:30:off" }.count == 1
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 5, shares: [])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .off
    }
    #expect(
      await driver.operations().filter { $0 == "screen:30:display:30" }.count == 1
    )
  }

  @Test("stop before full reconnect cleans up a late replacement")
  func stopBeforeFullReconnectCleansUpLateReplacement() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:32:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:32",
      name: "Main Display",
      displayID: 32
    )
    let oldPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_pre_stop_old",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let latePublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_pre_stop_late",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .published
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [oldPublication])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [oldPublication]
    }

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false
    ))
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:32:off" }.count == 1
    }
    await driver.emitToCurrentRoom(.reconnecting(mode: .full))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .reconnecting(target)
    }
    await driver.emitToCurrentRoom(.reconnected(mode: .full))
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 2, shares: [])
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 3, shares: [latePublication])
    )

    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:32:off" }.count == 2
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 4, shares: [])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .off
    }
  }

  @Test("full reconnect watchdog starts before completion with a lagging publication snapshot")
  func fullReconnectWatchdogStartsBeforeCompletion() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 0.05
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(
      audio: audio,
      driver: driver,
      configuration: configuration
    )
    let target = InlineRTCSessionID("grid-test:1:33:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:33",
      name: "Main Display",
      displayID: 33
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    // Published/reconnecting snapshots expire after only 50 ms in this test.
    // Observe durable provider state so runner scheduling cannot miss them.
    try await eventuallyRTC(timeout: .seconds(4)) {
      await driver.isScreenShareActive(roomID: 33)
    }
    let oldRoom = try #require(await driver.currentRoom())
    await driver.emit(.reconnecting(mode: .full), to: oldRoom)

    // No reconnected event or local publication snapshot arrives. A new room
    // proves the watchdog started before completion despite that lagging state.
    try await eventuallyRTC(timeout: .seconds(4)) {
      await driver.operations().filter { $0 == "connect:33" }.count == 2
    }
    #expect(await driver.currentRoom() != oldRoom)
    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false
    ))
    try await eventuallyRTC(timeout: .seconds(4)) {
      let snapshot = await rtc.currentSnapshot()
      let isActive = await driver.isScreenShareActive(roomID: 33)
      return snapshot.state == .connected(target)
        && snapshot.screenShareState == .off
        && !isActive
    }
    await driver.emit(
      .screenSharesChanged(revision: 1, shares: []),
      to: oldRoom
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(await rtc.currentSnapshot().screenShares.isEmpty)
  }

  @Test("full reconnect fences an initial screen publication still in flight")
  func fullReconnectFencesInitialScreenPublication() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    let driver = FakeGridRTCDriver(blockedScreenShareRoomID: 34)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:34:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:34",
      name: "Main Display",
      displayID: 34
    )
    let initialPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_inflight_initial",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let latePublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_inflight_late",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      guard snapshot.screenShareState == .publishing else { return false }
      return await driver.operations().contains("screen:34:display:34")
    }

    await driver.emitToCurrentRoom(.reconnecting(mode: .full))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .reconnecting(target)
    }
    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false
    ))
    await driver.emitToCurrentRoom(.reconnected(mode: .full))
    await driver.releaseBlockedScreenShare()

    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [initialPublication])
    )
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:34:off" }.count == 1
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 2, shares: [])
    )
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 3, shares: [latePublication])
    )
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "screen:34:off" }.count == 2
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 4, shares: [])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .off
    }
  }

  @Test("stop during full reconnect timeout fences a late replacement")
  func stopDuringFullReconnectScreenRepublishTimeout() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied)
    )
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.screenShareRepublishTimeout = 2
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(
      audio: audio,
      driver: driver,
      configuration: configuration
    )
    let target = InlineRTCSessionID("grid-test:1:31:1")
    let source = InlineRTCScreenCaptureSource(
      id: "display:31",
      name: "Main Display",
      displayID: 31
    )
    let oldPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_stop_timeout_old",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let latePublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_stop_timeout_late",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )
    let replacementPublication = InlineRTCScreenShare(
      participantIdentity: "local",
      publicationID: "TR_screen_stop_timeout_replacement",
      captureSourceID: source.id,
      isLocal: true,
      videoTrack: nil
    )

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShareState == .published
    }
    await driver.emitToCurrentRoom(
      .screenSharesChanged(revision: 1, shares: [oldPublication])
    )
    try await eventuallyRTC {
      await rtc.currentSnapshot().screenShares == [oldPublication]
    }
    let oldRoom = try #require(await driver.currentRoom())
    await driver.emitToCurrentRoom(.reconnecting(mode: .full))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .reconnecting(target)
    }
    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false
    ))
    await driver.emit(.reconnected(mode: .full), to: oldRoom)

    try await eventuallyRTC(timeout: .seconds(4)) {
      await driver.operations().filter { $0 == "connect:31" }.count == 2
    }
    try await eventuallyRTC(timeout: .seconds(4)) {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(target)
        && snapshot.screenShareState == .off
    }
    #expect(
      await driver.operations().filter { $0 == "screen:31:display:31" }.count == 1
    )
    #expect(await driver.operations().filter { $0 == "screen:31:off" }.isEmpty)

    await driver.emit(
      .screenSharesChanged(revision: 2, shares: [latePublication]),
      to: oldRoom
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(await rtc.currentSnapshot().screenShares.isEmpty)

    await rtc.setDemand(demand(
      target: target,
      microphoneEnabled: false,
      screenCaptureSource: source
    ))
    try await eventuallyRTC(timeout: .seconds(4)) {
      await driver.operations().filter { $0 == "screen:31:display:31" }.count == 2
    }
    let replacementRoom = try #require(await driver.currentRoom())
    #expect(replacementRoom != oldRoom)
    await driver.emit(
      .screenSharesChanged(revision: 1, shares: [replacementPublication]),
      to: replacementRoom
    )
    try await eventuallyRTC(timeout: .seconds(4)) {
      await rtc.currentSnapshot().screenShares == [replacementPublication]
    }
    await driver.emit(
      .screenSharesChanged(revision: 3, shares: [latePublication]),
      to: oldRoom
    )
    try await Task.sleep(for: .milliseconds(20))
    #expect(await rtc.currentSnapshot().screenShares == [replacementPublication])
    #expect(
      await driver.operations().filter { $0 == "screen:31:display:31" }.count == 2
    )
  }

  @Test("microphone intent coalesces to the latest value")
  func microphoneIntentCoalesces() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:11:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphoneMuted }

    #expect(await rtc.currentSnapshot().state == .connected(target))
    #expect(await driver.currentMutedState(roomID: 11) == true)
  }

  @Test("stale generation cannot win after a suspended connect")
  func staleConnectCannotWin() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedRoomID: 20)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let first = InlineRTCSessionID("grid-test:1:20:1")
    let latest = InlineRTCSessionID("grid-test:1:21:2")

    await rtc.setDemand(demand(target: first, microphoneEnabled: true))
    try await eventuallyRTC { await driver.operations().contains("connect:20") }
    await rtc.setDemand(demand(target: latest, microphoneEnabled: true))

    try await eventuallyRTC(timeout: .seconds(2)) {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(latest) && snapshot.microphonePublicationState == .published
    }
    await driver.releaseBlockedConnect()
    try await Task.sleep(for: .milliseconds(20))
    let operations = await driver.operations()
    #expect(operations.contains("disconnect:20"))
    #expect(operations.contains("publish:20:muted=false") == false)
    #expect(operations.contains("connect:21"))
  }

  @Test("a retired connect completion cannot release the audio transport fence")
  func retiredConnectCannotReleaseAudioTransportFence() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(preparationRequiresRTCTransport: true),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedRoomID: 53)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:53:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      await driver.operations().contains("connect:53")
    }
    #expect(await audio.isWaitingForRTCTransport())

    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC {
      await driver.operations().contains("quiesce-done:53")
    }
    await driver.releaseBlockedConnect()
    try await Task.sleep(for: .milliseconds(20))

    #expect(await audio.isWaitingForRTCTransport())
    #expect(await driver.operations().contains("publish:53:muted=true") == false)
  }

  @Test("initial connect watchdog starts a replacement while the old provider remains stuck")
  func initialConnectWatchdog() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedRoomID: 22, blockedConnectCalls: 1)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.initialConnectSlowWarningDelay = 0.01
    configuration.connection.initialConnectWatchdogTimeout = 0.03
    configuration.connection.audioPreparationConnectWaitTimeout = 0
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:22:1")

    do {
      await rtc.setDemand(demand(target: target, microphoneEnabled: true))
      try await eventuallyRTC(timeout: .seconds(4)) {
        await driver.operations().contains("disconnect:22")
      }
      let operations = await driver.operations()
      #expect(operations.contains("quiesce:22"))

      // The first provider call remains suspended. Its watchdog must release
      // logical ownership so the second room connects and publishes anyway.
      try await eventuallyRTC(timeout: .seconds(4)) {
        await driver.operations().filter { $0 == "connect:22" }.count >= 2
      }
      try await eventuallyRTC(timeout: .seconds(4)) {
        let snapshot = await rtc.currentSnapshot()
        return snapshot.state == .connected(target)
          && snapshot.microphonePublicationState == .published
          && !snapshot.microphoneMuted
      }
      #expect(await rtc.currentSnapshot().abandonedProviderOperationCount == 1)
      #expect(await driver.operations().filter { $0 == "publish:22:muted=true" }.count == 1)
    } catch {
      await driver.releaseBlockedConnect()
      throw error
    }

    // A late completion from the retired room cannot publish again.
    await driver.releaseBlockedConnect()
    try await eventuallyRTC(timeout: .seconds(4)) {
      await rtc.currentSnapshot().abandonedProviderOperationCount == 0
    }
    #expect(await driver.operations().filter { $0 == "publish:22:muted=true" }.count == 1)
  }

  @Test("a connect that reached the server gets the transport timeout before it is rebuilt")
  func initialConnectWatchdogWaitsAfterSignalJoin() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedRoomID: 27, blockedConnectCalls: 1)
    await driver.setReportsSignalJoined(true)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.initialConnectSlowWarningDelay = 0.01
    configuration.connection.initialConnectWatchdogTimeout = 0.03
    configuration.connection.primaryTransportConnectTimeout = 0.8
    configuration.connection.audioPreparationConnectWaitTimeout = 0
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:27:1")

    do {
      await rtc.setDemand(demand(target: target, microphoneEnabled: true))
      // Well past the watchdog, the attempt that reached the server keeps going.
      try await Task.sleep(for: .milliseconds(400))
      #expect(await driver.operations().contains("disconnect:27") == false)
      #expect(await driver.operations().filter { $0 == "connect:27" }.count == 1)
      #expect(await rtc.currentSnapshot().abandonedProviderOperationCount == 0)

      // A connect still stuck after the transport timeout is rebuilt as before.
      try await eventuallyRTC(timeout: .seconds(4)) {
        await driver.operations().contains("disconnect:27")
      }
      try await eventuallyRTC(timeout: .seconds(4)) {
        await rtc.currentSnapshot().state == .connected(target)
      }
    } catch {
      await driver.releaseBlockedConnect()
      throw error
    }
    await driver.releaseBlockedConnect()
  }

  @Test("repeated stuck connects open a bounded circuit until retired calls return")
  func connectCircuitBreaker() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedRoomID: 25, blockedConnectCalls: 2)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.initialConnectSlowWarningDelay = 0.01
    configuration.connection.initialConnectWatchdogTimeout = 0.03
    configuration.connection.providerTeardownTimeout = 0.05
    configuration.connection.maxAbandonedProviderOperations = 2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:25:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC(timeout: .seconds(3)) {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.providerCircuitOpen
        && snapshot.abandonedProviderOperationCount == 2
    }
    try await Task.sleep(for: .milliseconds(100))
    #expect(await driver.operations().filter { $0 == "connect:25" }.count == 2)

    await driver.releaseBlockedConnect()
    try await eventuallyRTC(timeout: .seconds(2)) {
      let snapshot = await rtc.currentSnapshot()
      return !snapshot.providerCircuitOpen
        && snapshot.abandonedProviderOperationCount == 0
        && snapshot.state == .connected(target)
        && snapshot.microphonePublicationState == .published
    }
    #expect(await driver.operations().filter { $0 == "connect:25" }.count == 3)
  }

  @Test("circuit-open retirement still releases every room's local media")
  func circuitOpenRetirementQuiescesLocally() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedRoomID: 26, blockedConnectCalls: 2)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.initialConnectSlowWarningDelay = 0.01
    configuration.connection.initialConnectWatchdogTimeout = 0.03
    configuration.connection.providerTeardownTimeout = 0.1
    configuration.connection.maxAbandonedProviderOperations = 2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:26:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC(timeout: .seconds(3)) {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.providerCircuitOpen
        && snapshot.abandonedProviderOperationCount == 2
    }

    await rtc.setDemand(InlineRTCDemand())
    let receipt = await rtc.shutdown()

    #expect(!receipt.isQuiescent)
    #expect(receipt.failures.contains { $0.contains("provider operation") })
    #expect(receipt.microphonePublicationCount == 0)
    #expect(receipt.screenSharePublicationCount == 0)
    #expect(await audio.currentSnapshot().captureLeaseCount == 0)
    #expect(await driver.operations().filter { $0 == "quiesce-done:26" }.count >= 2)

    await driver.releaseBlockedConnect()
    try await eventuallyRTC { await rtc.currentSnapshot().abandonedProviderOperationCount == 0 }
    let releasedReceipt = await rtc.shutdown()
    #expect(releasedReceipt.isQuiescent)
  }

  @Test("a hung microphone publication fences replacement until mutation ownership returns")
  func microphonePublicationWatchdog() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedPublishRoomID: 23)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.microphonePublishWatchdogTimeout = 0.03
    configuration.connection.roomSilenceTimeout = 0.02
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:23:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await driver.operations().contains("publish:23:muted=true") }
    try await eventuallyRTC(timeout: .seconds(2)) {
      await rtc.currentSnapshot().failedLocalQuiescenceCount == 1
    }
    #expect(await driver.operations().filter { $0 == "connect:23" }.count == 1)

    await driver.releaseBlockedPublish()
    try await eventuallyRTC(timeout: .seconds(2)) {
      let snapshot = await rtc.currentSnapshot()
      let connectCount = await driver.operations().filter { $0 == "connect:23" }.count
      return connectCount >= 2
        && snapshot.state == .connected(target)
        && snapshot.microphonePublicationState == .published
        && !snapshot.microphoneMuted
    }
    #expect(await driver.operations().filter { $0 == "publish:23:muted=true" }.count == 2)
    #expect(await rtc.currentSnapshot().state == .connected(target))
  }

  @Test("a hung microphone mute fences replacement until mutation ownership returns")
  func microphoneMuteWatchdog() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedMuteRoomID: 24)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.microphoneMuteWatchdogTimeout = 0.03
    configuration.connection.roomSilenceTimeout = 0.02
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:24:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await driver.operations().contains("mute:24:false") }
    try await eventuallyRTC(timeout: .seconds(2)) {
      await rtc.currentSnapshot().failedLocalQuiescenceCount == 1
    }
    #expect(await driver.operations().filter { $0 == "connect:24" }.count == 1)

    await driver.releaseBlockedMute()
    try await eventuallyRTC(timeout: .seconds(2)) {
      let snapshot = await rtc.currentSnapshot()
      return await driver.operations().filter { $0 == "connect:24" }.count >= 2
        && snapshot.state == .connected(target)
        && snapshot.microphonePublicationState == .published
        && !snapshot.microphoneMuted
    }
  }

  @Test("shutdown rejects a retained provider media mutation until it returns")
  func shutdownRetainsProviderMediaMutationOwnership() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedPublishRoomID: 53)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.microphonePublishWatchdogTimeout = 0.03
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:53:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      await rtc.currentSnapshot().failedLocalQuiescenceCount == 1
    }

    let unsafeReceipt = await rtc.shutdown()
    #expect(!unsafeReceipt.isQuiescent)
    #expect(unsafeReceipt.localMediaMutationCount == 1)
    #expect(unsafeReceipt.locallyActiveRoomCount == 1)

    await driver.releaseBlockedPublish()
    try await eventuallyRTC(timeout: .seconds(2)) {
      await rtc.currentSnapshot().failedLocalQuiescenceCount == 0
    }
    let safeReceipt = await rtc.shutdown()
    #expect(safeReceipt.isQuiescent)
  }

  @Test("same-revision lease replacement keeps the shared capture lease", .timeLimit(.minutes(1)))
  func sameRevisionLeaseReplacementKeepsLease() async throws {
    let permission = BlockingStatusGridMicrophonePermissionDriver()
    let audio = GridAudioEngine(driver: RTCFakeAudioDriver(), permissionDriver: permission)
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:52:1")

    let lease = GridAudioLease.connectionDemand(target)

    // Admission suspends inside its lease acquisition; reconciliation for the
    // same revision acquires and commits the same lease meanwhile.
    let admission = Task { await rtc.setDemand(demand(target: target, microphoneEnabled: false)) }
    try await eventuallyRTC { await permission.hasStartedStatus() }
    await rtc.audioAvailabilityChanged()
    try await eventuallyRTC { await audio.holdsCaptureLease(lease) }
    await permission.releaseStatus()
    await admission.value

    #expect(await audio.holdsCaptureLease(lease))
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { await audio.holdsCaptureLease(lease) == false }
  }

  @Test("room audio held alone stays prepared and active from alone to joined and back", .timeLimit(.minutes(1)))
  func localAudioSurvivesMediaRoomChanges() async throws {
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
    let rtc = GridRTCEngine(audio: audio, driver: FakeGridRTCDriver())
    let target = InlineRTCSessionID("grid-test:1:61:1")
    let alone = InlineRTCDemand(microphoneCapturePrepared: true, holdsLocalAudio: true)

    await rtc.setDemand(alone)
    try await eventuallyRTC { await audio.holdsCaptureLease(.localAdmission) }
    try await eventuallyRTC { await audioDriver.operations().contains("prepared:true") }
    let aloneOperationCount = await audioDriver.operations().count

    var joined = demand(target: target, microphoneEnabled: true)
    joined.holdsLocalAudio = true
    await rtc.setDemand(joined)
    try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(target) }
    #expect(await audio.holdsCaptureLease(.connectionDemand(target)))
    #expect(!(await audio.holdsCaptureLease(.localAdmission)))

    await rtc.setDemand(alone)
    try await eventuallyRTC { await audio.holdsCaptureLease(.localAdmission) }
    try await eventuallyRTC { await rtc.currentSnapshot().state == .idle }
    let handoff = await audioDriver.operations().dropFirst(aloneOperationCount)
    #expect(!handoff.contains("prepared:false"))
    #expect(!handoff.contains { $0.hasPrefix("media:false") })

    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { !(await audio.holdsCaptureLease(.localAdmission)) }
    try await eventuallyRTC { await audioDriver.operations().contains { $0.hasPrefix("media:false") } }
  }

  @Test("leave proves local quiescence before becoming idle")
  func leaveQuiescesLocallyFirst() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(disconnectDelay: .milliseconds(80))
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:30:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    #expect(await rtc.currentSnapshot().activeRoomCount == 1)
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { await driver.operations().contains("quiesce:30") }

    let operationsDuringQuiescence = await driver.operations()
    #expect(operationsDuringQuiescence.contains("quiesce-done:30") == false)
    let retiringSnapshot = await rtc.currentSnapshot()
    #expect(retiringSnapshot.activeRoomCount == 0)
    #expect(retiringSnapshot.retiringRoomCount == 1)
    #expect(retiringSnapshot.pendingRemoteLeaveCount == 0)
    try await eventuallyRTC { await rtc.currentSnapshot().state == .idle }
    try await eventuallyRTC { await driver.operations().contains("quiesce-done:30") }
    try await eventuallyRTC { await rtc.currentSnapshot().retiringRoomCount == 0 }
    let operations = await driver.operations()
    let startIndex = try #require(operations.firstIndex(of: "quiesce:30"))
    let finishIndex = try #require(operations.firstIndex(of: "quiesce-done:30"))
    #expect(startIndex < finishIndex)
  }

  @Test("local quiescence does not depend on the provider silence path")
  func localQuiescenceBypassesProviderSilence() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(10)
    )
    let driver = FakeGridRTCDriver(blockSilenceRoomID: 36)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.roomSilenceTimeout = 0.03
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:36:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { await driver.operations().contains("quiesce-done:36") }

    let shutdownStartedAt = ContinuousClock.now
    let receipt = await rtc.shutdown()
    #expect(shutdownStartedAt.duration(to: .now) < .milliseconds(250))
    #expect(receipt.isQuiescent)
    #expect(await driver.operations().contains("silence:36") == false)
  }

  @Test("room switch retires the previous provider before starting the replacement")
  func roomSwitchSerializesRoutineRetirement() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(disconnectDelay: .milliseconds(80))
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.retirementBarrierTimeout = 0.2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let first = InlineRTCSessionID("grid-test:1:33:1")
    let second = InlineRTCSessionID("grid-test:1:34:1")

    await rtc.setDemand(demand(target: first, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(demand(target: second, microphoneEnabled: false))
    try await eventuallyRTC { await driver.operations().contains("connect:34") }

    let operations = await driver.operations()
    let retiredIndex = try #require(operations.firstIndex(of: "quiesce-done:33"))
    let replacementIndex = try #require(operations.firstIndex(of: "connect:34"))
    #expect(retiredIndex < replacementIndex)
  }

  @MainActor
  @Test("a replacement room reuses the process call reservation while old connect retires", .timeLimit(.minutes(1)))
  func rapidRoomReplacementKeepsProcessReservation() async throws {
    let backend = RTCProcessAudioBackend()
    try await withRTCNativeCancellationDrain(backend: backend) {
      let session = InlineAudioSession(backend: backend)
      let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false, audioSession: session)
      let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
      let driver = FakeGridRTCDriver(blockedRoomID: 76)
      let rtc = GridRTCEngine(audio: audio, driver: driver)
      defer {
        Task {
          await backend.drain()
          await driver.releaseBlockedConnect()
          _ = await rtc.shutdown()
          _ = await audio.shutdown()
        }
      }
      let first = InlineRTCSessionID("grid-test:1:76:1")
      let second = InlineRTCSessionID("grid-test:1:77:1")
      await rtc.setDemand(demand(target: first, microphoneEnabled: false, microphoneCapturePrepared: false))
      try await eventuallyRTC { await driver.operations().contains("connect:76") }
      let reservation = try #require(session.current)

      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC { await driver.operations().contains("quiesce-done:76") }
      #expect(session.owns(reservation))
      #expect(throws: InlineAudioSessionError.self) { try session.validateGridAdmission() }
      await rtc.setDemand(demand(target: second, microphoneEnabled: false, microphoneCapturePrepared: false))
      #expect(session.owns(reservation))
      #expect(!session.isQuarantined)
      await driver.releaseBlockedConnect()
      try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(second) }
      #expect(await backend.operations() == [.activate(reservation)])
      #expect(session.owns(reservation))

      // A stale A withdrawal receipt cannot release B, nor can generic release.
      await session.gridMediaDidQuiesce(epoch: 2)
      await session.observeGridDirections(recording: false, playing: false,
                                          nativeOperationsQuiescent: true, epoch: 2)
      #expect(session.release(reservation) == nil)
      #expect(session.owns(reservation))
      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC { await session.current == nil }
      #expect(await backend.operations() == [.activate(reservation), .release(reservation)])
      try session.validateGridAdmission()
      let recorder = try session.acquire(.recording)
      let cleanup = session.release(recorder)
      try await cleanup?.value
    }
  }

  @MainActor
  @Test("an unmuted replacement cannot reopen native audio before old local teardown completes",
        .timeLimit(.minutes(1)))
  func replacementAudioWaitsForHeldLocalQuiescence() async throws {
    let backend = RTCProcessAudioBackend()
    try await withRTCNativeCancellationDrain(backend: backend) {
      let session = InlineAudioSession(backend: backend)
      let audioDriver = RTCFakeAudioDriver(
        initiallyRecordingActive: false, audioSession: session,
        nativeAvailabilityTracksMediaDemand: true
      )
      let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver(),
                                  captureCooldown: .zero)
      let driver = FakeGridRTCDriver(blockLocalQuiescenceRoomID: 83)
      var configuration = InlineRTCConfiguration.voice
      configuration.connection.retirementBarrierTimeout = 0.05
      let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
      defer {
        Task {
          await driver.releaseBlockedLocalQuiescence()
          await backend.drain()
          _ = await rtc.shutdown()
          _ = await audio.shutdown()
        }
      }
      let first = InlineRTCSessionID("grid-test:1:83:1")
      let second = InlineRTCSessionID("grid-test:1:84:1")
      await rtc.setDemand(demand(target: first, microphoneEnabled: true))
      try await eventuallyRTC {
        let snapshot = await rtc.currentSnapshot()
        return snapshot.microphonePublished && !snapshot.microphoneMuted
      }
      #expect(await audioDriver.operations().contains("capture-open:1"))
      let reservation = try #require(session.current)
      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC { await driver.localQuiescenceIsBlocked() }
      #expect(await driver.currentMutedState(roomID: 83) == false)
      #expect(!(await audioDriver.recordingIsActive()))
      let retainedLeaseCount = await audio.currentSnapshot().captureLeaseCount

      // The old unmuted track still exists while B requests explicit Unmute.
      // Admission returns a bounded failure, not permission to reopen its ADM.
      await rtc.setDemand(demand(target: second, microphoneEnabled: true))
      if case .failed(second, _) = await rtc.currentSnapshot().state {} else {
        Issue.record("replacement should fail closed while local teardown remains held")
      }
      #expect(session.owns(reservation))
      #expect(await audio.currentSnapshot().captureLeaseCount == retainedLeaseCount)
      #expect(!(await audioDriver.recordingIsActive()))
      #expect(!(await audioDriver.operations().contains("resume:3")))
      #expect(!(await audioDriver.operations().contains("capture-open:3")))
      #expect(!(await driver.operations().contains("connect:84")))
      #expect(throws: AudioPlaybackError.self) { try session.acquire(.recording) }

      await driver.releaseBlockedLocalQuiescence()
      try await eventuallyRTC {
        let snapshot = await rtc.currentSnapshot()
        return snapshot.state == .connected(second) && snapshot.microphonePublished && !snapshot.microphoneMuted
      }
      #expect(await audioDriver.operations().contains("resume:3"))
      #expect(await audioDriver.operations().contains("capture-open:3"))
      let operations = await driver.operations()
      let quiet = try #require(operations.firstIndex(of: "quiesce-done:83"))
      let replacement = try #require(operations.firstIndex(of: "connect:84"))
      #expect(quiet < replacement)
      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC { await session.current == nil }
      #expect(!session.isQuarantined)
    }
  }

  @MainActor
  @Test("replacement joins committed native retirement before activating its new call",
        .timeLimit(.minutes(1)),
        arguments: [false, true])
  func replacementWaitsForNativeRetirement(releaseFails: Bool) async throws {
    let backend = RTCProcessAudioBackend()
    try await withRTCNativeCancellationDrain(backend: backend) {
      let session = InlineAudioSession(backend: backend)
      let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false, audioSession: session)
      let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
      let driver = FakeGridRTCDriver()
      let rtc = GridRTCEngine(audio: audio, driver: driver)
      defer {
        Task {
          await backend.drain()
          _ = await rtc.shutdown()
          _ = await audio.shutdown()
        }
      }
      let first = InlineRTCSessionID("grid-test:1:78:1")
      let second = InlineRTCSessionID("grid-test:1:79:1")
      await rtc.setDemand(demand(target: first, microphoneEnabled: false, microphoneCapturePrepared: false))
      try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(first) }
      let retired = try #require(session.current)
      await backend.blockNextRelease()
      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC { await backend.releaseIsBlocked() }
      let replacement = Task {
        await rtc.setDemand(demand(target: second, microphoneEnabled: false, microphoneCapturePrepared: false))
      }
      try await eventuallyRTC { await audioDriver.operations().contains("media:true:3") }
      #expect(session.owns(retired))
      #expect(throws: AudioPlaybackError.self) { try session.acquire(.recording) }
      #expect(await backend.operations() == [.activate(retired), .release(retired)])
      #expect(!(await driver.operations().contains("connect:79")))
      await backend.completeRelease(failing: releaseFails)
      await replacement.value

      if releaseFails {
        #expect(session.isQuarantined)
        #expect(session.owns(retired))
        #expect(throws: InlineAudioSessionError.self) { try session.acquire(.recording) }
        #expect(!(await driver.operations().contains("connect:79")))
        #expect(await backend.operations() == [.activate(retired), .release(retired)])
      } else {
        try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(second) }
        let admitted = try #require(session.current)
        #expect(admitted != retired)
        #expect(await backend.operations() == [.activate(retired), .release(retired), .activate(admitted)])
        await rtc.setDemand(InlineRTCDemand())
        try await eventuallyRTC { await session.current == nil }
        #expect(!session.isQuarantined)
        try session.validateGridAdmission()
      }
    }
  }

  @MainActor
  @Test("a replacement waiting for teardown cannot override a newer room or withdrawal",
        .timeLimit(.minutes(1)),
        arguments: [false, true])
  func waitingReplacementCannotSupersedeNewerDemand(withdraw: Bool) async throws {
    let backend = RTCProcessAudioBackend()
    try await withRTCNativeCancellationDrain(backend: backend) {
      let session = InlineAudioSession(backend: backend)
      let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false, audioSession: session)
      let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
      let driver = FakeGridRTCDriver()
      let rtc = GridRTCEngine(audio: audio, driver: driver)
      defer {
        Task {
          await backend.drain()
          _ = await rtc.shutdown()
          _ = await audio.shutdown()
        }
      }
      let first = InlineRTCSessionID("grid-test:1:80:1")
      let second = InlineRTCSessionID("grid-test:1:81:1")
      let third = InlineRTCSessionID("grid-test:1:82:1")
      await rtc.setDemand(demand(target: first, microphoneEnabled: false, microphoneCapturePrepared: false))
      try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(first) }
      let retired = try #require(session.current)
      await backend.blockNextRelease()
      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC { await backend.releaseIsBlocked() }
      let waitingReplacement = Task {
        await rtc.setDemand(demand(target: second, microphoneEnabled: false,
                                   microphoneCapturePrepared: false, outputVolume: 0.2))
      }
      try await eventuallyRTC { await audioDriver.operations().contains("media:true:3") }
      let latestDemand = withdraw ? InlineRTCDemand() : demand(
        target: third, microphoneEnabled: false, microphoneCapturePrepared: false, outputVolume: 0.8
      )
      let latest = Task { await rtc.setDemand(latestDemand) }
      try await eventuallyRTC { await audioDriver.operations().contains("media:\(!withdraw):4") }
      #expect(session.owns(retired))
      await backend.completeRelease()
      await waitingReplacement.value
      await latest.value
      #expect(!(await driver.operations().contains("connect:81")))

      if withdraw {
        try await eventuallyRTC { await rtc.currentSnapshot().state == .idle }
        #expect(session.current == nil)
        #expect(await audio.currentSnapshot().outputVolume == 1)
        #expect(await backend.operations() == [.activate(retired), .release(retired)])
        try session.validateGridAdmission()
      } else {
        try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(third) }
        let admitted = try #require(session.current)
        #expect(admitted != retired)
        #expect(await audio.currentSnapshot().outputVolume == 0.8)
        #expect(await backend.operations() == [.activate(retired), .release(retired), .activate(admitted)])
        await rtc.setDemand(InlineRTCDemand())
        try await eventuallyRTC { await session.current == nil }
      }
      #expect(!session.isQuarantined)
    }
  }

  @Test("room replacement rearms the custom ADM transport fence")
  func roomReplacementRearmsAudioTransportFence() async throws {
    let audioDriver = RTCFakeAudioDriver(
      preparationRequiresRTCTransport: true,
      initiallyRecordingActive: false
    )
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(5)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let first = InlineRTCSessionID("grid-test:1:54:1")
    let second = InlineRTCSessionID("grid-test:1:55:1")

    await rtc.setDemand(demand(target: first, microphoneEnabled: false))
    try await eventuallyRTC(timeout: .seconds(2)) {
      await rtc.currentSnapshot().microphonePublicationState == .published
    }
    await rtc.setDemand(demand(target: second, microphoneEnabled: false))
    try await eventuallyRTC(timeout: .seconds(2)) {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(second)
        && snapshot.microphonePublicationState == .published
    }

    let operations = await audioDriver.operations()
    let firstStart = try #require(operations.firstIndex(of: "prepared:true"))
    let stop = try #require(
      operations[firstStart...].firstIndex(of: "prepared:false")
    )
    let replacementStart = try #require(
      operations[operations.index(after: stop)...].firstIndex(of: "prepared:true")
    )
    #expect(firstStart < stop)
    #expect(stop < replacementStart)
  }

  @Test("local quiescence is independent from a hung provider disconnect")
  func localQuiescenceBypassesProviderDisconnect() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(10)
    )
    let driver = FakeGridRTCDriver(blockDisconnectRoomID: 35)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.retirementBarrierTimeout = 0.01
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:35:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { await driver.operations().contains("quiesce-done:35") }

    let shutdownStartedAt = ContinuousClock.now
    let receipt = await rtc.shutdown()
    let shutdownDuration = shutdownStartedAt.duration(to: .now)
    #expect(shutdownDuration < .milliseconds(200))
    #expect(receipt.isQuiescent)
    #expect(await rtc.currentSnapshot().state == .idle)
    try await eventuallyRTC {
      await audio.currentSnapshot().captureLeaseCount == 0
    }

  }

  @Test("failed local quiescence is retained and shutdown cannot report success")
  func failedLocalQuiescenceIsNotReaped() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(10)
    )
    let driver = FakeGridRTCDriver(localQuiescenceFailureRoomID: 37)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.providerTeardownTimeout = 0.05
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:37:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    let receipt = await rtc.shutdown()

    #expect(!receipt.isQuiescent)
    #expect(receipt.locallyActiveRoomCount == 1)
    #expect(receipt.microphonePublicationCount > 0)
    #expect(!receipt.failures.isEmpty)
    #if os(macOS)
    // iOS keeps the microphone with the call instead of with each room.
    #expect(await audio.currentSnapshot().captureLeaseCount == 1)
    #endif
  }

  @Test("failed local quiescence fences a replacement room")
  func failedLocalQuiescenceFencesReplacement() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(localQuiescenceFailureRoomID: 40)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.retirementBarrierTimeout = 0.02
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let first = InlineRTCSessionID("grid-test:1:40:1")
    let replacement = InlineRTCSessionID("grid-test:1:41:1")

    await rtc.setDemand(demand(target: first, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(demand(target: replacement, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().failedLocalQuiescenceCount == 1 }
    try await Task.sleep(for: .milliseconds(100))

    #expect(await driver.operations().contains("connect:41") == false)
    #expect(await rtc.currentSnapshot().failedLocalQuiescenceCount == 1)
  }

  @Test("a room that fails to let go once is retried, so the next room connects by itself")
  func failedLocalQuiescenceRecoversForReplacement() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(localQuiescenceFailureRoomID: 40, localQuiescenceFailures: 1)
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.retirementBarrierTimeout = 0.02
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let replacement = InlineRTCSessionID("grid-test:1:41:1")

    await rtc.setDemand(demand(target: .init("grid-test:1:40:1"), microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await rtc.setDemand(demand(target: replacement, microphoneEnabled: false))
    try await eventuallyRTC(timeout: .seconds(4)) { await rtc.currentSnapshot().state == .connected(replacement) }
    #expect(await rtc.currentSnapshot().failedLocalQuiescenceCount == 0)
  }

  @Test("leaving settles as idle once a failed teardown is retried")
  func failedLocalQuiescenceSettlesAsIdle() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(10)
    )
    let driver = FakeGridRTCDriver(localQuiescenceFailureRoomID: 40, localQuiescenceFailures: 1)
    let rtc = GridRTCEngine(audio: audio, driver: driver)

    await rtc.setDemand(demand(target: .init("grid-test:1:40:1"), microphoneEnabled: false))
    try await eventuallyRTC(timeout: .seconds(4)) {
      await rtc.currentSnapshot().microphonePublicationState == .published
    }
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC(timeout: .seconds(4)) { await rtc.currentSnapshot().failedLocalQuiescenceCount == 1 }
    // The first retry comes after a second.
    try await eventuallyRTC(timeout: .seconds(4)) { await audio.currentSnapshot().captureLeaseCount == 0 }
    try await eventuallyRTC(timeout: .seconds(4)) { await rtc.currentSnapshot().state == .idle }
  }

  @Test("a reconnect that never finishes is rebuilt, and one that does is left alone")
  func endlessReconnectIsRebuilt() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.reconnectWatchdogTimeout = 0.2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:48:1")
    let connects = { @Sendable in await driver.operations().filter { $0 == "connect:48" }.count }

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC(timeout: .seconds(4)) { await rtc.currentSnapshot().state == .connected(target) }
    await driver.emitToCurrentRoom(.reconnecting(mode: .quick))
    await driver.emitToCurrentRoom(.reconnected(mode: .quick))
    try await Task.sleep(for: .milliseconds(400))
    #expect(await connects() == 1)

    await driver.emitToCurrentRoom(.reconnecting(mode: .quick))
    try await eventuallyRTC(timeout: .seconds(4)) { await connects() == 2 }
    try await eventuallyRTC(timeout: .seconds(4)) { await rtc.currentSnapshot().state == .connected(target) }
  }

  @Test("muting applies at once while the connection is being restored")
  func muteAppliesWhileReconnecting() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:47:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await driver.emitToCurrentRoom(.reconnecting(mode: .quick))
    try await eventuallyRTC { await rtc.currentSnapshot().state == .reconnecting(target) }
    #expect(await driver.currentMutedState(roomID: 47) == false)

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC { await driver.currentMutedState(roomID: 47) == true }
    #expect(await rtc.currentSnapshot().state == .reconnecting(target))
  }

  @Test("another room does not inherit the last room's growing retry delay")
  func newRoomStartsWithoutOldBackoff() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(failingConnectRoomIDs: [48, 49])
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let unreachable = InlineRTCSessionID("grid-test:1:48:1")
    let next = InlineRTCSessionID("grid-test:1:49:1")

    await rtc.setDemand(demand(target: unreachable, microphoneEnabled: false))
    try await eventuallyRTC(timeout: .seconds(4)) {
      await rtc.currentSnapshot().state == .backingOff(unreachable, attempt: 2, delaySeconds: 2)
    }
    await rtc.setDemand(demand(target: next, microphoneEnabled: false))
    try await eventuallyRTC {
      await rtc.currentSnapshot().state == .backingOff(next, attempt: 1, delaySeconds: 1)
    }
  }

  @Test("a friend who stays silent does not drop the call again and again")
  func silentFriendRebuildsAreSpaced() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)

    await rtc.setDemand(demand(target: .init("grid-test:1:51:1"), microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await driver.emitToCurrentRoom(.remoteAudioFlow(identity: "remote", state: .missing))
    try await eventuallyRTC { await driver.operations().filter { $0 == "connect:51" }.count == 2 }
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await driver.emitToCurrentRoom(.remoteAudioFlow(identity: "remote", state: .missing))
    try await Task.sleep(for: .milliseconds(2_500))
    #expect(await driver.operations().filter { $0 == "connect:51" }.count == 2)
  }

  @Test("a microphone given up and asked for again at once is not lost with the pause")
  func lostLeaseIsTakenAgain() async throws {
    let audioDriver = RTCFakeAudioDriver()
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let rtc = GridRTCEngine(audio: audio, driver: FakeGridRTCDriver())
    let wish = demand(target: .init("grid-test:1:53:1"), microphoneEnabled: true)

    await rtc.setDemand(wish)
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    audioDriver.emit(.safetyPaused)
    try await eventuallyRTC { await audio.currentSnapshot().isSafetyPaused }
    audioDriver.emit(.listeningResumed)
    try await eventuallyRTC { await !audio.currentSnapshot().isSafetyPaused }
    #expect(await audio.currentSnapshot().captureLeaseCount == 0)

    await rtc.setDemand(wish)
    try await eventuallyRTC { await audio.currentSnapshot().captureLeaseCount == 1 }
  }

  @Test("paused audio is not mistaken for a silent friend until it resumes", arguments: [true, false])
  func pausedAudioNeverRebuildsTheRoom(soundReturns: Bool) async throws {
    let audioDriver = RTCFakeAudioDriver()
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)

    await rtc.setDemand(demand(target: .init("grid-test:1:52:1"), microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    audioDriver.emit(.safetyPaused)
    try await eventuallyRTC { await audio.currentSnapshot().isSafetyPaused }
    await driver.emitToCurrentRoom(.remoteAudioFlow(identity: "remote", state: .missing))
    for _ in 0 ..< 13 {
      try await Task.sleep(for: .milliseconds(100))
      #expect(await rtc.currentSnapshot().state == .connected(.init("grid-test:1:52:1")))
    }
    #expect(await driver.operations().filter { $0 == "connect:52" }.count == 1)

    audioDriver.emit(.listeningResumed)
    if soundReturns {
      // The next check can come before the driver has heard anything.
      try await Task.sleep(for: .milliseconds(1_200))
      await driver.emitToCurrentRoom(.remoteAudioFlow(identity: "remote", state: .flowing))
      try await Task.sleep(for: .seconds(3))
      #expect(await driver.operations().filter { $0 == "connect:52" }.count == 1)
    } else {
      try await eventuallyRTC(timeout: .seconds(8)) {
        await driver.operations().filter { $0 == "connect:52" }.count == 2
      }
    }
  }

  @Test("repeated room retirement does not accumulate local cleanup obligations")
  func repeatedLocalRetirementIsReaped() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .milliseconds(10)
    )
    let driver = FakeGridRTCDriver()
    var configuration = InlineRTCConfiguration.voice
    configuration.connection.retirementBarrierTimeout = 0.01
    configuration.connection.providerTeardownTimeout = 0.03
    configuration.connection.maxAbandonedProviderOperations = 2
    let rtc = GridRTCEngine(audio: audio, driver: driver, configuration: configuration)
    let target = InlineRTCSessionID("grid-test:1:39:1")

    for expectedCount in 1 ... 3 {
      await rtc.setDemand(demand(target: target, microphoneEnabled: false))
      try await eventuallyRTC(timeout: .seconds(4)) {
        await rtc.currentSnapshot().microphonePublicationState == .published
      }
      await rtc.setDemand(InlineRTCDemand())
      try await eventuallyRTC(timeout: .seconds(4)) {
        await driver.operations().filter { $0 == "quiesce-done:39" }.count == expectedCount
      }
      try await eventuallyRTC(timeout: .seconds(4)) {
        let snapshot = await rtc.currentSnapshot()
        let audioSnapshot = await audio.currentSnapshot()
        return snapshot.retiringRoomCount == 0
          && snapshot.failedLocalQuiescenceCount == 0
          && audioSnapshot.captureLeaseCount == 0
      }
    }
    #expect(await driver.operations().filter { $0 == "connect:39" }.count == 3)
    #expect(await driver.operations().filter { $0 == "quiesce:39" }.count == 3)
    #expect(await rtc.currentSnapshot().providerCircuitOpen == false)
  }

  @Test("microphone publication failure preserves the connected room")
  func publicationFailureDoesNotTearDownRoom() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(publishFailures: 1)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:31:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      guard snapshot.state == .connected(target) else { return false }
      if case .failed = snapshot.microphonePublicationState { return true }
      return false
    }

    #expect(await driver.operations().filter { $0 == "connect:31" }.count == 1)
    #expect(await driver.operations().contains("disconnect:31") == false)

    // A network recovery signal retries only the failed media substate.
    await rtc.networkBecameAvailable()
    try await eventuallyRTC {
      await rtc.currentSnapshot().microphonePublicationState == .published
    }
    #expect(await driver.operations().filter { $0 == "connect:31" }.count == 1)
    #expect(await driver.operations().contains("disconnect:31") == false)
  }

  @Test("repeated network and wake signals keep a healthy provider room intact")
  func healthyRecoverySignalsAreNondestructive() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:32:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(target)
        && snapshot.microphonePublicationState == .published
        && !snapshot.microphoneMuted
    }

    for _ in 0 ..< 100 {
      await rtc.networkBecameAvailable()
      await rtc.applicationDidWake()
    }
    try await Task.sleep(for: .milliseconds(30))

    let snapshot = await rtc.currentSnapshot()
    let operations = await driver.operations()
    #expect(snapshot.state == .connected(target))
    #expect(snapshot.reconnectCount == 0)
    #expect(operations.filter { $0 == "connect:32" }.count == 1)
    #expect(operations.filter { $0 == "publish:32:muted=true" }.count == 1)
    #expect(operations.filter { $0 == "mute:32:false" }.count == 1)
    #expect(operations.contains("disconnect:32") == false)
  }

  @Test("missing local PCM is visible and recovers without lying about publication")
  func localAudioFlowHealth() async throws {
    let audioDriver = RTCFakeAudioDriver()
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:37:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.microphonePublicationState == .published && !snapshot.microphoneMuted
    }
    await driver.emitToCurrentRoom(.localAudioFlow(.missing))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      guard snapshot.localAudioFlowState == .missing else { return false }
      if case .failed = snapshot.microphonePublicationState { return true }
      return false
    }
    try await eventuallyRTC { await audioDriver.operations().contains("recover") }

    await driver.emitToCurrentRoom(.localAudioFlow(.flowing))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.localAudioFlowState == .flowing
        && snapshot.microphonePublicationState == .published
        && snapshot.lastError == nil
    }
    #expect(await driver.operations().filter { $0 == "connect:37" }.count == 1)
  }

  @Test("sender-owned healthy AUHAL rebuilds RTC when outbound audio stops")
  func senderOwnedLocalAudioFailureRebuildsRTC() async throws {
    let audioDriver = RTCFakeAudioDriver(
      preparationRequiresRTCTransport: true,
      initiallyRecordingActive: true,
      recordingStartsWithMicrophoneSender: true
    )
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:47:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.microphonePublicationState == .published && !snapshot.microphoneMuted
    }
    await driver.emitToCurrentRoom(.localAudioFlow(.missing))

    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return await driver.operations().filter { $0 == "connect:47" }.count == 2
        && snapshot.state == .connected(target)
        && snapshot.microphonePublicationState == .published
        && !snapshot.microphoneMuted
    }
    #expect(await driver.operations().filter { $0 == "disconnect:47" }.count == 1)
    #expect(await audioDriver.operations().contains("recover") == false)
    #expect(await rtc.currentSnapshot().state == .connected(target))
  }

  @Test("missing remote PCM reconstructs the RTC room without restarting capture")
  func remoteAudioFlowHealth() async throws {
    let audioDriver = RTCFakeAudioDriver()
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:38:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await driver.emitToCurrentRoom(.remoteAudioFlow(identity: "remote", state: .missing))
    try await eventuallyRTC {
      await driver.operations().filter { $0 == "connect:38" }.count == 2
    }
    #expect(await audioDriver.operations().contains("recover") == false)
    #expect(await driver.operations().filter { $0 == "disconnect:38" }.count == 1)
    #expect(await rtc.currentSnapshot().state == .connected(target))
  }

  @Test("decoded remote PCM repairs stopped physical playout without replacing the room")
  func decodedPCMRepairsPhysicalPlayout() async throws {
    let audioDriver = RTCFakeAudioDriver()
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:42:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }
    await audioDriver.setPlayingActive(false)
    await driver.emitToCurrentRoom(.remoteAudioFramesObserved(identity: "remote"))
    try await eventuallyRTC { await audioDriver.operations().contains("recover-playout") }

    #expect(await driver.operations().filter { $0 == "connect:42" }.count == 1)
    #expect(await rtc.currentSnapshot().state == .connected(target))
  }

  @Test("denied microphone permission still allows a listen-only connection")
  func deniedPermissionConnectsListenOnly() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(current: .denied, requested: .denied)
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:32:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.state == .connected(target)
        && snapshot.microphonePublicationState == .waitingForPermission
    }

    #expect(await driver.operations().contains("connect:32"))
    #expect(await driver.operations().contains("publish:32:muted=true") == false)
  }

  @Test("mic intent changing during publication does not replace the room")
  func intentChangeDuringPublicationKeepsRoom() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver(blockedPublishRoomID: 32)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:32:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await driver.operations().contains("publish:32:muted=true") }
    await rtc.setDemand(demand(target: target, microphoneEnabled: false))
    await driver.releaseBlockedPublish()

    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.microphonePublicationState == .published && snapshot.microphoneMuted
    }
    let operations = await driver.operations()
    #expect(operations.filter { $0 == "connect:32" }.count == 1)
    #expect(operations.filter { $0 == "publish:32:muted=true" }.count == 1)
    #expect(operations.contains("disconnect:32") == false)
  }

  @Test(
    "process engine preserves command order and broadcasts coherent snapshots",
    arguments: [Duration.zero, .milliseconds(1_100)]
  )
  func processEngineMailbox(mirrorStartDelay: Duration) async throws {
    let rtcDriver = FakeGridRTCDriver()
    // This fixture must acknowledge stop/preparation, rather than the legacy
    // nil recording state that reports recording even after setPrepared(false).
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let engine = InlineRTCSession(
      audioDriver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver(),
      rtcDriver: rtcDriver,
      captureCooldown: .milliseconds(20)
    )
    let recorder = GridEngineSnapshotRecorder()
    let mirrorRecorder = GridEngineSnapshotRecorder()
    let snapshots = await engine.subscribe()
    let mirrorSnapshots = await engine.subscribe()
    let eventsTask = Task {
      for await snapshot in snapshots {
        guard !Task.isCancelled else { return }
        await recorder.append(snapshot)
      }
    }
    let mirrorEventsTask = Task {
      // A watch subscriber may be suspended while the runtime starts. Its
      // buffered latest projection must still reach it when consumption resumes.
      try? await Task.sleep(for: mirrorStartDelay)
      for await snapshot in mirrorSnapshots {
        guard !Task.isCancelled else { return }
        await mirrorRecorder.append(snapshot)
      }
    }
    defer {
      eventsTask.cancel()
      mirrorEventsTask.cancel()
    }

    func waitForPhase(
      _ phase: String,
      condition: @escaping @Sendable () async -> Bool
    ) async throws {
      // This test checks ordering and independent watch projections, not a
      // one-second observer scheduling guarantee. Keep failure bounded locally.
      do { try await eventuallyRTC(timeout: .seconds(5), condition: condition) }
      catch EventuallyRTCError.timedOut {
        throw ProcessEngineMailboxWaitError(
          phase: phase, first: await recorder.latestDescription(),
          mirror: await mirrorRecorder.latestDescription(), operations: await rtcDriver.operations(),
          audioOperations: await audioDriver.operationDiagnostics()
        )
      }
    }

    await engine.start()
    let target = InlineRTCSessionID("grid-test:1:40:1")
    engine.setDemand(demand(target: target, microphoneEnabled: false))

    // Reconnect exercises an established microphone publication. Transport
    // connection alone is emitted before that initial publication completes.
    try await waitForPhase("connected and microphone published on both subscribers") {
      let firstReceived = await recorder.containsRTCState(.connected(target))
      let secondReceived = await mirrorRecorder.containsRTCState(.connected(target))
      let firstPublished = await recorder.containsConnectedPublishedMicrophone(target)
      let secondPublished = await mirrorRecorder.containsConnectedPublishedMicrophone(target)
      return firstReceived && secondReceived && firstPublished && secondPublished
    }
    await rtcDriver.emitToCurrentRoom(.reconnecting(mode: .quick))
    try await waitForPhase("reconnecting on both subscribers") {
      let firstReceived = await recorder.containsRTCState(.reconnecting(target))
      let secondReceived = await mirrorRecorder.containsRTCState(.reconnecting(target))
      return firstReceived && secondReceived
    }

    // Rapid intent is submitted synchronously in caller order and reconciles
    // to the last value without caller-owned Tasks racing each other.
    engine.setDemand(demand(target: target, microphoneEnabled: true))
    engine.setDemand(demand(target: target, microphoneEnabled: false))
    try await waitForPhase("final microphone intent") {
      await rtcDriver.currentMutedState(roomID: 40) == true
    }

    engine.setDemand(InlineRTCDemand())
    _ = await engine.shutdown()
    #expect(await rtcDriver.operations().contains("disconnect-done:40"))
  }

  @Test("process engine opens a transport-gated ADM route only after connect")
  func processEngineInitializesTransportBeforeAudio() async throws {
    let audioDriver = RTCFakeAudioDriver(
      preparationRequiresRTCTransport: true,
      initiallyRecordingActive: false,
      inputRouteStartsRecording: true
    )
    let rtcDriver = FakeGridRTCDriver(blockedRoomID: 44)
    let engine = InlineRTCSession(
      audioDriver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver(),
      rtcDriver: rtcDriver,
      captureCooldown: .milliseconds(20)
    )
    let target = InlineRTCSessionID("grid-test:1:44:1")

    await engine.start()
    engine.setDemand(demand(target: target, microphoneEnabled: true))

    try await eventuallyRTC { await rtcDriver.operations().contains("connect:44") }
    let blockedAudioOperations = await audioDriver.operations()
    #expect(blockedAudioOperations.contains("input:automatic") == false)
    #expect(blockedAudioOperations.contains("prepared:true") == false)

    await rtcDriver.releaseBlockedConnect()
    try await eventuallyRTC {
      let connected = await rtcDriver.operations().contains("connect:44")
      let routed = await audioDriver.operations().contains("input:automatic")
      return connected && routed
    }
    let audioOperations = await audioDriver.operations()
    #expect(audioOperations.contains("input:automatic"))
    #expect(audioOperations.contains("prepared:true") == false)
  }

  @Test("duplicate LiveKit reconnect events count one completed recovery")
  func duplicateReconnectEventsCountOneRecovery() async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:42:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphonePublicationState == .published }

    await driver.emitToCurrentRoom(.reconnecting(mode: .quick))
    await driver.emitToCurrentRoom(.reconnecting(mode: .quick))
    try await eventuallyRTC {
      let rtcSnapshot = await rtc.currentSnapshot()
      return rtcSnapshot.state == .reconnecting(target)
    }

    await driver.emitToCurrentRoom(.reconnected(mode: .quick))
    await driver.emitToCurrentRoom(.reconnected(mode: .quick))
    try await eventuallyRTC {
      let rtcSnapshot = await rtc.currentSnapshot()
      return rtcSnapshot.state == .connected(target)
    }
    #expect(await rtc.currentSnapshot().reconnectCount == 1)
  }

  @Test("a full reconnect restores the user's microphone choice after republishing", arguments: [true, false])
  func fullReconnectWaitsForMicrophoneRepublish(enabled: Bool) async throws {
    let audio = GridAudioEngine(
      driver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver()
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:43:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: enabled))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.microphonePublicationState == .published && snapshot.microphoneMuted == !enabled
    }
    let initialPublishCount = await driver.operations().filter { $0 == "publish:43:muted=true" }.count

    await driver.emitToCurrentRoom(.reconnecting(mode: .full))
    await driver.emitToCurrentRoom(.reconnected(mode: .full))
    await driver.emitToCurrentRoom(.reconnected(mode: .full))
    try await eventuallyRTC {
      let rtcSnapshot = await rtc.currentSnapshot()
      return rtcSnapshot.state == .connected(target)
        && !rtcSnapshot.microphonePublished
    }

    // The SDK fork republishes the same intentionally-muted local track.
    await driver.emitToCurrentRoom(.localMicrophonePublished(muted: true))
    try await eventuallyRTC {
      let rtcSnapshot = await rtc.currentSnapshot()
      return rtcSnapshot.microphonePublicationState == .published
        && rtcSnapshot.microphoneMuted == !enabled
    }
    #expect(await rtc.currentSnapshot().reconnectCount == 1)
    #expect(await driver.operations().filter { $0 == "publish:43:muted=true" }.count == initialPublishCount)
  }

  @Test("shutdown starts a cold mailbox and acknowledges completion")
  func coldShutdown() async {
    let engine = InlineRTCSession(
      audioDriver: RTCFakeAudioDriver(),
      permissionDriver: TestGridMicrophonePermissionDriver(),
      rtcDriver: FakeGridRTCDriver(),
      captureCooldown: .milliseconds(20)
    )

    _ = await engine.shutdown()
  }

  @Test("permission prompt never blocks room demand or listen-only connection")
  func permissionPromptDoesNotBlockConnection() async throws {
    let permission = BlockingGridMicrophonePermissionDriver()
    let rtcDriver = FakeGridRTCDriver()
    let engine = InlineRTCSession(
      audioDriver: RTCFakeAudioDriver(),
      permissionDriver: permission,
      rtcDriver: rtcDriver,
      captureCooldown: .milliseconds(20)
    )
    let recorder = GridEngineSnapshotRecorder()
    let snapshots = await engine.subscribe()
    let eventsTask = Task {
      for await snapshot in snapshots {
        guard !Task.isCancelled else { return }
        await recorder.append(snapshot)
      }
    }
    defer { eventsTask.cancel() }

    await engine.start()
    engine.requestMicrophonePermission()
    try await eventuallyRTC { await permission.hasStartedRequest() }

    let target = InlineRTCSessionID("grid-test:1:41:1")
    engine.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC {
      await recorder.containsRTCState(.connected(target))
    }
    #expect(await rtcDriver.operations().contains("connect:41"))
    #expect(await rtcDriver.operations().contains("publish:41:muted=true") == false)

    await permission.resolve(.authorized)
    try await eventuallyRTC {
      await rtcDriver.operations().contains("publish:41:muted=true")
    }
  }

  @Test("a recording conflict preserves desired Grid admission for a later retry")
  func mediaOwnershipConflictRetriesDesiredAdmission() async throws {
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false, mediaAdmissionBlocked: true)
    let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:70:1")
    await rtc.setDemand(demand(target: target, microphoneEnabled: false, microphoneCapturePrepared: false))
    try await eventuallyRTC {
      if case .failed(target, _) = await rtc.currentSnapshot().state { return true }
      return false
    }
    #expect(await driver.operations().contains("connect:70") == false)
    #expect(await audioDriver.operations().contains("prepared:true") == false)
    await audioDriver.allowMediaAdmission()
    await rtc.networkBecameAvailable()
    try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(target) }
    #expect(await audio.currentSnapshot().captureLeaseCount == 0)
    _ = await rtc.shutdown()
    _ = await audio.shutdown()
  }

  @Test("an authorized listen-only admission neither prepares nor publishes a microphone")
  func listenOnlyDoesNotCapture() async throws {
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:71:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false, microphoneCapturePrepared: false))
    try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(target) }
    #expect(await audio.currentSnapshot().captureLeaseCount == 0)
    #expect(await audioDriver.operations().contains("prepared:true") == false)
    #expect(await driver.operations().contains("publish:71:muted=true") == false)
    #expect(await rtc.currentSnapshot().microphonePublished == false)
    _ = await rtc.shutdown()
    _ = await audio.shutdown()
  }

  @Test("ordinary mute preserves explicit capture preparation until media demand ends")
  func warmMuteEndsWithDemand() async throws {
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let audio = GridAudioEngine(
      driver: audioDriver,
      permissionDriver: TestGridMicrophonePermissionDriver(),
      captureCooldown: .zero
    )
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:72:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true, microphoneCapturePrepared: true))
    try await eventuallyRTC {
      let snapshot = await rtc.currentSnapshot()
      return snapshot.microphonePublished && !snapshot.microphoneMuted
    }
    let prepares = await audioDriver.operations().filter { $0 == "prepared:true" }.count
    await rtc.setDemand(demand(target: target, microphoneEnabled: false, microphoneCapturePrepared: true))
    try await eventuallyRTC { await rtc.currentSnapshot().microphoneMuted }
    #expect(await audio.currentSnapshot().isPrepared)
    #expect(await audioDriver.operations().filter { $0 == "prepared:true" }.count == prepares)

    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC {
      let snapshot = await audio.currentSnapshot()
      return snapshot.captureLeaseCount == 0 && !snapshot.isRecording
    }
    #expect(await audioDriver.operations().contains("prepared:false"))
    _ = await rtc.shutdown()
    _ = await audio.shutdown()
  }

  @Test("permission completion after withdrawing admission cannot start capture")
  func permissionCompletionAfterWithdrawal() async throws {
    let permission = BlockingGridMicrophonePermissionDriver()
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let audio = GridAudioEngine(driver: audioDriver, permissionDriver: permission, captureCooldown: .zero)
    let driver = FakeGridRTCDriver()
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:73:1")
    let request = Task { await audio.requestMicrophonePermission() }
    try await eventuallyRTC { await permission.hasStartedRequest() }
    await rtc.setDemand(demand(target: target, microphoneEnabled: true, microphoneCapturePrepared: true))
    try await eventuallyRTC { await rtc.currentSnapshot().state == .connected(target) }
    await rtc.setDemand(InlineRTCDemand())
    await permission.resolve(.authorized)
    await request.value
    #expect(await audio.currentSnapshot().captureLeaseCount == 0)
    #expect(await audioDriver.operations().contains("prepared:true") == false)
    #expect(await driver.operations().contains("publish:73:muted=true") == false)
    _ = await rtc.shutdown()
    _ = await audio.shutdown()
  }

  @Test("an idle ADM cannot hand the session to a recorder while connect still owns provider work")
  func standaloneHandoffWaitsForSuspendedConnect() async throws {
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
    let driver = FakeGridRTCDriver(blockedRoomID: 74)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:74:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: false, microphoneCapturePrepared: false))
    try await eventuallyRTC { await driver.operations().contains("connect:74") }
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { await driver.operations().contains("quiesce-done:74") }
    #expect(!(await audioDriver.canAdmitStandaloneRecorder()))

    await driver.releaseBlockedConnect()
    try await eventuallyRTC { await audioDriver.canAdmitStandaloneRecorder() }
    #expect(!(await driver.operations().contains("publish:74:muted=true")))
    _ = await rtc.shutdown()
    _ = await audio.shutdown()
  }

  @Test("a retired microphone publication must return before standalone writer admission")
  func standaloneHandoffWaitsForSuspendedPublication() async throws {
    let audioDriver = RTCFakeAudioDriver(initiallyRecordingActive: false)
    let audio = GridAudioEngine(driver: audioDriver, permissionDriver: TestGridMicrophonePermissionDriver())
    let driver = FakeGridRTCDriver(blockedPublishRoomID: 75)
    let rtc = GridRTCEngine(audio: audio, driver: driver)
    let target = InlineRTCSessionID("grid-test:1:75:1")

    await rtc.setDemand(demand(target: target, microphoneEnabled: true))
    try await eventuallyRTC { await driver.operations().contains("publish:75:muted=true") }
    await rtc.setDemand(InlineRTCDemand())
    try await eventuallyRTC { await driver.operations().contains("quiesce:75") }
    #expect(!(await audioDriver.canAdmitStandaloneRecorder()))

    await driver.releaseBlockedPublish()
    try await eventuallyRTC { await audioDriver.canAdmitStandaloneRecorder() }
    _ = await rtc.shutdown()
    _ = await audio.shutdown()
  }

  private func demand(
    target: InlineRTCSessionID,
    microphoneEnabled: Bool,
    microphoneCapturePrepared: Bool = true,
    screenCaptureSource: InlineRTCScreenCaptureSource? = nil,
    screenShareQualityProfile: InlineRTCScreenShareQualityProfile = .automatic,
    outputVolume: Float = 1
  ) -> InlineRTCDemand {
    InlineRTCDemand(
      target: target,
      credentials: InlineRTCCredentials(
        target: target,
        serverURL: URL(string: "wss://grid.invalid")!,
        participantIdentity: "test",
        token: "token",
        expiresAt: Date().addingTimeInterval(60)
      ),
      microphoneEnabled: microphoneEnabled,
      microphoneCapturePrepared: microphoneCapturePrepared,
      screenCaptureSource: screenCaptureSource,
      screenShareQualityProfile: screenShareQualityProfile,
      outputVolume: outputVolume
    )
  }
}

private actor RTCFakeAudioDriver: GridAudioDriver {
  nonisolated let events: AsyncStream<GridAudioDriverEvent>
  private nonisolated let eventContinuation: AsyncStream<GridAudioDriverEvent>.Continuation
  nonisolated let preparationRequiresRTCTransport: Bool
  nonisolated let recordingStartsWithMicrophoneSender: Bool
  private var log: [String] = []
  private var playingActive = true
  private var mediaAdmissionBlocked: Bool
  private var mediaActive = false
  private var mediaEpoch: UInt64 = 0
  private var mediaQuiescent = true
  private var recordingActive: Bool?
  private let audioSession: InlineAudioSession?
  private let nativeAvailabilityTracksMediaDemand: Bool
  private let inputRouteStartsRecording: Bool
  private var configureFailuresRemaining: Int

  init(
    preparationRequiresRTCTransport: Bool = false,
    initiallyRecordingActive: Bool? = nil,
    inputRouteStartsRecording: Bool = false,
    configureFailures: Int = 0,
    recordingStartsWithMicrophoneSender: Bool = false,
    mediaAdmissionBlocked: Bool = false,
    audioSession: InlineAudioSession? = nil,
    nativeAvailabilityTracksMediaDemand: Bool = false
  ) {
    (events, eventContinuation) = AsyncStream.makeStream(of: GridAudioDriverEvent.self)
    self.preparationRequiresRTCTransport = preparationRequiresRTCTransport
    self.mediaAdmissionBlocked = mediaAdmissionBlocked
    self.audioSession = audioSession
    self.nativeAvailabilityTracksMediaDemand = nativeAvailabilityTracksMediaDemand
    if nativeAvailabilityTracksMediaDemand { playingActive = false }
    recordingActive = initiallyRecordingActive
    self.inputRouteStartsRecording = inputRouteStartsRecording
    configureFailuresRemaining = max(configureFailures, 0)
    self.recordingStartsWithMicrophoneSender = recordingStartsWithMicrophoneSender
  }

  nonisolated func emit(_ event: GridAudioDriverEvent) {
    eventContinuation.yield(event)
  }

  func configure(_: InlineRTCConfiguration) async throws {
    log.append("configure")
    if configureFailuresRemaining > 0 {
      configureFailuresRemaining -= 1
      throw FakeGridRTCDriverError.audioConfigureFailed
    }
  }

  func allowConfiguration() {
    configureFailuresRemaining = 0
  }

  func setMediaDemandActive(_ active: Bool, epoch: UInt64) async throws {
    if active, mediaAdmissionBlocked { throw FakeGridRTCDriverError.audioConfigureFailed }
    if epoch != mediaEpoch {
      mediaEpoch = epoch
      mediaQuiescent = false
    }
    mediaActive = active
    if nativeAvailabilityTracksMediaDemand, !active {
      playingActive = false
      recordingActive = false
    }
    log.append("media:\(active):\(epoch)")
    try await audioSession?.setGridDemandActive(active, epoch: epoch)
  }

  func mediaDidQuiesce(epoch: UInt64) async {
    guard epoch == mediaEpoch, !mediaActive else { return }
    mediaQuiescent = true
    log.append("quiescent:\(epoch)")
    await audioSession?.gridMediaDidQuiesce(epoch: epoch)
    if audioSession != nil { _ = await runtimeHealth() }
  }

  func canAdmitStandaloneRecorder() -> Bool { !mediaActive && mediaQuiescent }

  func allowMediaAdmission() { mediaAdmissionBlocked = false }

  func setPrepared(_ prepared: Bool) async throws {
    log.append("prepared:\(prepared)")
    if nativeAvailabilityTracksMediaDemand, prepared {
      guard mediaActive else { return }
      log.append("capture-open:\(mediaEpoch)")
      playingActive = true
    }
    if recordingActive != nil {
      recordingActive = prepared
    }
  }

  func resumeAfterTerminalShutdown() async {
    guard nativeAvailabilityTracksMediaDemand, mediaActive else { return }
    log.append("resume:\(mediaEpoch)")
    playingActive = true
  }

  func recordingIsActive() -> Bool { recordingActive ?? false }

  func recoverPreparedAudio(preserving _: AudioInputRouteTarget?) async throws {
    log.append("recover")
    if nativeAvailabilityTracksMediaDemand, !mediaActive { return }
  }

  func recoverPlayout(preserving _: AudioOutputRouteTarget?) async throws {
    log.append("recover-playout")
    if nativeAvailabilityTracksMediaDemand, !mediaActive { return }
    playingActive = true
  }

  func runtimeHealth() async -> GridAudioRuntimeHealth {
    if let audioSession {
      await audioSession.observeGridDirections(recording: recordingActive ?? false,
                                               playing: nativeAvailabilityTracksMediaDemand ? playingActive : mediaActive,
                                               nativeOperationsQuiescent: true, epoch: mediaEpoch)
    }
    return GridAudioRuntimeHealth(
      isEngineRunning: true,
      isRecording: recordingActive ?? true,
      isPlaying: nativeAvailabilityTracksMediaDemand || audioSession == nil ? playingActive : mediaActive,
      route: InlineRTCAudioRoute(
        currentInputID: "default",
        defaultInputID: "default",
        currentOutputID: "default",
        defaultOutputID: "default",
        inputDeviceCount: 1,
        outputDeviceCount: 1,
        isInputRouteValid: true,
        isOutputRouteValid: true
      )
    )
  }

  func applyInputRoute(
    _ target: AudioInputRouteTarget,
    restartPreparedAudio _: Bool
  ) async throws -> GridAudioInputRouteApplication {
    log.append("input:\(target.logDescription)")
    if inputRouteStartsRecording {
      recordingActive = true
    }
    return .committed
  }

  func inputDeviceInventory() async -> AudioInputDeviceInventory {
    AudioInputDeviceInventory(
      automaticDeviceID: "default",
      automaticDeviceName: "Default Microphone",
      devices: [],
      routeEpoch: 0
    )
  }

  func operations() -> [String] {
    log
  }

  func operationDiagnostics() -> String {
    let counts = log.reduce(into: [String: Int]()) { $0[$1, default: 0] += 1 }
    let summary = counts.keys.sorted().prefix(12).map { "\($0)=\(counts[$0] ?? 0)" }.joined(separator: ",")
    return "count=\(log.count) kinds=\(counts.count) counts=[\(summary)] suffix=\(Array(log.suffix(12)))"
  }

  func setPlayingActive(_ active: Bool) {
    playingActive = active
  }
}

/// Controlled native I/O beneath the real process authority. Room/provider
/// ownership and epoch arbitration stay in the production RTC/audio engines.
@MainActor
private func withRTCNativeCancellationDrain(
  backend: RTCProcessAudioBackend, _ operation: @MainActor () async throws -> Void
) async throws {
  try await withTaskCancellationHandler {
    try await operation()
    try Task.checkCancellation()
  } onCancel: {
    Task { await backend.drain() }
  }
}

private actor RTCProcessAudioBackend: InlineAudioSessionBackend {
  enum Operation: Equatable, Sendable {
    case activate(InlineAudioSession.Token), release(InlineAudioSession.Token)
  }
  private struct ReleaseFailure: Error {}
  private var log: [Operation] = []
  private var blocksRelease = false
  private var releaseContinuation: CheckedContinuation<Void, Error>?

  func activate(token: InlineAudioSession.Token, configuration _: InlineAudioSession.Configuration) async throws {
    log.append(.activate(token))
  }

  func release(token: InlineAudioSession.Token) async throws {
    log.append(.release(token))
    guard blocksRelease else { return }
    blocksRelease = false
    try await withCheckedThrowingContinuation { releaseContinuation = $0 }
  }

  func invalidate() async {}
  func operations() -> [Operation] { log }
  func blockNextRelease() { blocksRelease = true }
  func releaseIsBlocked() -> Bool { releaseContinuation != nil }

  func completeRelease(failing: Bool = false) {
    let continuation = releaseContinuation
    releaseContinuation = nil
    if failing { continuation?.resume(throwing: ReleaseFailure()) }
    else { continuation?.resume() }
  }

  func drain() {
    blocksRelease = false
    completeRelease()
  }
}

private actor FakeGridRTCDriver: GridRTCDriver {
  nonisolated let lifecycleEvents: AsyncStream<GridRTCLifecycleEventEnvelope>
  nonisolated let participantSnapshots: AsyncStream<GridRTCParticipantSnapshotEnvelope>
  private nonisolated let lifecycleContinuation: AsyncStream<GridRTCLifecycleEventEnvelope>.Continuation
  private nonisolated let participantContinuation:
    AsyncStream<GridRTCParticipantSnapshotEnvelope>.Continuation
  private var log: [String] = []
  private var roomIDs: [GridRTCRoomHandle: Int64] = [:]
  private var mostRecentRoom: GridRTCRoomHandle?
  private var mutedStates: [Int64: Bool] = [:]
  private let blockedRoomID: Int64?
  private let blockedPublishRoomID: Int64?
  private let blockedMuteRoomID: Int64?
  private let blockedScreenShareRoomID: Int64?
  private let blockedScreenShareSourceID: String?
  private let blockedScreenShareStopRoomID: Int64?
  private let failScreenShareStopRoomID: Int64?
  private let blockSilenceRoomID: Int64?
  private let blockDisconnectRoomID: Int64?
  private let blockLocalQuiescenceRoomID: Int64?
  private let localQuiescenceFailureRoomID: Int64?
  private var localQuiescenceFailuresRemaining: Int
  private let failingConnectRoomIDs: Set<Int64>
  private let disconnectDelay: Duration
  private var blockedConnectContinuations: [CheckedContinuation<Void, Never>] = []
  private var blockedConnectCallsRemaining: Int
  private var blockedPublishCallsRemaining: Int
  private var blockedMuteCallsRemaining: Int
  private var blockedScreenShareCallsRemaining: Int
  private var blockedScreenShareStopCallsRemaining: Int
  private var blockedPublishContinuations: [CheckedContinuation<Void, Never>] = []
  private var blockedMuteContinuations: [CheckedContinuation<Void, Never>] = []
  private var blockedScreenShareContinuations: [CheckedContinuation<Void, Never>] = []
  private var blockedSilenceContinuations: [CheckedContinuation<Void, Never>] = []
  private var blockedDisconnectContinuations: [Int64: [CheckedContinuation<Void, Never>]] = [:]
  private var blockedLocalQuiescenceContinuations: [CheckedContinuation<Void, Never>] = []
  private var localQuiescenceGateOpen = false
  private var publishFailuresRemaining: Int
  private var screenShareFailuresRemaining: Int
  private var activeScreenShareRoomIDs = Set<Int64>()
  private var locallyRetiringRooms = Set<GridRTCRoomHandle>()
  private var locallyQuiescedRooms = Set<GridRTCRoomHandle>()

  init(
    blockedRoomID: Int64? = nil,
    blockedConnectCalls: Int = .max,
    blockedPublishRoomID: Int64? = nil,
    blockedMuteRoomID: Int64? = nil,
    blockedScreenShareRoomID: Int64? = nil,
    blockedScreenShareSourceID: String? = nil,
    blockedScreenShareStopRoomID: Int64? = nil,
    failScreenShareStopRoomID: Int64? = nil,
    blockSilenceRoomID: Int64? = nil,
    blockDisconnectRoomID: Int64? = nil,
    blockLocalQuiescenceRoomID: Int64? = nil,
    localQuiescenceFailureRoomID: Int64? = nil,
    localQuiescenceFailures: Int = .max,
    failingConnectRoomIDs: Set<Int64> = [],
    publishFailures: Int = 0,
    screenShareFailures: Int = 0,
    disconnectDelay: Duration = .zero
  ) {
    let stream = AsyncStream.makeStream(
      of: GridRTCLifecycleEventEnvelope.self,
      bufferingPolicy: .bufferingNewest(16)
    )
    lifecycleEvents = stream.stream
    lifecycleContinuation = stream.continuation
    let participantStream = AsyncStream.makeStream(
      of: GridRTCParticipantSnapshotEnvelope.self,
      bufferingPolicy: .bufferingNewest(2)
    )
    participantSnapshots = participantStream.stream
    participantContinuation = participantStream.continuation
    self.blockedRoomID = blockedRoomID
    self.blockedPublishRoomID = blockedPublishRoomID
    self.blockedMuteRoomID = blockedMuteRoomID
    self.blockedScreenShareRoomID = blockedScreenShareRoomID
    self.blockedScreenShareSourceID = blockedScreenShareSourceID
    self.blockedScreenShareStopRoomID = blockedScreenShareStopRoomID
    self.failScreenShareStopRoomID = failScreenShareStopRoomID
    self.blockSilenceRoomID = blockSilenceRoomID
    self.blockDisconnectRoomID = blockDisconnectRoomID
    self.blockLocalQuiescenceRoomID = blockLocalQuiescenceRoomID
    self.localQuiescenceFailureRoomID = localQuiescenceFailureRoomID
    localQuiescenceFailuresRemaining = localQuiescenceFailures
    self.failingConnectRoomIDs = failingConnectRoomIDs
    blockedConnectCallsRemaining = blockedRoomID == nil ? 0 : max(blockedConnectCalls, 0)
    blockedPublishCallsRemaining = blockedPublishRoomID == nil ? 0 : 1
    blockedMuteCallsRemaining = blockedMuteRoomID == nil ? 0 : 1
    blockedScreenShareCallsRemaining = blockedScreenShareRoomID == nil ? 0 : 1
    blockedScreenShareStopCallsRemaining = blockedScreenShareStopRoomID == nil ? 0 : 1
    publishFailuresRemaining = publishFailures
    screenShareFailuresRemaining = screenShareFailures
    self.disconnectDelay = disconnectDelay
  }

  func makeRoom(configuration _: InlineRTCConfiguration) async throws -> GridRTCRoomHandle {
    let handle = GridRTCRoomHandle()
    log.append("make")
    return handle
  }

  func connect(_ room: GridRTCRoomHandle, credentials: InlineRTCCredentials) async throws {
    let roomID = credentials.target.testRoomID
    roomIDs[room] = roomID
    mostRecentRoom = room
    log.append("connect:\(roomID)")
    if failingConnectRoomIDs.contains(roomID) { throw FakeGridRTCDriverError.connectFailed }
    if blockedRoomID == roomID, blockedConnectCallsRemaining > 0 {
      blockedConnectCallsRemaining -= 1
      await withCheckedContinuation { continuation in
        blockedConnectContinuations.append(continuation)
      }
    }
  }

  func publishPreparedMicrophone(_ room: GridRTCRoomHandle, initiallyMuted: Bool) async throws {
    let roomID = roomIDs[room] ?? -1
    mutedStates[roomID] = initiallyMuted
    log.append("publish:\(roomID):muted=\(initiallyMuted)")
    if publishFailuresRemaining > 0 {
      publishFailuresRemaining -= 1
      throw FakeGridRTCDriverError.publishFailed
    }
    if blockedPublishRoomID == roomID, blockedPublishCallsRemaining > 0 {
      blockedPublishCallsRemaining -= 1
      await withCheckedContinuation { continuation in
        blockedPublishContinuations.append(continuation)
      }
    }
    if locallyRetiringRooms.contains(room) {
      lifecycleContinuation.yield(
        GridRTCLifecycleEventEnvelope(room: room, event: .retiredLocalMediaMutationReleased)
      )
    }
  }

  func setMicrophoneMuted(_ muted: Bool, in room: GridRTCRoomHandle) async throws {
    let roomID = roomIDs[room] ?? -1
    mutedStates[roomID] = muted
    log.append("mute:\(roomID):\(muted)")
    if blockedMuteRoomID == roomID, blockedMuteCallsRemaining > 0 {
      blockedMuteCallsRemaining -= 1
      await withCheckedContinuation { continuation in
        blockedMuteContinuations.append(continuation)
      }
    }
    if locallyRetiringRooms.contains(room) {
      lifecycleContinuation.yield(
        GridRTCLifecycleEventEnvelope(room: room, event: .retiredLocalMediaMutationReleased)
      )
    }
  }

  func screenCaptureSources() async throws -> [InlineRTCScreenCaptureSource] {
    []
  }

  func setScreenShare(
    _ source: InlineRTCScreenCaptureSource?,
    qualityProfile _: InlineRTCScreenShareQualityProfile,
    in room: GridRTCRoomHandle
  ) async throws {
    let roomID = roomIDs[room] ?? -1
    log.append("screen:\(roomID):\(source?.id ?? "off")")
    if screenShareFailuresRemaining > 0 {
      screenShareFailuresRemaining -= 1
      throw FakeGridRTCDriverError.screenShareFailed
    }
    if source == nil, failScreenShareStopRoomID == roomID {
      throw FakeGridRTCDriverError.screenShareFailed
    }
    if source != nil,
       blockedScreenShareRoomID == roomID,
       blockedScreenShareSourceID == nil || blockedScreenShareSourceID == source?.id,
       blockedScreenShareCallsRemaining > 0 {
      blockedScreenShareCallsRemaining -= 1
      await withCheckedContinuation { continuation in
        blockedScreenShareContinuations.append(continuation)
      }
    }
    if source == nil,
       blockedScreenShareStopRoomID == roomID,
       blockedScreenShareStopCallsRemaining > 0 {
      blockedScreenShareStopCallsRemaining -= 1
      await withCheckedContinuation { continuation in
        blockedScreenShareContinuations.append(continuation)
      }
    }
    if source == nil {
      activeScreenShareRoomIDs.remove(roomID)
    } else if !locallyQuiescedRooms.contains(room) {
      activeScreenShareRoomIDs.insert(roomID)
    }
  }

  func setOutputVolume(_ volume: Float, in room: GridRTCRoomHandle) async {
    let roomID = roomIDs[room] ?? -1
    log.append("volume:\(roomID):\(volume)")
  }

  func silence(_ room: GridRTCRoomHandle) async {
    let roomID = roomIDs[room] ?? -1
    mutedStates[roomID] = true
    log.append("silence:\(roomID)")
    if blockSilenceRoomID == roomID {
      await withCheckedContinuation { continuation in
        blockedSilenceContinuations.append(continuation)
      }
    }
  }

  func disconnect(_ room: GridRTCRoomHandle) async {
    let roomID = roomIDs[room] ?? -1
    log.append("disconnect:\(roomID)")
    if blockDisconnectRoomID == roomID {
      await withCheckedContinuation { continuation in
        blockedDisconnectContinuations[roomID, default: []].append(continuation)
      }
    }
    try? await Task.sleep(for: disconnectDelay)
    log.append("disconnect-done:\(roomID)")
  }

  func quiesceLocally(_ room: GridRTCRoomHandle) async -> GridLocalRoomQuiescenceReceipt {
    let roomID = roomIDs[room] ?? -1
    locallyRetiringRooms.insert(room)
    log.append("quiesce:\(roomID)")
    // Keep disconnect vocabulary for ordering assertions while avoiding the
    // provider-facing silence path that local quiescence intentionally bypasses.
    log.append("disconnect:\(roomID)")
    if blockLocalQuiescenceRoomID == roomID, !localQuiescenceGateOpen {
      await withCheckedContinuation { continuation in
        blockedLocalQuiescenceContinuations.append(continuation)
      }
    }
    try? await Task.sleep(for: disconnectDelay)
    if localQuiescenceFailureRoomID == roomID, localQuiescenceFailuresRemaining > 0 {
      localQuiescenceFailuresRemaining -= 1
      return GridLocalRoomQuiescenceReceipt(
        room: room,
        localResourcesReleased: false,
        microphonePublicationCount: 1,
        failures: ["injected local quiescence failure"]
      )
    }
    let localMediaMutationCount =
      (blockedPublishRoomID == roomID ? blockedPublishContinuations.count : 0)
      + (blockedMuteRoomID == roomID ? blockedMuteContinuations.count : 0)
    if localMediaMutationCount > 0 {
      return GridLocalRoomQuiescenceReceipt(
        room: room,
        localResourcesReleased: false,
        localMediaMutationCount: localMediaMutationCount,
        failures: ["injected retained local media mutation"]
      )
    }
    locallyQuiescedRooms.insert(room)
    activeScreenShareRoomIDs.remove(roomID)
    log.append("disconnect-done:\(roomID)")
    log.append("quiesce-done:\(roomID)")
    return GridLocalRoomQuiescenceReceipt(
      room: room,
      localResourcesReleased: true,
      failures: []
    )
  }

  private var reportsSignalJoined = false

  /// Report that signalling joined, so a stuck connect reads as ICE/publish.
  func setReportsSignalJoined(_ value: Bool) {
    reportsSignalJoined = value
  }

  func connectPhase(_: GridRTCRoomHandle) async -> GridRTCConnectPhase? {
    guard reportsSignalJoined else { return nil }
    return GridRTCConnectPhase(signalJoined: true, providerState: "connecting", serverRegion: nil)
  }

  func releaseBlockedConnect() {
    let continuations = blockedConnectContinuations
    blockedConnectContinuations.removeAll()
    continuations.forEach { $0.resume() }
  }

  func releaseBlockedPublish() {
    let continuations = blockedPublishContinuations
    blockedPublishContinuations.removeAll()
    continuations.forEach { $0.resume() }
  }

  func releaseBlockedMute() {
    let continuations = blockedMuteContinuations
    blockedMuteContinuations.removeAll()
    continuations.forEach { $0.resume() }
  }

  func releaseBlockedScreenShare() {
    let continuations = blockedScreenShareContinuations
    blockedScreenShareContinuations.removeAll()
    continuations.forEach { $0.resume() }
  }

  func releaseBlockedSilence() {
    let continuations = blockedSilenceContinuations
    blockedSilenceContinuations.removeAll()
    continuations.forEach { $0.resume() }
  }

  func releaseBlockedDisconnect(roomID: Int64) {
    let continuations = blockedDisconnectContinuations.removeValue(forKey: roomID) ?? []
    continuations.forEach { $0.resume() }
  }

  func localQuiescenceIsBlocked() -> Bool { !blockedLocalQuiescenceContinuations.isEmpty }

  func releaseBlockedLocalQuiescence() {
    localQuiescenceGateOpen = true
    let continuations = blockedLocalQuiescenceContinuations
    blockedLocalQuiescenceContinuations.removeAll()
    continuations.forEach { $0.resume() }
  }

  func operations() -> [String] {
    log
  }

  func currentMutedState(roomID: Int64) -> Bool? {
    mutedStates[roomID]
  }

  func isScreenShareActive(roomID: Int64) -> Bool {
    activeScreenShareRoomIDs.contains(roomID)
  }

  func emitToCurrentRoom(_ event: GridRTCLifecycleEvent) {
    guard let room = mostRecentRoom else { return }
    lifecycleContinuation.yield(GridRTCLifecycleEventEnvelope(room: room, event: event))
  }

  func emitParticipantsToCurrentRoom(_ participants: [InlineRTCParticipant]) {
    guard let room = mostRecentRoom else { return }
    participantContinuation.yield(
      GridRTCParticipantSnapshotEnvelope(room: room, participants: participants)
    )
  }

  func currentRoom() -> GridRTCRoomHandle? {
    mostRecentRoom
  }

  func emit(_ event: GridRTCLifecycleEvent, to room: GridRTCRoomHandle) {
    lifecycleContinuation.yield(GridRTCLifecycleEventEnvelope(room: room, event: event))
  }
}

private enum FakeGridRTCDriverError: Error {
  case audioConfigureFailed
  case connectFailed
  case publishFailed
  case screenShareFailed
}

private extension InlineRTCSessionID {
  var testRoomID: Int64 {
    let components = rawValue.split(separator: ":")
    guard components.count >= 2 else { return -1 }
    return Int64(components[components.count - 2]) ?? -1
  }
}

private actor GridEngineSnapshotRecorder {
  private var snapshots: [InlineRTCState] = []

  func append(_ snapshot: InlineRTCState) {
    snapshots.append(snapshot)
  }

  func latestDescription() -> String {
    guard let snapshot = snapshots.last else { return "no snapshots" }
    let audio = snapshot.audio
    return "count=\(snapshots.count) revision=\(snapshot.revision) state=\(snapshot.rtc.state) microphone=\(snapshot.rtc.microphonePublicationState) muted=\(snapshot.rtc.microphoneMuted) audio_state=\(audio.state) configured=\(audio.isConfigured) prepared=\(audio.isPrepared) recording=\(audio.isRecording) capture_healthy=\(audio.isCaptureHealthy) playing=\(audio.isPlaying) leases=\(audio.captureLeaseCount) mutation=\(audio.currentMutationKind ?? "none")"
  }

  func containsRTCState(_ state: InlineRTCConnectionState) -> Bool {
    snapshots.contains { $0.rtc.state == state }
  }

  func containsConnectedPublishedMicrophone(_ target: InlineRTCSessionID) -> Bool {
    snapshots.contains {
      $0.rtc.state == .connected(target) && $0.rtc.microphonePublicationState == .published
    }
  }
}

private struct ProcessEngineMailboxWaitError: Error, CustomStringConvertible {
  let phase: String
  let first: String
  let mirror: String
  let operations: [String]
  let audioOperations: String

  var description: String { "Mailbox wait failed: \(phase); first=\(first); mirror=\(mirror); operations=\(operations); audio_operations=\(audioOperations)" }
}

private enum EventuallyRTCError: Error {
  case timedOut
}

private func eventuallyRTC(
  timeout: Duration = .seconds(1),
  condition: @escaping @Sendable () async -> Bool
) async throws {
  let clock = ContinuousClock()
  let deadline = clock.now.advanced(by: timeout)
  while clock.now < deadline {
    if await condition() { return }
    try await Task.sleep(for: .milliseconds(5))
  }
  throw EventuallyRTCError.timedOut
}
