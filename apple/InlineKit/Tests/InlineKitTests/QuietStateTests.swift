import Combine
import Foundation
import GRDB
import Testing

@testable import InlineKit

private func date(_ iso: String) -> Date {
  ISO8601DateFormatter().date(from: iso)!
}

private let newYork = TimeZone(identifier: "America/New_York")!
private let utc = TimeZone(identifier: "UTC")!

/// The same cases as `quiet.test.ts` on the server: both must agree on when it is quiet.
@Suite("Quiet state")
struct QuietStateTests {
  private let nights = InlineKit.QuietHours(isEnabled: true, startMinute: 22 * 60, endMinute: 8 * 60)

  private func state(
    _ now: String, until: Date? = nil, hours: InlineKit.QuietHours? = nil, in timeZone: TimeZone = utc
  ) -> QuietState {
    QuietState(quietUntil: until, hours: hours, timeZone: timeZone, now: date(now))
  }

  @Test("nothing set is not quiet and never changes")
  func nothingSet() {
    #expect(state("2027-01-01T12:00:00Z") == QuietState())
  }

  @Test("Zen is quiet until its end")
  func zen() {
    let end = date("2027-01-01T12:01:00Z")
    #expect(state("2027-01-01T12:00:00Z", until: end) == QuietState(reason: .zen, changesAt: end))
    #expect(state("2027-01-01T12:01:00Z", until: end) == QuietState())
  }

  @Test("a night runs over midnight in the user's time zone", arguments: [
    "2027-01-02T03:00:00Z", "2027-01-02T08:00:00Z", "2027-01-02T12:59:00Z",
  ])
  func night(now: String) {
    #expect(state(now, hours: nights, in: newYork)
      == QuietState(reason: .night, changesAt: date("2027-01-02T13:00:00Z")))
  }

  @Test("before and after a night it waits for the next one")
  func aroundNight() {
    #expect(state("2027-01-02T02:59:00Z", hours: nights, in: newYork)
      == QuietState(changesAt: date("2027-01-02T03:00:00Z")))
    #expect(state("2027-01-02T13:00:00Z", hours: nights, in: newYork)
      == QuietState(changesAt: date("2027-01-03T03:00:00Z")))
  }

  @Test("hours within one day work the same")
  func sameDay() {
    let hours = InlineKit.QuietHours(isEnabled: true, startMinute: 13 * 60, endMinute: 14 * 60 + 30)
    #expect(state("2027-01-01T13:30:00Z", hours: hours)
      == QuietState(reason: .night, changesAt: date("2027-01-01T14:30:00Z")))
    #expect(state("2027-01-01T15:00:00Z", hours: hours) == QuietState(changesAt: date("2027-01-02T13:00:00Z")))
  }

  @Test("off and equal hours have no nights")
  func noNights() {
    var hours = nights
    hours.isEnabled = false
    #expect(state("2027-01-01T23:00:00Z", hours: hours) == QuietState())
    hours = InlineKit.QuietHours(isEnabled: true, startMinute: 60, endMinute: 60)
    #expect(state("2027-01-01T01:00:00Z", hours: hours) == QuietState())
  }

  @Test("a night ended early stays ended, and the next one starts as usual")
  func endedEarly() {
    var hours = nights
    hours.skipUntil = date("2027-01-02T08:00:00Z")
    #expect(state("2027-01-01T23:00:00Z", hours: hours) == QuietState(changesAt: date("2027-01-02T22:00:00Z")))
    #expect(state("2027-01-02T22:00:00Z", hours: hours)
      == QuietState(reason: .night, changesAt: date("2027-01-03T08:00:00Z")))
  }

  @Test("nights keep their wall clock hours when the clocks change")
  func clockChanges() {
    #expect(state("2027-03-14T04:00:00Z", hours: nights, in: newYork).changesAt == date("2027-03-14T12:00:00Z"))
    #expect(state("2027-11-07T04:00:00Z", hours: nights, in: newYork).changesAt == date("2027-11-07T13:00:00Z"))
    // 2:30 does not exist that night: it moves forward with the clocks.
    let gap = InlineKit.QuietHours(isEnabled: true, startMinute: 2 * 60 + 30, endMinute: 8 * 60)
    #expect(state("2027-03-14T05:00:00Z", hours: gap, in: newYork).changesAt == date("2027-03-14T07:30:00Z"))
  }

  @Test("settings survive the protocol, and zero or nothing means no Zen")
  func protocolRoundTrip() {
    var values = UserSettingsValues()
    values.quietUntil = Date(timeIntervalSince1970: 1_800_000_000)
    values.quietHours = nights
    values.quietHours?.skipUntil = Date(timeIntervalSince1970: 1_800_000_100)
    let sent = values.protocolPatch(for: [.quietUntil, .quietHours])
    #expect(UserSettingsValues(sent).quietUntil == values.quietUntil)
    #expect(UserSettingsValues(sent).quietHours == values.quietHours)

    values.quietUntil = nil
    let cleared = values.protocolPatch(for: [.quietUntil])
    #expect(cleared.notificationSettings.hasQuietUntil)
    #expect(cleared.notificationSettings.quietUntil == 0)
    #expect(!cleared.notificationSettings.hasQuietHours)
    #expect(UserSettingsValues(cleared).quietUntil == nil)
    #expect(!values.protocolPatch(for: [.mode]).notificationSettings.hasQuietUntil)
  }
}

