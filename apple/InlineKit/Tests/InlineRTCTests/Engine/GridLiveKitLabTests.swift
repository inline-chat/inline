#if os(macOS)
import Foundation
import Testing

@testable import InlineRTC

/// Real calls against a LiveKit server on loopback, with an in-memory microphone and speaker.
///
/// Each scenario is something that happens to people: a friend walks in, a phone drops off the network,
/// the media node restarts. The session must end where the person last asked to be, without help.
@Suite("Grid LiveKit lab", .serialized, .enabled(if: GridLiveKitLab.isEnabled), .timeLimit(.minutes(10)))
struct GridLiveKitLabTests {
  private let session = GridLiveKitLab.session

  @Test("an empty room connects, then voice travels both ways")
  func voiceBothWays() async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:voice:1")

    let connect = try await enter(room, timeline: timeline)
    #expect(await GridLabServer.participants(in: room.rawValue) == ["me"])

    let listener = GridLabListener()
    try await listener.join(room)
    _ = listener.takePeak()
    try await Task.sleep(for: .seconds(1))
    #expect(listener.takePeak() < 0.001, "a muted microphone must stay silent")

    session.setDemand(demand(room, speaking: true))
    let heard = try await wait("our voice to arrive") { listener.takePeak() > 0.01 }
    await listener.room.disconnect()

