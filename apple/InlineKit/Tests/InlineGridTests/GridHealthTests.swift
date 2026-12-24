import Foundation
@testable import InlineGrid
import InlineProtocol
import InlineRTC
@testable import Logger
import Testing

/// Every try to reach people ends in exactly one event, and so does every call.
@Suite("Grid health events")
@MainActor
struct GridHealthTests {
  @MainActor
  private final class Probe {
    var now: TimeInterval = 100
    var events: [(name: String, data: [String: Any])] = []
    var samples: [InlineRTCDiagnosticsSample] = []
    private(set) lazy var health = GridHealth(
      record: { [weak self] in self?.events.append(($0, $1)) },
      clock: { [weak self] in self?.now ?? 0 },
      samples: { [weak self] in await self?.samples ?? [] }
    )

    var joins: [[String: Any]] { events.filter { $0.name == GridHealth.joinEvent }.map(\.data) }
    var calls: [[String: Any]] { events.filter { $0.name == GridHealth.callEvent }.map(\.data) }

    /// Joins a room with someone in it, with voice connected after `seconds`.
    func connect(after seconds: TimeInterval = 1, reconnectCount: Int = 0) {
      health.joinStarted(.join)
      health.isInRoom(alone: false)
      now += seconds
      health.mediaChanged(.init(isConnected: true, connectMilliseconds: 300, reconnectCount: reconnectCount))
    }

    func waitForCall() async throws {
      try await eventuallyGridAuthority { !self.calls.isEmpty }
    }
  }

  @Test("a tap is measured until you hear the room")
  func joinIsMeasuredFromTheTap() throws {
    let probe = Probe()
    probe.connect(after: 1.25)

    #expect(probe.joins.count == 1)
    let join = try #require(probe.joins.first)
    #expect(join["grid_entry"] as? String == "join")
    #expect(join["grid_outcome"] as? String == "connected")
    #expect(join["grid_stage"] as? String == "voice")
    #expect(join["duration_ms"] as? Int == 1_250)
    #expect(join["rtc_connect_ms"] as? Int == 300)
    #expect(join["retry_count"] as? Int == 0)

    probe.health.mediaChanged(.init(isConnected: true))
    probe.health.isInRoom(alone: false)
    #expect(probe.joins.count == 1)
  }

  @Test("an empty room is a finished join, and someone walking in is a new wait")
  func arrivalIsMeasuredOnItsOwn() {
    let probe = Probe()
    probe.health.joinStarted(.create)
    probe.health.joinRetried()
    probe.health.isInRoom(alone: true)
    probe.health.isInRoom(alone: true)
    #expect(probe.joins.map { $0["grid_outcome"] as? String } == ["alone"])
    #expect(probe.joins.first?["retry_count"] as? Int == 1)

    probe.now += 600
    probe.health.isInRoom(alone: false)
    probe.now += 0.5
    probe.health.mediaChanged(.init(isConnected: true))
    #expect(probe.joins.count == 2)
    #expect(probe.joins.last?["grid_entry"] as? String == "arrival")
    #expect(probe.joins.last?["duration_ms"] as? Int == 500)
  }

  @Test("failing, leaving and picking another room each end the wait once")
  func unfinishedJoins() {
    let probe = Probe()
    probe.health.joinStarted(.join)
    probe.health.joinStarted(.join)
    probe.health.joinFailed(.unreachable)
    probe.health.joinFailed(.refused)
    probe.health.joinStarted(.move)
    probe.health.left()
    probe.health.left()
    probe.health.joinStarted(.join)
    probe.health.isInRoom(alone: false)
    probe.health.steppedOut()
    probe.health.steppedOut()

    #expect(probe.joins.map { $0["grid_outcome"] as? String } == ["switched", "failed", "left", "lost"])
    #expect(probe.joins.map { $0["grid_stage"] as? String } == ["room", "room", "room", "voice"])
    #expect(probe.joins[1]["grid_failure"] as? String == "unreachable")
    #expect(probe.calls.isEmpty)
  }