@MainActor
private final class Clock {
  var now: Date
  init(_ iso: String) { now = date(iso) }
  func advance(minutes: Double) { now += minutes * 60 }
}

@MainActor
@Suite("Quiet monitor")
struct QuietMonitorTests {
  private func monitor(_ settings: NotificationSettingsManager, _ clock: Clock) -> QuietMonitor {
    QuietMonitor(settings: settings, timeZone: { utc }, now: { clock.now })
  }

  @Test("follows settings changed on another device")
  func followsSettings() {
    let clock = Clock("2027-01-01T12:00:00Z")
    let settings = NotificationSettingsManager()
    let monitor = monitor(settings, clock)
    #expect(!monitor.isQuiet)
    settings.quietUntil = clock.now.addingTimeInterval(600)
    #expect(monitor.state.reason == .zen)
    settings.quietUntil = nil
    #expect(!monitor.isQuiet)
  }

  @Test("ending Zen during the night leaves the night on")
  func endZenAtNight() {
    let clock = Clock("2027-01-01T23:00:00Z")
    let settings = NotificationSettingsManager()
    let monitor = monitor(settings, clock)
    monitor.setNightsEnabled(true)
    monitor.setZen(until: clock.now.addingTimeInterval(600))
    #expect(monitor.state.reason == .zen)
    monitor.end()
    #expect(monitor.state.reason == .night)
    monitor.end()
    #expect(!monitor.isQuiet)
    #expect(settings.quietHours?.isEnabled == true)
    #expect(settings.quietHours?.skipUntil == date("2027-01-02T08:00:00Z"))
    clock.now = date("2027-01-02T22:00:00Z")
    monitor.refresh()
    #expect(monitor.state.reason == .night)
  }

  @Test("turning nights on again means tonight too")
  func turnOnAgain() {
    let clock = Clock("2027-01-01T23:00:00Z")
    let monitor = monitor(NotificationSettingsManager(), clock)
    monitor.setNightsEnabled(true)
    monitor.end()
    monitor.setNightsEnabled(false)
    monitor.setNightsEnabled(true)
    #expect(monitor.state.reason == .night)
  }

  @Test("changes by itself when the time comes")
  func changesByItself() async throws {
    let settings = NotificationSettingsManager()
    let monitor = QuietMonitor(settings: settings, timeZone: { utc })
    monitor.setZen(until: Date().addingTimeInterval(1.5))
    #expect(monitor.isQuiet)
    for _ in 0 ..< 100 where monitor.isQuiet { try await Task.sleep(for: .milliseconds(50)) }
    #expect(!monitor.isQuiet)
  }
}

#if os(macOS)
@MainActor
@Suite("Zen keeper")
struct ZenKeeperTests {
  @MainActor
  private final class Desk {
    let clock = Clock("2027-01-01T10:42:00Z")
    let settings = NotificationSettingsManager()
    let defaults = UserDefaults(suiteName: "zen-tests-\(UUID().uuidString)")!
    /// Nil while the user is at the Mac.
    var leftAt: Date?
    lazy var monitor = QuietMonitor(settings: settings, timeZone: { utc }, now: { [clock] in clock.now })
    lazy var keeper = makeKeeper()

    func makeKeeper() -> ZenKeeper {
      ZenKeeper(
        monitor: monitor, defaults: defaults,
        presence: { [weak self] now in self?.leftAt ?? now }, now: { [clock] in clock.now }
      )
    }

    /// Time passes with the Mac awake.
    func pass(minutes: Int) {
      for _ in 0 ..< minutes {
        clock.advance(minutes: 1)
        monitor.refresh()
        keeper.check()
      }
    }

    var minutesLeft: Double { (settings.quietUntil ?? clock.now).timeIntervalSince(clock.now) / 60 }
  }

  @Test("stays on while the user is there, never more than 20 minutes ahead")
  func staysOn() {
    let desk = Desk()
    desk.keeper.setOn(true)
    #expect(desk.keeper.isOn)
    for _ in 0 ..< 180 {
      desk.pass(minutes: 1)
      #expect(desk.keeper.isOn)
      #expect(desk.minutesLeft <= 20 && desk.minutesLeft >= 15)
    }
    #expect(desk.keeper.startedAt == date("2027-01-01T10:42:00Z"))
  }

  @Test("ends 15 minutes after the user left")
  func endsWhenAway() {
    let desk = Desk()
    desk.keeper.setOn(true)
    desk.pass(minutes: 30)
    desk.leftAt = desk.clock.now
    desk.pass(minutes: 14)
    #expect(desk.keeper.isOn)
    desk.pass(minutes: 1)
    #expect(!desk.keeper.isOn)
    #expect(desk.settings.quietUntil == nil)
    #expect(desk.keeper.startedAt == nil)
  }

