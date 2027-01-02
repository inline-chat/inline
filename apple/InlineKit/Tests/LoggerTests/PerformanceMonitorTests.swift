import Foundation
@testable import Logger
import MetricKit
import Sentry
import Testing

@MainActor
@Suite("Performance monitor")
struct PerformanceMonitorTests {
  @MainActor
  private final class Fixture {
    var now: TimeInterval = 1_000
    private(set) var events: [(name: String, data: [String: Any])] = []
    private(set) lazy var monitor = PerformanceMonitor(
      send: { [unowned self] in events.append(($0, $1)) },
      clock: { [unowned self] in now },
      deviceState: { ["low_power": false, "thermal": "nominal"] }
    )

    /// The app is in front on the home screen, its launch over.
    static func launched() -> Fixture {
      let fixture = Fixture()
      fixture.monitor.begin(processAge: 0.4)
      fixture.monitor.becameActive()
      fixture.monitor.launched(.main)
      fixture.events = []
      return fixture
    }

    /// One piece of main-thread work, then sleep.
    func work(_ duration: TimeInterval) {
      monitor.runLoopWoke()
      now += duration
      monitor.runLoopFinishedWork(sleeps: true)
    }

    /// A press the screen answers after `duration`.
    func press(_ kind: PerformanceMonitor.Press = .touch, answeredAfter duration: TimeInterval) {
      monitor.runLoopWoke()
      monitor.pressed(kind, at: now)
      now += duration
      monitor.runLoopFinishedWork(sleeps: true)
    }

    func event(_ name: String, screen: String? = nil) -> [String: Any]? {
      events.first { $0.name == name && (screen == nil || $0.data["screen"] as? String == screen) }?.data
    }

    func number(_ key: String, in index: Int = 0) -> Double? {
      guard events.indices.contains(index) else { return nil }
      return (events[index].data[key] as? NSNumber)?.doubleValue
    }

    func word(_ key: String, in index: Int = 0) -> String? {
      guard events.indices.contains(index) else { return nil }
      return events[index].data[key] as? String
    }
  }

  // MARK: - Launch

  @Test("a launch is timed from the start of the process, once")
  func launch() {
    let fixture = Fixture()
    fixture.monitor.begin(processAge: 0.3)
    fixture.monitor.cameForward()
    fixture.now += 0.5
    fixture.monitor.launched(.main)
    fixture.now += 5
    fixture.monitor.launched(.main)

    #expect(fixture.events.map(\.name) == ["app.launch"])
    #expect(fixture.number("duration_ms") == 800)
    #expect(fixture.word("launch_kind") == "cold")
    #expect(fixture.word("launch_content") == "main")
  }

  @Test("a first screen ready before the app is in front keeps its own time")
  func launchReadyEarly() {
    let fixture = Fixture()
    fixture.monitor.begin(processAge: 0.3)
    fixture.now += 0.5
    fixture.monitor.launched(.main)
    #expect(fixture.events.isEmpty)
    fixture.now += 0.2
    fixture.monitor.becameActive()
    #expect(fixture.number("duration_ms") == 800)
  }

  @Test("a launch in the background is not a slow launch")
  func backgroundLaunch() {
    let fixture = Fixture()
    fixture.monitor.begin(processAge: 0.3)
    fixture.work(0.2)
    fixture.now += 3_600
    fixture.monitor.runLoopWoke()
    fixture.monitor.cameForward()
    fixture.now += 0.3
    fixture.monitor.launched(.main)
    #expect(fixture.events.isEmpty)
  }

  @Test("a prewarmed launch is timed from when it goes on")
  func prewarmedLaunch() {
    let fixture = Fixture()
    fixture.monitor.begin(processAge: nil)
    fixture.now += 7_200
    fixture.monitor.didFinishLaunching()
    fixture.monitor.cameForward()
    fixture.now += 0.25
    fixture.monitor.launched(.main)
    #expect(fixture.number("duration_ms") == 250)
    #expect(fixture.word("launch_kind") == "prewarmed")
  }

  // MARK: - Chat open

  @Test("a block that began before the chat was opened counts from the open")
  func blockBeforeOpen() {
    let fixture = Fixture.launched()
    fixture.monitor.runLoopWoke()
    fixture.now += 3
    fixture.monitor.chatOpenBegan()
    fixture.now += 0.2
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.monitor.chatOpened(list: "timeline")

    #expect(fixture.number("duration_ms") == 200)
    #expect(fixture.number("stall_ms") == 200)
  }