  @Test("voice that never connects is told apart from an empty room")
  func voiceThatNeverConnects() {
    let probe = Probe()
    probe.health.joinStarted(.join)
    probe.health.isInRoom(alone: false)
    probe.now += 30
    probe.health.isInRoom(alone: true)
    #expect(probe.joins.count == 1)
    #expect(probe.joins.first?["grid_outcome"] as? String == "alone")
    #expect(probe.joins.first?["grid_stage"] as? String == "voice")
    #expect(probe.joins.first?["duration_ms"] as? Int == 30_000)

    probe.health.joinStarted(.join)
    probe.health.isInRoom(alone: true)
    #expect(probe.joins.last?["grid_stage"] as? String == "room")
  }

  @Test("a tap that could not start leaves the wait under way alone")
  func tapThatCouldNotStart() {
    let probe = Probe()
    probe.health.joinStarted(.join)
    probe.health.isInRoom(alone: false)
    probe.health.couldNotStart(.join)
    probe.now += 2
    probe.health.mediaChanged(.init(isConnected: true))
    #expect(probe.joins.map { $0["grid_outcome"] as? String } == ["failed", "connected"])
    #expect(probe.joins.last?["duration_ms"] as? Int == 2_000)
  }

  @Test("a call says how long it lasted, how often it dropped and for how long")
  func callCountsDrops() async throws {
    let probe = Probe()
    // Another call earlier in this run of the app already reconnected four times.
    probe.connect(reconnectCount: 4)
    probe.now += 10
    probe.health.mediaChanged(.init(reconnectCount: 4))
    probe.health.mediaChanged(.init(reconnectCount: 4))
    probe.now += 2
    probe.health.mediaChanged(.init(isConnected: true, reconnectCount: 5, isSomeoneSilent: true))
    probe.now += 48
    probe.health.mediaChanged(.init(isConnected: true, reconnectCount: 5))
    probe.health.left()
    try await probe.waitForCall()

    let call = try #require(probe.calls.first)
    #expect(call["grid_end"] as? String == "left")
    #expect(call["duration_ms"] as? Int == 60_000)
    #expect(call["reconnect_count"] as? Int == 1)
    #expect(call["down_ms"] as? Int == 2_000)
    #expect(call["remote_silent"] as? Bool == true)
    #expect(call["mic_silent"] as? Bool == false)
    #expect(call["audio_failed"] as? Bool == false)
  }

  @Test("a call that ends while it is down counts that time")
  func callEndsWhileDown() async throws {
    let probe = Probe()
    probe.connect()
    probe.now += 5
    probe.health.mediaChanged(.init())
    probe.now += 7
    probe.health.isInRoom(alone: true)
    try await probe.waitForCall()
    #expect(probe.calls.first?["grid_end"] as? String == "alone")
    #expect(probe.calls.first?["down_ms"] as? Int == 7_000)
  }

  @Test("picking another room ends the call as a switch, losing it ends it as lost")
  func callEndings() async throws {
    let switching = Probe()
    switching.connect()
    switching.health.joinStarted(.join)
    switching.health.steppedOut()
    try await switching.waitForCall()
    #expect(switching.calls.first?["grid_end"] as? String == "switched")
    // The pick itself is still under way.
    #expect(switching.joins.count == 1)

    let losing = Probe()
    losing.connect()
    losing.health.steppedOut()
    try await losing.waitForCall()
    #expect(losing.calls.first?["grid_end"] as? String == "lost")
  }

  @Test("quality averages the person heard worst and skips muted ones")
  func qualityAveragesSamples() {
    let quality = GridHealth.quality([
      Self.sample(roundTrip: 40, heard: [(false, 0, 1), (false, 4, 3), (true, 90, 90)]),
      Self.sample(roundTrip: 61, heard: [(false, 1, 0.25)]),
      Self.sample(roundTrip: nil, heard: []),
    ])
    #expect(quality["rtt_ms"] as? Double == 50.5)
    #expect(quality["loss_percent"] as? Double == 2.5)
    #expect(quality["concealed_percent"] as? Double == 1.6)
    #expect(GridHealth.quality([]).isEmpty)
  }