  @Test("ends after four hours, whoever is there")
  func endsAfterFourHours() {
    let desk = Desk()
    desk.keeper.setOn(true)
    desk.pass(minutes: 239)
    #expect(desk.keeper.isOn)
    desk.pass(minutes: 1)
    #expect(!desk.keeper.isOn)
  }

  @Test("a Mac that slept for 15 minutes ends it on wake, a short sleep does not")
  func sleep() {
    let desk = Desk()
    desk.keeper.setOn(true)
    desk.clock.advance(minutes: 5)
    desk.monitor.refresh()
    desk.keeper.check()
    #expect(desk.keeper.isOn)
    desk.clock.advance(minutes: 16)
    desk.keeper.check()
    #expect(!desk.keeper.isOn)
  }

  @Test("ended on the phone, it stays ended")
  func endedElsewhere() {
    let desk = Desk()
    desk.keeper.setOn(true)
    desk.settings.quietUntil = nil
    #expect(desk.keeper.startedAt == nil)
    desk.pass(minutes: 10)
    #expect(!desk.keeper.isOn)
  }

  @Test("carries on after the app restarts, and forgets a Zen that ran out")
  func restart() {
    let desk = Desk()
    desk.keeper.setOn(true)
    desk.clock.advance(minutes: 3)
    desk.keeper = desk.makeKeeper()
    #expect(desk.keeper.startedAt == date("2027-01-01T10:42:00Z"))
    desk.pass(minutes: 30)
    #expect(desk.keeper.isOn)

    desk.clock.advance(minutes: 25)
    desk.monitor.refresh()
    desk.keeper = desk.makeKeeper()
    #expect(!desk.keeper.isOn)
    #expect(desk.keeper.startedAt == nil)
  }

  @Test("a Zen from another Mac is followed and can be ended, but not kept going")
  func otherMac() {
    let desk = Desk()
    _ = desk.keeper
    desk.settings.quietUntil = desk.clock.now.addingTimeInterval(600)
    #expect(desk.keeper.isOn)
    #expect(desk.keeper.startedAt == nil)
    desk.pass(minutes: 5)
    #expect(desk.minutesLeft == 5)
    desk.keeper.setOn(false)
    #expect(desk.settings.quietUntil == nil)
  }
}
#endif

@Suite("Chats with their own notification setting")
struct ChatNotificationOverridesTests {
  private func chat(_ id: Int64, _ selection: DialogNotificationSettingSelection) -> ChatNotificationOverride {
    ChatNotificationOverride(peer: .thread(id: id), title: "\(id)", selection: selection, user: nil, chat: nil)
  }

  @Test("only what differs from the default shows")
  func differsFromDefault() {
    let chats = [chat(1, .all), chat(2, .mentions), chat(3, .none), chat(4, .all)]
    func shown(_ mode: NotificationMode) -> [DialogNotificationSettingSelection] {
      ChatNotificationOverrideGroup.groups(chats, defaultMode: mode).map(\.selection)
    }
    #expect(shown(.all) == [.mentions, .none])
    #expect(shown(.mentions) == [.all, .none])
    #expect(shown(.onlyMentions) == [.all, .mentions, .none])
    #expect(shown(.none) == [.all, .mentions])
    #expect(ChatNotificationOverrideGroup.groups(chats, defaultMode: .none).first?.chats.map(\.title) == ["1", "4"])
  }

  @Test("reads people and threads by name, and skips chats that follow the default")
  func fetch() throws {
    let database = AppDatabase.empty()
    let chats = try database.dbWriter.write { db -> [ChatNotificationOverride] in
      try User(id: 7, email: nil, firstName: "Sam").insert(db)
      try Chat(id: 70, date: Date(), type: .privateChat, title: nil, spaceId: nil, peerUserId: 7).insert(db)
      try Chat(id: 900, date: Date(), type: .thread, title: "Launch week", spaceId: nil).insert(db)
      try Chat(id: 901, date: Date(), type: .thread, title: "Default", spaceId: nil).insert(db)
      for (peer, chatID, selection) in [
        (Peer.user(id: 7), Int64(70), DialogNotificationSettingSelection.none),
        (.thread(id: 900), 900, .all),
        (.thread(id: 901), 901, .global),
      ] {
        var dialog = Dialog(optimisticForUserId: 7)
        if let threadID = peer.asThreadId() {
          dialog = try Dialog(optimisticForChat: #require(Chat.fetchOne(db, id: threadID)))
        }
        dialog.chatId = chatID
        dialog.notificationSettings = selection.protocolSettings
        try dialog.save(db)
      }
      return try ChatNotificationOverridesModel.fetch(db)
    }
    #expect(chats.map(\.title) == ["Launch week", "Sam"])
    #expect(chats.map(\.selection) == [.all, .none])
    #expect(chats.last?.user?.user.id == 7)
  }
}