  @Test("a chat open has its time and the longest block in it")
  func chatOpen() {
    let fixture = Fixture.launched()
    fixture.monitor.chatOpenBegan()
    fixture.work(0.02)
    fixture.work(0.12)
    fixture.work(0.03)
    fixture.monitor.chatOpened(list: "timeline", readMs: 20)
    fixture.monitor.chatOpened(list: "timeline")

    #expect(fixture.events.map(\.name) == ["chat.open"])
    #expect(fixture.number("duration_ms") == 170)
    #expect(fixture.number("stall_ms") == 120)
    #expect(fixture.number("read_ms") == 20)
    #expect(fixture.word("wait_outcome") == "shown")
  }

  @Test("a very late chat is counted without a time")
  func lateChat() {
    let fixture = Fixture.launched()
    fixture.monitor.chatOpenBegan()
    fixture.now += 6
    fixture.monitor.chatOpened(list: "table")
    #expect(fixture.word("wait_outcome") == "over_5s")
    #expect(fixture.number("duration_ms") == nil)
  }

  @Test("an open that the app left is dropped, and one that failed is counted")
  func unfinishedOpens() {
    let fixture = Fixture.launched()
    fixture.monitor.chatOpenBegan()
    fixture.monitor.resignedActive()
    fixture.monitor.becameActive()
    fixture.monitor.chatOpened(list: "timeline")
    #expect(fixture.events.isEmpty)

    fixture.monitor.chatOpenBegan()
    fixture.monitor.chatOpenFailed()
    #expect(fixture.word("wait_outcome") == "failed")
  }

  // MARK: - Smoothness

  @Test("one summary per screen when the app leaves the front")
  func summary() {
    let fixture = Fixture.launched()
    fixture.work(0.04)
    fixture.work(0.06)
    fixture.work(0.2)
    fixture.now += 5
    fixture.monitor.show(.chat)
    fixture.work(0.3)
    fixture.work(2.5)
    fixture.now += 10
    #expect(fixture.events.isEmpty)
    fixture.monitor.resignedActive()

    #expect(fixture.events.map(\.name) == ["app.smoothness", "app.smoothness"])
    #expect(fixture.word("screen", in: 0) == "home")
    #expect(fixture.number("active_ms", in: 0) == 5_300)
    #expect(fixture.number("lag_count", in: 0) == 1)
    #expect(fixture.number("hitch_count", in: 0) == 1)
    #expect(fixture.number("hang_count", in: 0) == 0)
    #expect(fixture.word("screen", in: 1) == "chat")
    #expect(fixture.number("active_ms", in: 1) == 12_800)
    #expect(fixture.number("hang_count", in: 1) == 1)
    #expect(fixture.number("freeze_count", in: 1) == 1)
    #expect(fixture.number("stalled_ms", in: 1) == 2_800)
    #expect(fixture.number("hang_ms", in: 1) == 2_800)
    #expect(fixture.number("hang_ms", in: 0) == 0)
    #expect(fixture.number("worst_ms", in: 1) == 2_500)
    // Nobody scrolled, so there is no rate.
    #expect(fixture.events[1].data["scroll_ms"] == nil)
  }

  @Test("a short clean visit waits for the next summary")
  func shortVisits() {
    let fixture = Fixture.launched()
    for _ in 0 ..< 2 {
      fixture.now += 3
      fixture.monitor.resignedActive()
      fixture.now += 100
      fixture.monitor.becameActive()
    }
    #expect(fixture.events.count == 1)
    #expect(fixture.number("active_ms") == 6_000)
  }

  @Test("nothing counts while the app is not in front")
  func background() {
    let fixture = Fixture.launched()
    fixture.now += 6
    fixture.monitor.resignedActive()
    fixture.work(4)
    // A process the system paused in the middle of its work.
    fixture.monitor.runLoopWoke()
    fixture.now += 900
    fixture.monitor.becameActive()
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.now += 6
    fixture.monitor.resignedActive()
    #expect(fixture.events.count == 2)
    #expect(fixture.number("stalled_ms", in: 1) == 0)
    #expect(fixture.number("active_ms", in: 1) == 6_000)
  }

  @Test("a long visit is summed up every ten minutes")
  func longVisit() {
    let fixture = Fixture.launched()
    for _ in 0 ..< 50 {
      fixture.now += 30
      fixture.monitor.used(at: fixture.now)
      fixture.work(0.001)
    }
    #expect(fixture.events.count == 2)
  }