  @Test("every field and word survives the privacy allow-list")
  func vocabularyIsAllowed() async throws {
    for entry in GridHealth.Entry.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(entry.rawValue, for: "grid_entry"))
    }
    for outcome in GridHealth.JoinOutcome.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(outcome.rawValue, for: "grid_outcome"))
    }
    for failure in GridHealth.JoinFailure.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(failure.rawValue, for: "grid_failure"))
    }
    for stage in GridHealth.Stage.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(stage.rawValue, for: "grid_stage"))
    }
    for end in GridHealth.CallEnd.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(end.rawValue, for: "grid_end"))
    }

    let probe = Probe()
    probe.samples = [Self.sample(roundTrip: 40, heard: [(false, 1, 1)])]
    probe.connect()
    probe.health.left()
    probe.health.joinStarted(.join)
    probe.health.joinFailed(.refused)
    try await probe.waitForCall()
    for event in probe.events {
      #expect(PerformanceTrace.isHealthEvent(event.name))
      let sent = PerformanceTrace.privacySafeBreadcrumbProjection(
        message: event.name, category: event.name, data: event.data
      ).data
      #expect(Set(sent.keys) == Set(event.data.keys))
    }
  }

  // MARK: - Through the room service

  @Test("a tap on a room is one join, however often it is tapped, and leaving ends its call")
  func serviceReportsJoinAndCall() async throws {
    try await withService { fixture, control, probe in
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 8)
      control.succeed(0, with: Self.joined(fixture, roomID: 8, withSomeone: true))
      try await eventuallyGridAuthority { probe.joins.count == 2 }
      // The second tap was the same wait: only one join went out.
      #expect(control.submissions.count == 1)
      #expect(probe.joins.last?["grid_entry"] as? String == "join")
      #expect(probe.joins.last?["grid_outcome"] as? String == "connected")
      // The call it left to get here.
      try await eventuallyGridAuthority { probe.calls.count == 1 }
      #expect(probe.calls.first?["grid_end"] as? String == "switched")

      fixture.service.leaveCurrentRoom(spaceID: 42)
      try await eventuallyGridAuthority { probe.calls.count == 2 }
      #expect(probe.calls.last?["grid_end"] as? String == "left")
      #expect(probe.joins.count == 2)
    }
  }

  @Test("an empty room finishes the join without waiting for voice")
  func serviceReportsEmptyRoom() async throws {
    try await withService { fixture, control, probe in
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.succeed(0, with: Self.joined(fixture, roomID: 8, withSomeone: false))
      try await eventuallyGridAuthority { probe.joins.count == 2 }
      #expect(probe.joins.last?["grid_outcome"] as? String == "alone")
    }
  }

  @Test("a newer pick and a Cancel each end the wait they replace")
  func serviceReportsSwitchAndCancel() async throws {
    try await withService { fixture, control, probe in
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 9)
      #expect(probe.joins.last?["grid_outcome"] as? String == "switched")
      fixture.service.leaveCurrentRoom(spaceID: 42)
      #expect(probe.joins.last?["grid_outcome"] as? String == "left")
      #expect(probe.joins.count == 3)

      // The late answer belongs to a wait that is already over.
      control.succeed(0, with: Self.joined(fixture, roomID: 8, withSomeone: true))
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(probe.joins.count == 3)
    }
  }

  @Test("a join whose answer was lost is sent again as the same join")
  func serviceReportsLostReply() async throws {
    try await withService { fixture, control, probe in
      let before = fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9])
      serve(before, on: control)
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.loseReply(0)
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(probe.joins.count == 1)
      let joined = Self.joined(fixture, roomID: 8, withSomeone: true)
      serve(joined, on: control)
      control.succeed(1, with: joined)
      try await eventuallyGridAuthority { probe.joins.count == 2 }
      #expect(probe.joins.last?["grid_outcome"] as? String == "connected")
      #expect(probe.joins.last?["retry_count"] as? Int == 1)
    }
  }

  @Test("a join the server refuses is one failed join")
  func serviceReportsRefusal() async throws {
    try await withService { fixture, control, probe in
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority {
        control.submissions.indices.forEach { control.fail($0) }
        return !fixture.service.membershipMutationInFlight
      }
      #expect(probe.joins.count == 2)
      #expect(probe.joins.last?["grid_outcome"] as? String == "failed")
      #expect(probe.joins.last?["grid_failure"] as? String == "refused")
    }
  }

  @Test("a room that is already gone is a join that could not start")
  func serviceReportsMissingRoom() async throws {
    try await withService { fixture, control, probe in
      fixture.service.join(roomID: 404)
      #expect(probe.joins.last?["grid_failure"] as? String == "unavailable")
      // The call you were in is untouched.
      #expect(fixture.service.hasLocalAdmission)
      #expect(probe.calls.isEmpty)

      // Nor is a join on its way to the server.
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 404)
      #expect(probe.joins.count == 3)
      #expect(probe.joins.last?["grid_failure"] as? String == "unavailable")
      control.succeed(0, with: Self.joined(fixture, roomID: 8, withSomeone: true))
      try await eventuallyGridAuthority { probe.joins.count == 4 }
      #expect(probe.joins.last?["grid_outcome"] as? String == "connected")
    }
  }

  /// Starts in a call, which is the first join each test sees.
  private func withService(
    _ body: (GridAuthorityTestFixture, GridAuthorityMembershipControl, Probe) async throws -> Void
  ) async throws {
    let control = GridAuthorityMembershipControl()
    let probe = Probe()
    let fixture = GridAuthorityTestFixture(control: control, health: probe.health)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      try await eventuallyGridAuthority { probe.joins.count == 1 }
      #expect(probe.joins.first?["grid_outcome"] as? String == "connected")
      try await body(fixture, control, probe)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  private static func joined(
    _ fixture: GridAuthorityTestFixture, roomID: Int64, withSomeone: Bool
  ) -> GridRoomMutationResult {
    let base = fixture.claimResult(membershipID: "membership-b", revision: 2, extraRoomIDs: [8, 9])
    var grid = base.grids[0]
    let you = grid.rooms[0].avatars.first(where: \.ownedByCurrentSession)!
    let friend = grid.rooms[0].avatars.first(where: { !$0.ownedByCurrentSession })!
    grid.rooms[0].avatars.removeAll()
    let index = grid.rooms.firstIndex(where: { $0.id == roomID })!
    grid.rooms[index].avatars = withSomeone ? [you, friend] : [you]
    if withSomeone {
      grid.rooms[index].connection = .with {
        $0.roomID = roomID
        $0.generation = 4
      }
    }
    grid.currentRoomID = roomID
    var call = base.currentCall!
    call.roomID = roomID
    var credentials = base.credentials
    credentials?.connection = grid.rooms[index].connection
    return GridRoomMutationResult(grids: [grid], credentials: withSomeone ? credentials : nil, currentCall: call)
  }

  private static func sample(
    roundTrip: Double?, heard: [(muted: Bool, loss: Double, concealed: Double)]
  ) -> InlineRTCDiagnosticsSample {
    InlineRTCDiagnosticsSample(
      time: Date(),
      server: InlineRTCServerInfo(host: nil, region: nil, nodeID: nil, version: nil, roomSid: nil),
      localConnectionQuality: "good",
      publisher: InlineRTCTransportStats(
        roundTripMilliseconds: roundTrip, availableOutgoingKbps: nil, availableIncomingKbps: nil,
        local: nil, remote: nil, iceState: nil, dtlsState: nil
      ),
      subscriber: nil,
      outgoing: nil,
      incoming: heard.enumerated().map { index, person in
        InlineRTCIncomingAudioStats(
          participantIdentity: "person-\(index)", trackSid: "track-\(index)", muted: person.muted, codec: nil,
          bitrateKbps: nil, jitterMilliseconds: nil, lossPercent: person.loss, receiveBufferMilliseconds: nil,
          receiveBufferTargetMilliseconds: nil, concealedPercent: person.concealed, audioLevel: nil,
          packetsLostTotal: nil, packetsReceivedTotal: nil, connectionQuality: "good"
        )
      }
    )
  }
}
