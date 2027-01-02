import Foundation
@testable import InlineGrid
import InlineProtocol
@testable import InlineRTC
@testable import RealtimeV2
import Testing

/// Taps, friends and the user's other device all change rooms while requests are delayed, lost on
/// the way there, lost on the way back, or refused. Whatever the order, the last tap must win: the
/// app and the server agree on the room, and the call follows.
///
/// Runs only when `GRID_STRESS_SEEDS` names the seeds, as in `GRID_STRESS_SEEDS=1-200`. The Grid
/// Stress workflow does that daily, and a failing seed replays the same choices.
@Suite(
  "Grid rooms in random order", .serialized, .timeLimit(.minutes(5)),
  .enabled(if: ProcessInfo.processInfo.environment["GRID_STRESS_SEEDS"] != nil, "runs daily in the Grid Stress workflow")
)
@MainActor
struct GridRoomServiceStressTests {
  nonisolated static let seeds: [UInt64] = {
    let wanted = ProcessInfo.processInfo.environment["GRID_STRESS_SEEDS"]?.split(separator: "-").compactMap { UInt64($0) }
    guard let first = wanted?.first, let last = wanted?.last, first <= last else { return Array(1 ... 12) }
    return Array(first ... last)
  }()

  @Test("the last tap always wins", arguments: seeds)
  func lastTapWins(seed: UInt64) async throws {
    var random = GridStressDice(seed: seed)
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(250))
    let server = GridStressServer(seed: seed &* 41, service: fixture.service)
    control.respond = { try await server.respond(to: $0) }
    let service = fixture.service
    var history: [String] = []
    do {
      try await fixture.seedAccount()
      try await fixture.goOnline()
      await service.load(spaceID: 42)
      try #require(await holds(within: .seconds(5)) { service.grids[42]?.rooms.count == 4 && service.callTransferEnabled })
      server.isCalm = false

      for _ in 0 ..< 45 {
        let room = Int64(random.roll(4) + 1)
        switch random.roll(14) {
          case 0 ..< 4:
            history.append("tap \(room)")
            service.join(roomID: room)
          case 4:
            history.append("leave")
            service.leaveCurrentRoom(spaceID: 42)
          case 5:
            history.append("resume here")
            service.moveCallHere()
          case 6:
            history.append("microphone")
            service.toggleMicrophone(spaceID: 42)
          case 7:
            history.append("other device joins \(room)")
            server.otherDeviceJoins(room)
          case 8 ..< 11:
            history.append("friend moves to \(room)")
            server.friendMoves(to: room)
          case 11:
            history.append("friend leaves")
            server.friendMoves(to: nil)
          case 12:
            history.append("heartbeat")
            Task { await service.handle(GridRoomLifecycleEvent.heartbeat) }
          default:
            history.append("connection drops")
            await service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
            try await Task.sleep(for: .milliseconds(random.roll(30)))
            Task { await service.handle(GridRoomLifecycleEvent.realtimeConnection(.connected)) }
        }
        if random.roll(2) == 0 { try await Task.sleep(for: .milliseconds(random.roll(45))) }
      }

      server.isCalm = true
      let last = Int64(random.roll(4) + 1)
      history.append("calm, friend in \(last), last tap \(last)")
      server.friendMoves(to: last)
      await service.handle(GridRoomLifecycleEvent.realtimeConnection(.connected))
      // Both apps show you in a room from the tap on, so it can't be tapped again until its answer is in.
      _ = await holds(within: .seconds(15)) { GridLocalCall(store: service).localRoomID != last || service.hasLocalAdmission }
      service.join(roomID: last)
      let joined = await holds(within: .seconds(15)) {
        server.ownRoom == last && service.currentSessionRoom?.id == last && service.hasLocalAdmission
          && service.media.connectionState == .connected && !service.membershipMutationInFlight
          && service.mediaSessionIdentity?.isEmpty == false
      }
      let engine = joined ? "" : await engineSummary(fixture.engine)
      #expect(joined, "seed \(seed): \(summary(service, server))\n\(engine)\n\(history)\n\(server.recentRequests)")
      let identity = await fixture.rtc.connectedIdentities.last
      #expect(identity == server.ownIdentity, "seed \(seed): the call must use the membership the server knows")

      service.leaveCurrentRoom(spaceID: 42)
      let left = await holds(within: .seconds(15)) {
        server.ownRoom == nil && service.currentSessionRoom == nil && !service.hasLocalAdmission
          && service.media.connectionState == .disconnected && !service.membershipMutationInFlight
      }
      #expect(left, "seed \(seed) after leaving: \(summary(service, server))\n\(history)\n\(server.recentRequests)")
      #expect(await holds(within: .seconds(3)) { await !fixture.audio.runtimeHealth().isRecording })
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  private func summary(_ service: GridRoomService, _ server: GridStressServer) -> String {
    """
    server room=\(server.ownRoom.map(String.init) ?? "none") shown=\(service.currentSessionRoom.map { String($0.id) } ?? "none") \
    admitted=\(service.hasLocalAdmission) asking=\(service.mediaSessionIdentity ?? "nothing") \
    media=\(service.media.connectionState) busy=\(service.membershipMutationInFlight) \
    call=\(service.currentCall.map { "\($0.roomID) here=\($0.ownedByCurrentSession)" } ?? "none") error=\(service.lastError ?? "none")
    """
  }

  private func engineSummary(_ engine: InlineRTCSession) async -> String {
    let report = await engine.diagnosticsReport()
    guard let state = report.state else { return "engine: no state yet" }
    return """
    engine rtc=\(state.rtc.state) error=\(state.rtc.lastError ?? "none") retiring=\(state.rtc.retiringRoomCount) \
    abandoned=\(state.rtc.abandonedProviderOperationCount) audio=\(state.audio.state) configured=\(state.audio.isConfigured) \
    prepared=\(state.audio.isPrepared) doing=\(state.audio.currentMutationKind ?? "nothing")
    \(report.events.suffix(12).map { String(describing: $0) }.joined(separator: "\n"))
    """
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

private struct GridStressDice {
  private var state: UInt64
  init(seed: UInt64) { state = seed &+ 0x9E37_79B9_7F4A_7C15 }

  mutating func roll(_ sides: Int) -> Int {
    state &+= 0x9E37_79B9_7F4A_7C15
    var value = state
    value = (value ^ (value >> 30)) &* 0xBF58_476D_1CE4_E5B9
    value = (value ^ (value >> 27)) &* 0x94D0_49BB_1331_11EB
    return Int((value ^ (value >> 31)) % UInt64(sides))
  }
}

/// The rules of `server/src/functions/grid.ts` for one person, one friend and four named rooms.
@MainActor
private final class GridStressServer {
  private struct Presence {
    var room: Int64
    var membershipID: String
    var callID: String
    var isThisDevice: Bool
    var microphoneEnabled = false
    var microphoneRevision: Int32 = 0
  }

  private struct Media {
    var generation: Int32 = 0
    var isActive = false
  }

  var isCalm = true
  private var dice: GridStressDice
  private weak var service: GridRoomService?
  private var presence: Presence?
  private var friendRoom: Int64?
  private var media: [Int64: Media] = [:]
  private var revision: Int64 = 1
  private var requests: [String] = []

  init(seed: UInt64, service: GridRoomService) {
    dice = GridStressDice(seed: seed)
    self.service = service
  }

  var recentRequests: String { requests.suffix(40).joined(separator: "\n") }
  var ownRoom: Int64? { presence?.isThisDevice == true ? presence?.room : nil }
  var ownIdentity: String? { presence.map { "inline-grid-user-1-\($0.membershipID)" } }

  func friendMoves(to room: Int64?) {
    let previous = friendRoom
    friendRoom = room
    reconcile([previous, room])
  }

  func otherDeviceJoins(_ room: Int64) {
    let previous = presence?.room
    presence = Presence(room: room, membershipID: UUID().uuidString.lowercased(), callID: UUID().uuidString.lowercased(), isThisDevice: false)
    reconcile([previous, room])
  }

  func respond(to transaction: any Transaction2) async throws -> RpcResult.OneOf_Result? {
    let input = GridAuthorityMembershipControl.input(of: transaction)
    let isRead = switch input {
      case .getGridHome, .getGrid, .getSpaceSettings: true
      default: false
    }
    try await travel()
    let request = Self.describe(input)
    if !isCalm, dice.roll(100) < 8 {
      requests.append("\(request) never arrived")
      throw TransactionError.commitOutcomeUnknownAfterReconnect
    }
    if !isCalm, !isRead, dice.roll(100) < 5 {
      requests.append("\(request) refused for no reason")
      throw Self.refusal
    }
    let result: RpcResult.OneOf_Result?
    do {
      result = try commit(input)
    } catch {
      requests.append("\(request) refused, membership is \(presence?.membershipID.prefix(4) ?? "none")")
      throw error
    }
    let outcome = "\(request) done, room \(presence?.room ?? 0) here=\(presence?.isThisDevice ?? false) membership \(presence?.membershipID.prefix(4) ?? "none")"
    try await travel()
    if !isCalm, dice.roll(100) < 12 {
      requests.append("\(outcome), answer lost")
      throw TransactionError.commitOutcomeUnknownAfterReconnect
    }
    requests.append(outcome)
    return result
  }

  private static func describe(_ input: RpcCall.OneOf_Input?) -> String {
    switch input {
      case .getSpaceSettings: "settings"
      case .getGridHome: "home"
      case .getGrid: "grid"
      case let .joinGridRoom(input): "join \(input.roomID) with \(input.expectedMembershipID.prefix(4))"
      case let .leaveGridRoom(input): "leave \(input.expectedRoomID) with \(input.expectedMembershipID.prefix(4))"
      case let .moveGridCallHere(input): "move here with \(input.expectedMembershipID.prefix(4))"
      case let .prepareGridConnection(input): "connection \(input.roomID) with \(input.expectedMembershipID.prefix(4))"
      case .setGridAvatarMicrophoneEnabled: "microphone"
      default: "unknown"
    }
  }

  private static let refusal = TransactionError.rpcError(.with {
    $0.errorCode = .badRequest
    $0.message = "Refused"
  })

  private func travel() async throws {
    // Now and then an answer takes longer than anyone waits for it.
    let isLost = !isCalm && dice.roll(100) < 3
    try await Task.sleep(for: .milliseconds(isLost ? 400 : dice.roll(isCalm ? 5 : 25)))
  }

  private func commit(_ input: RpcCall.OneOf_Input?) throws -> RpcResult.OneOf_Result? {
    switch input {
      case .getSpaceSettings:
        return .getSpaceSettings(.with { $0.settings = .with { $0.spaceID = 42
          $0.gridEnabled = true
        } })
      case .getGridHome:
        return .getGridHome(.with {
          $0.spaces = [.with { $0.spaceID = 42 }]
          $0.callTransferEnabled = true
          if let call { $0.currentCall = call }
        })
      case .getGrid:
        return .getGrid(.with {
          $0.grid = grid
          if let call { $0.currentCall = call }
        })
      case let .joinGridRoom(input):
        // The newest tap wins, whatever call the device last saw.
        claim(room: input.roomID, microphoneEnabled: input.microphoneEnabled, keepingCall: nil)
        return .joinGridRoom(.with {
          $0.grids = [grid]
          if let call { $0.currentCall = call }
          if let credentials { $0.connection = credentials }
        })
      case let .leaveGridRoom(input):
        if let presence, presence.isThisDevice, presence.room == input.expectedRoomID,
           presence.membershipID == input.expectedMembershipID {
          self.presence = nil
          reconcile([presence.room])
        }
        return .leaveGridRoom(.with {
          $0.grids = [grid]
          if let call { $0.currentCall = call }
        })
      case let .moveGridCallHere(input):
        // Any device may move the call while it lasts; a call that ended stays ended.
        let moves = presence?.callID == input.callID
        if moves, let presence { claim(room: presence.room, microphoneEnabled: false, keepingCall: presence.callID) }
        return .moveGridCallHere(.with {
          $0.grids = [grid]
          $0.moved = moves
          if let call { $0.currentCall = call }
          if moves, let credentials { $0.connection = credentials }
        })
      case let .prepareGridConnection(input):
        let isActive = ownRoom == input.roomID && presence?.membershipID == input.expectedMembershipID
          && media[input.roomID]?.generation == input.generation
        return .prepareGridConnection(.with {
          if isActive, let credentials { $0.connection = credentials }
          else { $0.unavailableReason = .notActive }
        })
      case let .setGridAvatarMicrophoneEnabled(input):
        if presence?.membershipID == input.expectedMembershipID, presence?.microphoneEnabled != input.enabled {
          presence?.microphoneEnabled = input.enabled
          presence?.microphoneRevision += 1
        }
        return .setGridAvatarMicrophoneEnabled(.with { $0.enabled = input.enabled })
      default:
        throw GridRoomAPIError.invalidResponse
    }
  }

  /// Moving to another room or device is a new membership; asking again for the same one is not.
  private func claim(room: Int64, microphoneEnabled: Bool, keepingCall callID: String?) {
    let previous = presence
    let isSame = previous?.room == room && previous?.isThisDevice == true
    presence = Presence(
      room: room,
      membershipID: isSame ? previous!.membershipID : UUID().uuidString.lowercased(),
      callID: callID ?? (isSame ? previous!.callID : UUID().uuidString.lowercased()),
      isThisDevice: true,
      microphoneEnabled: microphoneEnabled,
      microphoneRevision: isSame ? previous!.microphoneRevision : 0
    )
    reconcile([previous?.room, room])
  }

  /// A room has a call only while two people are in it, and every new call is a new generation.
  private func reconcile(_ rooms: [Int64?]) {
    revision += 1
    for room in Set(rooms.compactMap { $0 }) {
      let isActive = presence?.room == room && friendRoom == room
      var state = media[room] ?? Media()
      if isActive, !state.isActive { state.generation += 1 }
      state.isActive = isActive
      media[room] = state
    }
    announce()
  }

  private func announce() {
    let ready = credentials
    // A nudge can be lost. Asking again, on a heartbeat or a tap, is what repairs that.
    let isLost = !isCalm && dice.roll(100) < 20
    let delay = dice.roll(20)
    Task { [weak service] in
      try? await Task.sleep(for: .milliseconds(delay))
      guard !isLost, let service else { return }
      await service.handle(GridEvent.with { $0.changed = .with { $0.spaceIds = [42] } })
      if let ready {
        await service.handle(GridEvent.with { $0.connectionReady = .with { $0.credentials = ready } })
      }
    }
  }

  private var call: GridCurrentCall? {
    guard let presence else { return nil }
    return .with {
      $0.callID = presence.callID
      $0.membershipID = presence.membershipID
      $0.spaceID = 42
      $0.roomID = presence.room
      $0.ownedByCurrentSession = presence.isThisDevice
    }
  }

  private var credentials: GridConnectionCredentials? {
    guard let presence, presence.isThisDevice, let media = media[presence.room], media.isActive else { return nil }
    return .with {
      $0.connection = .with { $0.roomID = presence.room
        $0.generation = media.generation
      }
      $0.callID = presence.callID
      $0.membershipID = presence.membershipID
      $0.serverURL = "wss://grid.invalid"
      $0.participantIdentity = "inline-grid-user-1-\(presence.membershipID)"
      $0.token = "token"
      $0.expiresAt = Int64(Date().addingTimeInterval(300).timeIntervalSince1970)
    }
  }

  private var grid: InlineProtocol.Grid {
    .with {
      $0.spaceID = 42
      $0.enabled = true
      $0.callTransferEnabled = true
      $0.revision = revision
      if let presence { $0.currentRoomID = presence.room }
      $0.rooms = (Int64(1) ... 4).map { id in
        .with {
          $0.id = id
          $0.spaceID = 42
          $0.title = "Room \(id)"
          if let media = media[id], media.isActive {
            $0.connection = .with { $0.roomID = id
              $0.generation = media.generation
            }
          }
          if let presence, presence.room == id {
            $0.avatars.append(.with {
              $0.user = .with { $0.id = 1 }
              $0.membershipID = presence.membershipID
              $0.ownedByCurrentSession = presence.isThisDevice
              $0.microphoneEnabled = presence.microphoneEnabled
              $0.microphoneRevision = presence.microphoneRevision
            })
          }
          if friendRoom == id {
            $0.avatars.append(.with { $0.user = .with { $0.id = 2 }
              $0.membershipID = "friend"
            })
          }
        }
      }
    }
  }
}