  @Test("work that never lets the run loop sleep counts piece by piece")
  func busyRunLoop() {
    let fixture = Fixture.launched()
    fixture.monitor.runLoopWoke()
    for _ in 0 ..< 50 {
      fixture.now += 0.01
      fixture.monitor.runLoopFinishedWork(sleeps: false)
    }
    fixture.now += 6
    fixture.monitor.resignedActive()
    #expect(fixture.number("stalled_ms") == 0)
  }

  @Test("an app nobody touches is not in use, and its hangs do not count")
  func idle() {
    let fixture = Fixture.launched()
    fixture.now += 300
    fixture.work(1)
    fixture.now += 300
    fixture.monitor.used(at: fixture.now)
    fixture.now += 10
    fixture.monitor.resignedActive()

    #expect(fixture.events.count == 1)
    #expect(fixture.number("active_ms") == 70_000)
    #expect(fixture.number("hang_count") == 0)
  }

  @Test("a hang that someone comes back to counts")
  func idleHangNoticed() {
    let fixture = Fixture.launched()
    fixture.now += 300
    fixture.monitor.runLoopWoke()
    fixture.now += 1
    let click = fixture.now
    fixture.now += 2
    fixture.monitor.runLoopFinishedWork(sleeps: false)
    fixture.monitor.pressed(.touch, at: click)
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.monitor.resignedActive()

    #expect(fixture.event("app.smoothness")?["freeze_count"] as? Int == 1)
    #expect(fixture.event("app.response")?["worst_ms"] as? Int == 2_000)
  }

  @Test("an app left in front for hours sends nothing more")
  func leftInFront() {
    let fixture = Fixture.launched()
    for _ in 0 ..< 600 {
      fixture.now += 60
      fixture.work(0.3)
    }
    #expect(fixture.events.count <= 1)
  }

  // MARK: - Scrolling

  @Test("blocks during a scroll are summed up beside its length")
  func scrolling() {
    let fixture = Fixture.launched()
    fixture.work(0.1)
    fixture.monitor.scrollBegan()
    fixture.now += 2
    fixture.work(0.06)
    fixture.work(0.02)
    fixture.monitor.scrollEnded()
    fixture.now += 5
    fixture.monitor.resignedActive()

    #expect(fixture.number("scroll_ms") == 2_080)
    #expect(fixture.number("scroll_stalled_ms") == 60)
    #expect(fixture.number("stalled_ms") == 160)
  }

  @Test("a list that never says it stopped is let go")
  func endlessScroll() {
    let fixture = Fixture.launched()
    fixture.monitor.scrollBegan()
    fixture.now += 40
    fixture.work(0.1)
    fixture.monitor.scrollBegan()
    fixture.now += 2
    fixture.monitor.resignedActive()
    #expect(fixture.number("scroll_ms") == 17_000)
    #expect(fixture.number("scroll_stalled_ms") == 0)
  }

  // MARK: - Taps and keys

  @Test("taps and keys are summed up apart")
  func responses() {
    let fixture = Fixture.launched()
    for duration in [0.01, 0.06, 0.12, 0.01, 0.02] { fixture.press(answeredAfter: duration) }
    for _ in 0 ..< 5 { fixture.press(.key, answeredAfter: 0.004) }
    #expect(fixture.events.isEmpty)
    fixture.monitor.resignedActive()

    #expect(fixture.events.map(\.name) == ["app.response", "app.response"])
    #expect(fixture.word("input", in: 0) == "tap")
    #expect(fixture.number("duration_ms", in: 0) == 120)
    #expect(fixture.number("p50_ms", in: 0) == 20)
    #expect(fixture.number("avg_ms", in: 0) == 44)
    #expect(fixture.number("worst_ms", in: 0) == 120)
    #expect(fixture.number("input_count", in: 0) == 5)
    #expect(fixture.number("over_50_count", in: 0) == 2)
    #expect(fixture.number("over_100_count", in: 0) == 1)
    #expect(fixture.word("input", in: 1) == "key")
    #expect(fixture.number("over_50_count", in: 1) == 0)
  }

  @Test("a visit's answer is its longest, leaving out one for every 50", arguments: [
    (count: 49, expected: 300), (count: 50, expected: 200), (count: 99, expected: 200), (count: 100, expected: 100),
  ])
  func nearWorst(count: Int, expected: Int) {
    var sample = ResponseSample()
    for duration in [0.3, 0.2, 0.1] { sample.add(duration) }
    for _ in 3 ..< count { sample.add(0.01) }
    #expect(sample.data["duration_ms"] as? Int == expected)
    #expect(sample.data["worst_ms"] as? Int == 300)
    #expect(sample.data["p50_ms"] as? Int == 10)
  }

