import Combine
import Foundation
import InlineProtocol
import Testing

@testable import InlineKit

@MainActor
@Suite("Zen")
struct ZenModeTests {
  /// Keeps one Zen like the server does: a value that ends by itself and that a renewal can't turn on.
  private actor Server {
    private(set) var requests: [ZenMode.Request] = []
    private var isOn = false
    private var isReachable = true

    func handle(_ request: ZenMode.Request) throws -> Bool {
      guard isReachable else { throw URLError(.notConnectedToInternet) }
      requests.append(request)
      if request != .renew { isOn = request == .start }
      return isOn
    }

    func setReachable(_ reachable: Bool) { isReachable = reachable }
    func endFromAnotherDevice() { isOn = false }
  }

  @MainActor
  private final class Mac {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
    let server = Server()
    let account = CurrentValueSubject<Int64?, Never>(7)
    let defaults = UserDefaults(suiteName: "zen-tests-\(UUID().uuidString)")!
    lazy var zen = launch()

    func launch() -> ZenMode {
      ZenMode(
        accounts: account.eraseToAnyPublisher(), defaults: defaults,
        send: { [server] in try await server.handle($0) }, now: { [unowned self] in now }
      )
    }

    /// Time passes with the Mac awake.
    func pass(minutes: Int) async {
      for _ in 0 ..< minutes {
        now += 60
        await zen.check()
      }
    }

    func update(secondsFromNow: TimeInterval?) -> InlineProtocol.Zen {
      .with { $0.until = secondsFromNow.map { Int64(now.timeIntervalSince1970 + $0) } ?? 0 }
    }
  }

  @Test("stays on for as long as the Mac renews it, about every five minutes")
  func staysOn() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    for _ in 0 ..< 60 {
      await mac.pass(minutes: 1)
      #expect(mac.zen.isOn)
    }
    let renewals = await mac.server.requests.filter { $0 == .renew }.count
    #expect(renewals == 12)
  }

  @Test("ends when the user leaves the Mac")
  func userLeaves() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.zen.userLeft()
    #expect(!mac.zen.isOn)
    #expect(await mac.server.requests == [.start, .end])
  }

  @Test("runs out by itself when the server can't be reached")
  func offline() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.server.setReachable(false)
    await mac.pass(minutes: 14)
    #expect(mac.zen.isOn)
    await mac.pass(minutes: 1)
    #expect(!mac.zen.isOn)
  }

  @Test("a short time offline changes nothing")
  func shortlyOffline() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.server.setReachable(false)
    await mac.pass(minutes: 8)
    await mac.server.setReachable(true)
    await mac.pass(minutes: 30)
    #expect(mac.zen.isOn)
  }

  @Test("left while offline: no longer renewed, so the phone rings again soon")
  func leavesOffline() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.server.setReachable(false)
    await mac.zen.userLeft()
    #expect(!mac.zen.isKept)
    await mac.server.setReachable(true)
    await mac.pass(minutes: 15)
    #expect(!mac.zen.isOn)
    #expect(await mac.server.requests == [.start])
  }

  @Test("a switch that could not reach the server goes back")
  func failedSwitch() async {
    let mac = Mac()
    await mac.server.setReachable(false)
    await #expect(throws: URLError.self) { try await mac.zen.setOn(true) }
    #expect(!mac.zen.isOn)
  }

  @Test("ended on the phone, it stays ended")
  func endedOnThePhone() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.server.endFromAnotherDevice()
    mac.zen.take(mac.update(secondsFromNow: nil))
    #expect(!mac.zen.isOn)
    await mac.pass(minutes: 20)
    #expect(await mac.server.requests == [.start])
  }

  @Test("ended on the phone while this Mac missed it: the next renewal finds out")
  func missedEnd() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.server.endFromAnotherDevice()
    await mac.pass(minutes: 5)
    #expect(!mac.zen.isOn)
  }

  @Test("a Zen from another Mac shows here, and this Mac neither renews nor ends it by leaving")
  func otherMac() async throws {
    let mac = Mac()
    mac.zen.take(mac.update(secondsFromNow: 900))
    #expect(mac.zen.isOn)
    await mac.zen.userLeft()
    #expect(mac.zen.isOn)
    await mac.pass(minutes: 14)
    #expect(mac.zen.isOn)
    await mac.pass(minutes: 1)
    #expect(!mac.zen.isOn)
    #expect(await mac.server.requests.isEmpty)
  }

  @Test("an answer that was asked for before the switch does not undo it")
  func olderAnswer() async throws {
    let mac = Mac()
    let asked = mac.zen.revision
    try await mac.zen.setOn(true)
    mac.zen.take(mac.update(secondsFromNow: nil), askedAt: asked)
    #expect(mac.zen.isOn)
  }

  @Test("carries on after the app restarts, and forgets a Zen that ran out")
  func restart() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    await mac.pass(minutes: 3)
    mac.zen = mac.launch()
    #expect(mac.zen.isOn)
    await mac.pass(minutes: 30)
    #expect(mac.zen.isOn)

    mac.now += 20 * 60
    mac.zen = mac.launch()
    #expect(!mac.zen.isOn)
  }

  @Test("another account starts without it")
  func otherAccount() async throws {
    let mac = Mac()
    try await mac.zen.setOn(true)
    mac.account.send(nil)
    #expect(!mac.zen.isOn)
    mac.account.send(8)
    #expect(!mac.zen.isOn)
  }
}

@Suite("Night schedule")
struct NightScheduleTests {
  @Test("is its own setting: a save of it touches nothing else, and nothing else touches it")
  func patch() {
    var values = UserSettingsValues()
    values.nightSchedule = NightSchedule(isEnabled: true, startMinute: 22 * 60, endMinute: 7 * 60 + 30)
    let sent = values.protocolPatch(for: [.nightSchedule])
    #expect(UserSettingsValues(sent).nightSchedule == values.nightSchedule)
    #expect(!sent.hasNotificationSettings)
    #expect(!values.protocolPatch(for: [.mode]).hasNightSchedule)

    values.merge(.with { $0.notificationSettings = .init() })
    #expect(values.nightSchedule?.isEnabled == true)
  }

  @Test("survives a restart, and older stored settings have none")
  func stored() throws {
    var values = UserSettingsValues()
    values.nightSchedule = .suggested
    let decoded = try JSONDecoder().decode(UserSettingsValues.self, from: JSONEncoder().encode(values))
    #expect(decoded.nightSchedule == .suggested)
    #expect(try JSONDecoder().decode(UserSettingsValues.self, from: Data("{}".utf8)).nightSchedule == nil)
  }

  @Test("offers half hours, and a time in between when another app picked one")
  func choices() {
    #expect(NightSchedule.choices(including: 22 * 60).count == 48)
    #expect(NightSchedule.choices(including: 22 * 60 + 10).contains(22 * 60 + 10))
  }
}