    _ = GridLabAudio.shared.takePlayoutPeak()
    let friend = try GridLabSpeaker(room: room.rawValue)
    let played = try await wait("a friend's voice to play") { GridLabAudio.shared.takePlayoutPeak() > 0.01 }
    friend.leave()
    GridLiveKitLab.report("voice connect=\(connect) unmute_to_heard=\(heard) friend_start_to_played=\(played)")
    try await leave(timeline)
  }

  @Test("friends joining, leaving and vanishing never disturb our own connection")
  func friendsComeAndGo() async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:friends:1")
    try await enter(room, speaking: true, timeline: timeline)
    await timeline.mark()

    for round in 0 ..< 6 {
      let friend = try GridLabSpeaker(room: room.rawValue)
      try await wait("friend \(round) to be heard") { GridLabAudio.shared.takePlayoutPeak() > 0.01 }
      round.isMultiple(of: 2) ? friend.leave() : friend.crash()
    }
    #expect(await timeline.history() == [], "our connection must not change while friends come and go")
    #expect(await GridLabServer.participants(in: room.rawValue).contains("me"))
    let snapshot = try #require(await timeline.latest)
    #expect(snapshot.rtc.reconnectCount == 0)
    #expect(snapshot.rtc.microphonePublished && !snapshot.rtc.microphoneMuted)
    try await leave(timeline)
  }

  @Test("switching rooms quickly ends in the last one only")
  func rapidSwitching() async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    var random = GridLabRandom(seed: 7)
    let rooms = (0 ..< 5).map { InlineRTCSessionID("grid-lab:switch:\($0)") }

    for _ in 0 ..< 40 {
      let room = rooms.randomElement(using: &random)!
      session.setDemand(demand(room, speaking: Bool.random(using: &random)))
      try await Task.sleep(for: .milliseconds(Int.random(in: 0 ... 180, using: &random)))
    }
    session.setDemand(demand(rooms[3], speaking: true))
    let settled = try await wait("the last room") { await self.isLive(rooms[3], timeline, speaking: true) }
    let alone = try await wait("every other room to be empty") {
      for room in rooms where room != rooms[3] {
        guard await GridLabServer.participants(in: room.rawValue).isEmpty else { return false }
      }
      return true
    }
    #expect(await GridLabServer.participants(in: rooms[3].rawValue) == ["me"])
    GridLiveKitLab.report("switching settled=\(settled) other_rooms_empty=\(alone)")
    try await leave(timeline)
  }

  @Test("a network stall heals by itself", arguments: [4, 12, 35])
  func stall(seconds: Int) async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:stall:\(seconds)")
    try await enter(room, speaking: true, timeline: timeline)
    await timeline.mark()

    server.freeze()
    try await Task.sleep(for: .seconds(seconds))
    server.thaw()
    let friend = try GridLabSpeaker(room: room.rawValue)
    _ = GridLabAudio.shared.takePlayoutPeak()
    let back = try await wait("sound after the stall", seconds: 45) {
      guard await self.isLive(room, timeline, speaking: true) else { return false }
      return GridLabAudio.shared.takePlayoutPeak() > 0.01
    }
    friend.leave()
    GridLiveKitLab.report("stall=\(seconds)s recovered=\(back) states=\(await timeline.history())")
    try await leave(timeline)
  }

  /// Past 40 seconds our own recovery takes over from LiveKit's.
  @Test("a restarted media server brings the call back", arguments: [2, 20, 50])
  func serverRestart(downtime: Int) async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:restart:\(downtime)")
    try await enter(room, speaking: true, timeline: timeline)
    await timeline.mark()

    server.kill()
    try await Task.sleep(for: .seconds(downtime))
    try await server.start()
    let back = try await wait("the call after a restart", seconds: 60) {
      guard await self.isLive(room, timeline, speaking: true) else { return false }
      return await GridLabServer.participants(in: room.rawValue) == ["me"]
    }
    GridLiveKitLab.report("restart downtime=\(downtime)s recovered=\(back) states=\(await timeline.history())")
    try await leave(timeline)
  }

  /// Cutting the server off in the middle of a reconnect is what makes LiveKit give up on one.
  @Test("a server that keeps dropping out never leaves a silent call", arguments: [UInt64(1), 2, 3])
  func flappingServer(seed: UInt64) async throws {
    var random = GridLabRandom(seed: seed)
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:flapping:\(seed)")
    try await enter(room, speaking: true, timeline: timeline)
    await timeline.mark()
    for _ in 0 ..< 6 {
      server.kill()
      try await Task.sleep(for: .milliseconds(Int.random(in: 0 ... 1_500, using: &random)))
      try await server.start()
      try await Task.sleep(for: .milliseconds(Int.random(in: 100 ... 2_500, using: &random)))
      if Bool.random(using: &random) {
        server.freeze()
        try await Task.sleep(for: .milliseconds(Int.random(in: 200 ... 3_000, using: &random)))
        server.thaw()
      }
    }
    let listener = GridLabListener()
    try await listener.join(room)
    _ = listener.takePeak()
    let back = try await wait("our voice after the server settles (seed \(seed))", seconds: 45) {
      listener.takePeak() > 0.01
    }
    await listener.room.disconnect()
    GridLiveKitLab.report("flapping seed=\(seed) recovered=\(back) changes=\(await timeline.history().count)")
    try await leave(timeline)
  }

  @Test("joining while the server is down connects once it is up, and a new pick does not inherit the wait")
  func joinWhileDown() async throws {
    let server = GridLabServer()
    let timeline = GridLabTimeline(session)
    let first = InlineRTCSessionID("grid-lab:down:1")
    let second = InlineRTCSessionID("grid-lab:down:2")
    session.setDemand(demand(first))
    try await wait("several failed attempts", seconds: 60) { await (timeline.latest?.rtc.recoveryAttempt ?? 0) >= 4 }
    let state = await timeline.latest?.rtc.state
    try await server.start()
    session.setDemand(demand(second))
    let connected = try await wait("the new pick", seconds: 60) { await self.isLive(second, timeline) }
    GridLiveKitLab.report("down state_before=\(String(describing: state)) new_pick_connected=\(connected)")
    #expect(connected < .seconds(3), "a fresh pick must try at once")
    try await leave(timeline)
  }

  @Test("being removed by the server reconnects while we still want the room")
  func removedByServer() async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:removed:1")
    try await enter(room, speaking: true, timeline: timeline)
    await timeline.mark()
    await GridLabServer.remove("me", from: room.rawValue)
    try await wait("the drop to be noticed") { await !self.isLive(room, timeline, speaking: true) }
    let back = try await wait("the room again", seconds: 30) {
      guard await self.isLive(room, timeline, speaking: true) else { return false }
      return await GridLabServer.participants(in: room.rawValue) == ["me"]
    }
    GridLiveKitLab.report("removed recovered=\(back) states=\(await timeline.history())")
    try await leave(timeline)
  }

  @Test("an expired token is replaced, and the call comes back")
  func expiredToken() async throws {
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let room = InlineRTCSessionID("grid-lab:expiry:1")
    session.setDemand(demand(room, speaking: true, lifetime: 9))
    try await wait("the room") { await self.isLive(room, timeline, speaking: true) }
    try await Task.sleep(for: .seconds(10))
    #expect(await isLive(room, timeline, speaking: true), "an expired token must not end a live call")
    await timeline.mark()
    server.kill()
    try await server.start()
    try await Task.sleep(for: .seconds(3))
    session.setDemand(demand(room, speaking: true))
    let back = try await wait("the call on a new token", seconds: 45) {
      await self.isLive(room, timeline, speaking: true)
    }
    GridLiveKitLab.report("expired recovered=\(back) states=\(await timeline.history())")
    try await leave(timeline)
  }

  @Test("random use and a misbehaving network always settle on the last wish")
  func soak() async throws {
    let environment = ProcessInfo.processInfo.environment
    let seconds = Int(environment["GRID_LIVEKIT_SOAK_SECONDS"] ?? "") ?? 60
    let seed = UInt64(environment["GRID_LIVEKIT_SOAK_SEED"] ?? "") ?? UInt64.random(in: 1 ... 9_999)
    var random = GridLabRandom(seed: seed)
    let server = GridLabServer()
    try await server.start()
    let timeline = GridLabTimeline(session)
    let rooms = (0 ..< 4).map { InlineRTCSessionID("grid-lab:soak-\(seed):\($0)") }
    var friends: [GridLabSpeaker] = []
    var log: [String] = []
    var wish: (room: InlineRTCSessionID, speaking: Bool)?
    let deadline = ContinuousClock.now + .seconds(seconds)

    while ContinuousClock.now < deadline {
      switch Int.random(in: 0 ..< 100, using: &random) {
      case 0 ..< 35:
        let room = rooms.randomElement(using: &random)!
        wish = (room, wish?.speaking ?? true)
        log.append("pick \(room.rawValue.suffix(1))")
      case 35 ..< 60:
        if let current = wish { wish = (current.room, !current.speaking) }
        log.append("mic \(wish?.speaking ?? false)")
      case 60 ..< 68:
        wish = nil
        log.append("leave")
      case 68 ..< 80:
        if friends.count < 2 { friends.append(try GridLabSpeaker(room: rooms.randomElement(using: &random)!.rawValue)) }
        else { friends.removeFirst().crash() }
        log.append("friends \(friends.count)")
      case 80 ..< 86:
        session.networkBecameAvailable()
        log.append("network")
      case 86 ..< 90:
        session.applicationDidWake()
        log.append("wake")
      case 90 ..< 96:
        server.freeze()
        try await Task.sleep(for: .milliseconds(Int.random(in: 200 ... 4_000, using: &random)))
        server.thaw()
        log.append("stall")
      default:
        server.kill()
        try await Task.sleep(for: .milliseconds(Int.random(in: 0 ... 2_000, using: &random)))
        try await server.start()
        log.append("restart")
      }
      session.setDemand(wish.map { demand($0.room, speaking: $0.speaking) } ?? InlineRTCDemand())
      try await Task.sleep(for: .milliseconds(Int.random(in: 0 ... 1_500, using: &random)))
    }
    friends.forEach { $0.crash() }

    let last = rooms[Int.random(in: 0 ..< rooms.count, using: &random)]
    session.setDemand(demand(last, speaking: true))
    let recent = log.suffix(12).joined(separator: ", ")
    let settled = try await wait("the last wish (seed \(seed): \(recent))", seconds: 45) {
      await self.isLive(last, timeline, speaking: true)
    }
    try await wait("only that room (seed \(seed): \(recent))", seconds: 30) {
      for room in rooms {
        let mine = await GridLabServer.participants(in: room.rawValue).filter { $0 == "me" }
        guard mine.count == (room == last ? 1 : 0) else { return false }
      }
      return true
    }
    let listener = GridLabListener()
    try await listener.join(last)
    let heard = try await wait("our voice after the soak (seed \(seed))") { listener.takePeak() > 0.01 }
    await listener.room.disconnect()
    let most = GridLabAudio.shared.most
    #expect(most.inputs <= 1 && most.outputs <= 1, "two audio units for one direction: \(most)")
    GridLiveKitLab.report("soak seed=\(seed) steps=\(log.count) settled=\(settled) heard=\(heard)")
    try await leave(timeline)
  }

  // MARK: - Helpers

  private func demand(
    _ room: InlineRTCSessionID, speaking: Bool = false, lifetime: TimeInterval = 300
  ) -> InlineRTCDemand {
    InlineRTCDemand(
      target: room,
      credentials: GridLabServer.credentials(room, identity: "me", lifetime: lifetime),
      microphoneEnabled: speaking,
      microphoneCapturePrepared: true
    )
  }

  /// Connected where we want to be, with the microphone the way we want it and really sending.
  private func isLive(
    _ room: InlineRTCSessionID, _ timeline: GridLabTimeline, speaking: Bool = false
  ) async -> Bool {
    guard let rtc = await timeline.latest?.rtc, rtc.state == .connected(room) else { return false }
    return rtc.microphonePublished && rtc.microphoneMuted == !speaking
      && (!speaking || rtc.localAudioFlowState == .flowing)
  }

  @discardableResult
  private func enter(
    _ room: InlineRTCSessionID, speaking: Bool = false, timeline: GridLabTimeline
  ) async throws -> Duration {
    session.setDemand(demand(room, speaking: speaking))
    return try await wait("room \(room.rawValue)") { await self.isLive(room, timeline, speaking: speaking) }
  }

  /// Leaving must give everything back: no room, no lease, no running microphone.
  private func leave(_ timeline: GridLabTimeline) async throws {
    session.setDemand(InlineRTCDemand())
    try await wait("everything to be released") {
      guard let state = await timeline.latest else { return false }
      return state.rtc.state == .idle && state.rtc.activeRoomCount == 0 && state.rtc.retiringRoomCount == 0
        && state.rtc.failedLocalQuiescenceCount == 0 && state.audio.captureLeaseCount == 0
        && GridLabAudio.shared.running.inputs == 0
    }
  }

  @discardableResult
  private func wait(
    _ what: String, seconds: Int = 15, until condition: () async throws -> Bool
  ) async throws -> Duration {
    let started = ContinuousClock.now
    while ContinuousClock.now < started + .seconds(seconds) {
      if try await condition() { return ContinuousClock.now - started }
      try await Task.sleep(for: .milliseconds(20))
    }
    let state = await session.diagnosticsReport()
    GridLiveKitLab.report("TIMEOUT \(what) state=\(String(describing: state).prefix(1_500))")
    throw GridLabError.timedOut(what)
  }
}

/// Repeatable randomness, so a failing run can be replayed from its seed.
struct GridLabRandom: RandomNumberGenerator {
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
#endif