  @Test("a click is its press or its release, whichever took longer")
  func clicks() {
    let fixture = Fixture.launched()
    fixture.press(.mouseDown, answeredAfter: 0.12)
    fixture.press(.mouseUp, answeredAfter: 0.01)
    fixture.press(.mouseDown, answeredAfter: 0.01)
    fixture.press(.mouseUp, answeredAfter: 0.06)
    // A button that tracks the mouse itself never shows the release.
    fixture.press(.mouseDown, answeredAfter: 0.02)
    fixture.press(.mouseDown, answeredAfter: 0.04)
    fixture.monitor.resignedActive()

    #expect(fixture.number("input_count") == 4)
    #expect(fixture.number("over_100_count") == 1)
    #expect(fixture.number("over_50_count") == 2)
    #expect(fixture.number("avg_ms") == 60)
  }

  @Test("an answer includes the wait before the app saw the press, and the drawing")
  func queuedPress() {
    let fixture = Fixture.launched()
    fixture.monitor.runLoopWoke()
    let press = fixture.now
    fixture.now += 0.2
    fixture.monitor.pressed(.touch, at: press)
    fixture.now += 0.03
    fixture.monitor.runLoopFinishedWork(sleeps: false)
    fixture.now += 0.02
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.monitor.resignedActive()
    #expect(fixture.event("app.response")?["duration_ms"] as? Int == 250)
  }

  @Test("an event with no real time counts from when it came")
  func madeUpPress() {
    let fixture = Fixture.launched()
    fixture.monitor.pressed(.touch, at: 0)
    fixture.now += 0.1
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.monitor.resignedActive()
    #expect(fixture.event("app.response")?["duration_ms"] as? Int == 100)
  }

  // MARK: - Chat send

  @Test("a send is timed from the key to the drawn message")
  func send() {
    let fixture = Fixture.launched()
    fixture.monitor.runLoopWoke()
    let key = fixture.now
    fixture.now += 0.01
    fixture.monitor.pressed(.key, at: key)
    fixture.monitor.sendBegan()
    fixture.now += 0.01
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.now += 0.02
    fixture.monitor.runLoopWoke()
    fixture.now += 0.01
    fixture.monitor.sentMessageAppeared()
    fixture.now += 0.02
    #expect(fixture.events.isEmpty)
    fixture.monitor.runLoopFinishedWork(sleeps: true)
    fixture.work(0.01)

    #expect(fixture.events.map(\.name) == ["chat.send"])
    #expect(fixture.number("duration_ms") == 70)
    #expect(fixture.number("stall_ms") == 30)
    #expect(fixture.word("wait_outcome") == "shown")
  }

  @Test("a message that appears without a send here is not one")
  func otherMessages() {
    let fixture = Fixture.launched()
    fixture.monitor.sentMessageAppeared()
    fixture.work(0.01)
    fixture.monitor.sendBegan()
    fixture.monitor.resignedActive()
    fixture.monitor.becameActive()
    fixture.monitor.sentMessageAppeared()
    fixture.work(0.01)
    #expect(fixture.events.isEmpty)
  }

  // MARK: - System reports

  @available(iOS 27.0, macOS 27.0, *)
  private func systemReport(states: String, values: String) throws -> MetricReport {
    try JSONDecoder().decode(MetricReport.self, from: Data("""
    {
      "timeRange": {"begin": 1000, "end": 87400},
      "stateEntries": [\(states)],
      "intervalEntries": [
        {"duration": {"unit": "s", "value": 3600}, "states": [], "values": []},
        {"duration": {"unit": "s", "value": 86400}, "states": [], "values": [\(values)]}
      ],
      "environment": {
        "applicationBuildVersion": "9394", "bundleIdentifier": "a.b", "deviceType": "iPhone18,1",
        "hasExceededStateLimit": false, "includesMultipleApplicationVersions": true, "isTestFlightApp": true,
        "latestApplicationVersion": "0.2", "lowPowerModeEnabled": false,
        "osVersion": {"platform": "iOS", "number": "27.0", "buildNumber": "24A434"},
        "platformArchitecture": "arm64e", "regionFormat": "US"
      }
    }
    """.utf8))
  }

