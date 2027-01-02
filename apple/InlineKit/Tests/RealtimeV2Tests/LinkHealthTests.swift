import RealtimeCore
import Testing

@testable import Logger
@testable import RealtimeV2

@Suite struct LinkHealthTests {
  /// Telemetry drops a word it does not know, and the report then says nothing.
  @Test func telemetryKnowsEveryReason() {
    let closes: [LinkClose] = [.error, .server(4401), .keyLost]
    for name in CloseReason.allCases.map(LinkHealth.name) + closes.map(LinkHealth.name) {
      #expect(PerformanceTrace.isAllowedEnumValue(name, for: "reason"), "\(name)")
      #expect(PerformanceTrace.isAllowedEnumValue(name, for: "drop_reason"), "\(name)")
    }
  }

  /// Tries every ten seconds from `start` on, and returns what is reported.
  private func fail(_ health: inout LinkHealth, from start: Millis = 0, times: Int) -> [LinkHealth.Stuck] {
    (0 ..< Millis(times)).compactMap { index in
      let now = start + index * 10000
      let stuck = health.opening(at: now)
      health.closed(.error, cause: "handshake", at: now + 5000)
      return stuck
    }
  }

  @Test("a client that does not get through for a minute says so once, and why")
  func stuck() {
    var health = LinkHealth()
    let expected = LinkHealth.Stuck(milliseconds: 60000, attempts: 7, reason: "transport_error", cause: "handshake")
    #expect(fail(&health, times: 60) == [expected])
  }

  @Test("getting through ends it, and the next time is a new one")
  func stuckAgain() {
    var health = LinkHealth()
    #expect(fail(&health, times: 7).count == 1)
    #expect(health.opening(at: 70000) == nil)
    health.opened(at: 71000)
    health.closed(.error, cause: nil, at: 80000)
    #expect(fail(&health, from: 81000, times: 6).isEmpty)
    #expect(fail(&health, from: 141_000, times: 1).count == 1)
  }

  @Test("time without a network, in the background or asleep does not count")
  func pauses() {
    var health = LinkHealth()
    #expect(fail(&health, times: 6).isEmpty)
    health.paused(isWanted: true)
    #expect(fail(&health, from: 60000, times: 6).isEmpty)
    // Asleep for an hour.
    #expect(fail(&health, from: 3_720_000, times: 6).isEmpty)
    #expect(fail(&health, from: 3_780_000, times: 1).count == 1)
  }
}

@Suite struct ConnectDeadlineTests {
  @Test("falling back to V2 leaves it time to connect")
  func fallback() {
    let fallback = NegotiatingRealtimeTransport.defaultFallbackDeadline
    #expect(fallback + .seconds(3) <= .milliseconds(LinkConfig().connectTimeout))
  }
}

@Suite struct SyncHealthTests {
  private let chat = RealtimeCore.BucketKey.chat(.chat(10))
  private let other = RealtimeCore.BucketKey.chat(.chat(11))

  @Test("a request that keeps failing is an error once, with its cause")
  func fetches() {
    var health = SyncHealth()
    var levels: [SyncHealth.Report.Level] = []
    for _ in 0 ..< 7 {
      health.refused(chat, "transaction:rpc:9:500")
      levels.append(health.note(.requestFailed, chat).level)
    }
    #expect(levels == [.warning, .warning, .warning, .warning, .error, .warning, .warning])
    #expect(health.isStuck)
    #expect(health.note(.requestFailed, other).message == "Sync: requestFailed bucket=chat cause=no_answer in_a_row=1")
    health.refused(chat, "transaction:rpc:9:500")
    let report = health.note(.requestFailed, chat)
    #expect(report.message == "Sync: requestFailed bucket=chat cause=transaction:rpc:9:500 in_a_row=8")
    #expect(report.category == "sync:chat:requestFailed")
    health.fetched(chat)
    #expect(!health.isStuck)
    #expect(health.note(.requestFailed, chat).message.hasSuffix("cause=no_answer in_a_row=1"))
    // A bucket that is no longer ours is no longer stuck.
    for _ in 0 ..< 5 { _ = health.note(.requestFailed, chat) }
    #expect(health.isStuck)
    _ = health.note(.retired, chat)
    #expect(!health.isStuck)
  }

  @Test("a snapshot that cannot be fetched is not the store's fault")
  func snapshots() {
    var health = SyncHealth()
    health.snapshotFailed(chat, "transaction:timeout")
    let report = health.note(.storeFailed, chat)
    #expect(report.level == .warning)
    #expect(report.category == "sync:chat:snapshotFailed")
    #expect(health.note(.storeFailed, chat).category == "sync:chat:storeFailed")
  }

  @Test("other trouble is an error once until the bucket works again", arguments: [
    SyncProblem.malformed("no progress"), .behindTarget, .storeFailed, .storeRefused, .liveConflict,
  ])
  func troubles(problem: SyncProblem) {
    var health = SyncHealth()
    #expect(health.note(problem, chat).level == .error)
    #expect(health.note(problem, chat).level == .warning)
    #expect(health.note(problem, other).level == .error)
    health.stored(chat)
    #expect(health.note(problem, chat).level == .error)
    #expect(Log.errorCategory(SessionTrouble(privacySafeErrorCategory: health.note(problem, chat).category)) != "other")
    #expect(health.note(.retired, chat).level == .info)
  }
}
