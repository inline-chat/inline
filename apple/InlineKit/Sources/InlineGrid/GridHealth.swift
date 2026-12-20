import Foundation
import InlineRTC
import Logger

/// How well Grid works for people: one event when a try to reach someone ends, and one when a call
/// ends. Carries times, counts and fixed words, never who was in a room or which room it was.
@MainActor
final class GridHealth {
  /// What started the wait: a tap, the app returning you to your room, or someone walking in.
  enum Entry: String, CaseIterable { case join, create, move, resume, arrival }

  enum JoinOutcome: String, CaseIterable {
    /// Voice is connected.
    case connected
    /// You are in, and nobody else is there.
    case alone
    case failed
    /// You left, or picked another room, before it finished.
    case left, switched
    /// The room was taken away before voice connected.
    case lost
  }

  enum JoinFailure: String, CaseIterable {
    case refused, unreachable
    /// It could not start, such as when the room is already gone.
    case unavailable
  }

  /// What the wait was for when it ended.
  enum Stage: String, CaseIterable {
    /// The server's answer.
    case room
    /// Voice, with someone already in the room.
    case voice
  }

  enum CallEnd: String, CaseIterable {
    case left, switched
    /// Everyone else left.
    case alone
    /// Another device took the call, or the room was taken away.
    case lost
  }

  struct Media: Equatable {
    var isConnected = false
    var connectMilliseconds: Int?
    /// The engine's count since the app started, not this call's.
    var reconnectCount = 0
    var isMicrophoneSilent = false
    var isSomeoneSilent = false
    var hasAudioFailed = false
  }

  typealias Record = @MainActor (_ event: String, _ data: [String: Any]) -> Void

  static let joinEvent = "grid.join"
  static let callEvent = "grid.call"

  private struct Join {
    let entry: Entry
    let startedAt: TimeInterval
    var retries = 0
    /// The server has you in the room with someone; what is left is voice.
    var isInRoom = false
  }

  private struct Call {
    let startedAt: TimeInterval
    let earlierReconnects: Int
    var reconnects = 0
    var drops = 0
    var droppedAt: TimeInterval?
    var downTime: TimeInterval = 0
    var wasMicrophoneSilent = false
    var wasSomeoneSilent = false
    var didAudioFail = false
  }

  private let record: Record
  private let clock: () -> TimeInterval
  private let samples: () async -> [InlineRTCDiagnosticsSample]
  private var join: Join?
  private var call: Call?

  init(
    record: @escaping Record = GridHealth.send,
    clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    samples: @escaping () async -> [InlineRTCDiagnosticsSample] = { [] }
  ) {
    self.record = record
    self.clock = clock
    self.samples = samples
  }

  // MARK: - What the person does

  func joinStarted(_ entry: Entry) {
    finishJoin(.switched)
    join = Join(entry: entry, startedAt: clock())
  }

  func joinRetried() {
    join?.retries += 1
  }

  func joinFailed(_ failure: JoinFailure) {
    finishJoin(.failed, data: ["grid_failure": failure.rawValue])
  }

  /// The tap changed nothing, so a wait or a call under way goes on.
  func couldNotStart(_ entry: Entry) {
    report(
      Join(entry: entry, startedAt: clock()), .failed,
      data: ["grid_failure": JoinFailure.unavailable.rawValue]
    )
  }

  func left() {
    finishJoin(.left)
    endCall(.left)
  }

  // MARK: - What the room and the engine say

  func steppedOut() {
    // A pick steps out of the last room first, so one still at the server isn't over.
    let isSwitching = join?.isInRoom == false
    if !isSwitching { finishJoin(.lost) }
    endCall(isSwitching ? .switched : .lost)
  }

  func isInRoom(alone: Bool) {
    if alone {
      finishJoin(.alone)
      endCall(.alone)
    } else if join != nil {
      join?.isInRoom = true
    } else if call == nil {
      join = Join(entry: .arrival, startedAt: clock(), isInRoom: true)
    }
  }

  func mediaChanged(_ media: Media) {
    if media.isConnected, call == nil, join?.isInRoom == true {
      finishJoin(.connected, data: media.connectMilliseconds.map { ["rtc_connect_ms": $0] } ?? [:])
      call = Call(startedAt: clock(), earlierReconnects: media.reconnectCount)
    }
    guard var call else { return }
    call.reconnects = media.reconnectCount - call.earlierReconnects
    if media.isConnected {
      call.downTime += call.droppedAt.map { clock() - $0 } ?? 0
      call.droppedAt = nil
    } else if call.droppedAt == nil {
      call.drops += 1
      call.droppedAt = clock()
    }
    call.wasMicrophoneSilent = call.wasMicrophoneSilent || media.isMicrophoneSilent
    call.wasSomeoneSilent = call.wasSomeoneSilent || media.isSomeoneSilent
    call.didAudioFail = call.didAudioFail || media.hasAudioFailed
    self.call = call
  }

  // MARK: - Events

  private func finishJoin(_ outcome: JoinOutcome, data: [String: Any] = [:]) {
    guard let join else { return }
    self.join = nil
    report(join, outcome, data: data)
  }

  private func report(_ join: Join, _ outcome: JoinOutcome, data: [String: Any]) {
    record(Self.joinEvent, [
      "grid_entry": join.entry.rawValue,
      "grid_outcome": outcome.rawValue,
      "grid_stage": (join.isInRoom ? Stage.voice : .room).rawValue,
      "duration_ms": Self.milliseconds(clock() - join.startedAt),
      "retry_count": join.retries,
    ].merging(data) { _, new in new })
  }

  private func endCall(_ end: CallEnd) {
    guard let call else { return }
    self.call = nil
    let now = clock()
    let data: [String: Any] = [
      "grid_end": end.rawValue,
      "duration_ms": Self.milliseconds(now - call.startedAt),
      // The engine counts repairs a person may not notice; a room rebuild shows only as a drop.
      "reconnect_count": max(call.reconnects, call.drops),
      "down_ms": Self.milliseconds(call.downTime + (call.droppedAt.map { now - $0 } ?? 0)),
      "mic_silent": call.wasMicrophoneSilent,
      "remote_silent": call.wasSomeoneSilent,
      "audio_failed": call.didAudioFail,
    ]
    // The engine keeps these until the next call: at most the last 15 minutes, or since the room
    // was last rebuilt.
    Task { [record, samples] in
      await record(Self.callEvent, data.merging(Self.quality(samples())) { _, new in new })
    }
  }

  static func quality(_ samples: [InlineRTCDiagnosticsSample]) -> [String: Any] {
    let heard = samples.map { $0.incoming.filter { !$0.muted } }
    let averages = [
      "rtt_ms": samples.compactMap(\.uplinkRoundTripMilliseconds),
      // The person you heard worst, at each moment.
      "loss_percent": heard.compactMap { $0.compactMap(\.lossPercent).max() },
      "concealed_percent": heard.compactMap { $0.compactMap(\.concealedPercent).max() },
    ]
    return averages.compactMapValues { values in
      values.isEmpty ? nil : (values.reduce(0, +) / Double(values.count) * 10).rounded() / 10
    }
  }

  private static func milliseconds(_ seconds: TimeInterval) -> Int {
    Int((seconds * 1_000).rounded())
  }

  private static func send(_ event: String, _ data: [String: Any]) {
    PerformanceTrace.healthEvent(event, data: data)
    // Beside the event, so a later Grid error shows how the last joins went.
    PerformanceTrace.breadcrumb(event, category: "Grid.Connection", data: data)
  }
}