  @Test("the system's day becomes one event for the day and one for each screen")
  func systemDay() throws {
    guard #available(iOS 27.0, macOS 27.0, *) else { return }
    func bucket(_ from: Int, _ to: Int, _ count: Int) -> String {
      #"{"count": \#(count), "lowerBound": {"unit": "ms", "value": \#(from)}, "upperBound": {"unit": "ms", "value": \#(to)}}"#
    }
    let hangs = #"{"hangTimeMetric": {"histogram": {"buckets": [\#(bucket(200, 300, 2)), \#(bucket(900, 1_100, 1))]}}}"#
    let hitches = """
    {"hitchTimeMetric": {"ratio": {"unit": "ms per s", "value": 15}, "totalAnimationTime": {"unit": "s", "value": 300},
    "totalHitchTime": {"unit": "s", "value": 4.5}}}
    """
    let launches = #"{"timeToFirstDrawMetric": {"histogram": {"buckets": [\#(bucket(500, 540, 3))]}}}"#
    let chat = #"{"domain": "chat.inline.screen", "label": "chat", "duration": {"unit": "s", "value": 1800}, "stableMetadata": {}}"#
    let other = chat.replacingOccurrences(of: "chat.inline.screen", with: "someone.else")
    let events = SystemReports.events(of: try systemReport(
      states: #"{"state": \#(chat), "values": [\#(hangs)]}, {"state": \#(other), "values": [\#(hangs)]}"#,
      values: [hangs, hitches, launches].joined(separator: ",")
    ))

    #expect(events.map { $0["screen"] as? String } == ["all", "chat"])
    #expect(events[0]["hang_count"] as? Int == 3)
    #expect(events[0]["hang_ms"] as? Int == 1_500)
    #expect(events[0]["hitch_ms_per_s"] as? Double == 15)
    #expect(events[0]["first_draw_ms"] as? Int == 520)
    #expect(events[0]["launch_count"] as? Int == 3)
    #expect(events[0]["mixed_builds"] as? Bool == true)
    #expect(events[1]["active_ms"] as? Int == 1_800_000)
    #expect(events[1]["hitch_ms_per_s"] == nil)
    for event in events { expectAllSent(SystemReports.event, event) }
    #expect(SystemReports.events(of: try systemReport(states: "", values: "")).isEmpty)
  }

  // MARK: - What is sent

  private func expectAllSent(_ name: String, _ data: [String: Any]) {
    #expect(PerformanceTrace.isHealthEvent(name))
    let sent = PerformanceTrace.privacySafeBreadcrumbProjection(message: name, category: name, data: data).data
    #expect(Set(sent.keys) == Set(data.keys))
  }

  @Test("every field and word passes the privacy filter, and nothing else does")
  func privacy() {
    let fixture = Fixture()
    fixture.monitor.begin(processAge: 0.3)
    fixture.monitor.becameActive()
    fixture.monitor.launched(.main)
    fixture.monitor.chatOpenBegan()
    fixture.now += 0.1
    fixture.monitor.chatOpened(list: "timeline", readMs: 1, buildMs: 2)
    fixture.monitor.sendBegan()
    fixture.monitor.sentMessageAppeared()
    fixture.monitor.scrollBegan()
    fixture.now += 2
    fixture.press(answeredAfter: 0.3)
    fixture.monitor.resignedActive()

    #expect(fixture.events.map(\.name) == [
      "app.launch", "chat.open", "chat.send", "app.smoothness", "app.response",
    ])
    for (name, data) in fixture.events { expectAllSent(name, data) }

    for screen in PerformanceMonitor.Screen.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(screen.rawValue, for: "screen"))
    }
    for content in PerformanceMonitor.Content.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(content.rawValue, for: "launch_content"))
    }
    for kind in PerformanceMonitor.LaunchKind.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(kind.rawValue, for: "launch_kind"))
    }
    for input in PerformanceMonitor.Input.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(input.rawValue, for: "input"))
    }
    for outcome in PerformanceMonitor.Outcome.allCases {
      #expect(PerformanceTrace.isAllowedEnumValue(outcome.rawValue, for: "wait_outcome"))
    }
    for state in [ProcessInfo.ThermalState.nominal, .fair, .serious, .critical] {
      #expect(PerformanceTrace.isAllowedEnumValue(state.name, for: "thermal"))
    }
    #expect(!PerformanceTrace.isAllowedEnumValue("Design team", for: "screen"))
  }

  @Test("performance events go without the person's name and email")
  func personalDetails() {
    func log(_ body: String) -> SentryLog {
      SentryLog(level: .info, body: body, attributes: [
        "user.id": .init(string: "1"), "user.name": .init(string: "A"), "user.email": .init(string: "a@b.c"),
      ])
    }
    #expect(Set(PerformanceTrace.withoutPersonalDetails(log("chat.open")).attributes.keys) == ["user.id"])
    #expect(PerformanceTrace.withoutPersonalDetails(log("messages.send")).attributes.count == 3)
  }
}
