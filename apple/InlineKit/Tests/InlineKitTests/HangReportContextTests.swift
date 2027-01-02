#if os(macOS)
import Foundation
import Sentry
import Testing

@testable import InlineKit
@testable import Logger

@Suite("Hang report context")
struct HangReportContextTests {
  @Test("tags say what was known when the main thread last ran")
  func tags() {
    let hidden = HangReportContext.tags(
      windows: .init(visible: false, appActive: false),
      mainThread: .init(priority: 4, cpuTime: 1)
    )
    #expect(hidden == [
      "hang.visible": "no", "hang.app_active": "no", "hang.throttled": "yes",
      "hang.window": "none", "hang.screen": "none",
    ])

    let visible = HangReportContext.tags(
      windows: .init(visible: true, appActive: true, front: "MainWindowController", screen: "chat.thread+threadPane"),
      mainThread: .init(priority: 46, cpuTime: 1)
    )
    #expect(visible == [
      "hang.visible": "yes", "hang.app_active": "yes", "hang.throttled": "no",
      "hang.window": "MainWindowController", "hang.screen": "chat.thread+threadPane",
    ])

    let unnamed = HangReportContext.tags(
      windows: .init(visible: true, appActive: true, front: "SettingsWindowController"),
      mainThread: nil
    )
    #expect(unnamed["hang.window"] == "SettingsWindowController")
    #expect(unnamed["hang.screen"] == "none")

    let launching = HangReportContext.tags(windows: nil, mainThread: nil)
    #expect(Set(launching.values) == ["unknown"])
  }

  @Test("the end event keeps every field through the privacy projection")
  func endEvent() {
    let data = HangReportContext.endData(
      windows: .init(visible: true, appActive: false),
      mainThread: .init(priority: 4, cpuTime: 1),
      detectionDelay: 2,
      elapsed: 1.5,
      cpuTime: 0.25
    )
    let sent = PerformanceTrace.privacySafeBreadcrumbProjection(message: "", category: "app.hang", data: data).data

    #expect(PerformanceTrace.isHealthEvent("app.hang"))
    #expect(Set(sent.keys) == ["duration_ms", "elapsed_ms", "cpu_ms", "visible", "app_active", "throttled"])
    #expect(sent["duration_ms"] as? Double == 3_500)
    #expect(sent["cpu_ms"] as? Double == 250)
    #expect(sent["visible"] as? Bool == true)
    #expect(sent["throttled"] as? Bool == true)

    let unknown = HangReportContext.endData(
      windows: nil, mainThread: nil, detectionDelay: 2, elapsed: 1, cpuTime: nil
    )
    #expect(Set(unknown.keys) == ["duration_ms", "elapsed_ms"])
  }

  @Test("a hang report gets every tag")
  func hangEvent() {
    let event = Event(level: .error)
    let exception = Exception(value: "App hanging for at least 2000 ms.", type: "App Hanging")
    exception.mechanism = Mechanism(type: "AppHang")
    event.exceptions = [exception]

    HangReportContext().annotate(event, detectionDelay: 2)

    #expect(Set((event.tags ?? [:]).keys) == [
      "hang.visible", "hang.app_active", "hang.throttled", "hang.window", "hang.screen",
    ])
  }

  @Test("only hang reports are tagged")
  func otherEvents() {
    let event = Event(level: .error)
    HangReportContext().annotate(event, detectionDelay: 2)
    #expect(event.tags == nil)
  }

  @Test("windows are named by type only, and long names are cut")
  func names() {
    final class SomeWindowController {}
    #expect(HangReportContext.typeName(of: SomeWindowController()) == "SomeWindowController")
    let long = String(repeating: "A", count: 500)
    #expect(HangReportContext.clipped(long).count == HangReportContext.maxNameLength)
    #expect(HangReportContext.clipped("chat.dm") == "chat.dm")
  }

  @Test("performance numbers group screens as home, chat or other")
  func performanceScreens() {
    #expect(HangReportContext.performanceScreen(named: "chat.thread") == .chat)
    #expect(HangReportContext.performanceScreen(named: "allChats") == .home)
    #expect(HangReportContext.performanceScreen(named: "empty") == .home)
    #expect(HangReportContext.performanceScreen(named: "chatInfo") == .other)
    #expect(HangReportContext.performanceScreen(named: nil) == .other)
  }

  @Test("the window in front is named, and the screen comes from the main window behind a panel")
  func pickWindows() {
    // Cmd+K or a popover is key; the main window still says which chat is open.
    let panel = HangReportContext.pick(key: "CommandBarPanel", main: "MainWindowController") { "unused" }
    #expect(panel.front == "CommandBarPanel")
    #expect(panel.main == "MainWindowController")

    // An inactive app has neither; the frontmost window that could be main stands in for both.
    let inactive = HangReportContext.pick(key: String?.none, main: nil) { "MainWindowController" }
    #expect(inactive.front == "MainWindowController")
    #expect(inactive.main == "MainWindowController")

    let noWindows = HangReportContext.pick(key: String?.none, main: nil) { nil }
    #expect(noWindows.front == nil)
    #expect(noWindows.main == nil)
  }

  @Test("a screen change before observing starts reads nothing")
  @MainActor
  func screenChangeBeforeStart() {
    let context = HangReportContext()
    context.screenChanged()
    let event = Event(level: .error)
    let exception = Exception(value: "App hanging for at least 2000 ms.", type: "App Hanging")
    exception.mechanism = Mechanism(type: "AppHang")
    event.exceptions = [exception]
    context.annotate(event, detectionDelay: 2)
    #expect(event.tags?["hang.window"] == "unknown")
    #expect(event.tags?["hang.screen"] == "unknown")
  }

  @Test("reads a live thread's priority and CPU time")
  func liveThread() throws {
    let state = try #require(HangReportContext.mainThread(port: pthread_mach_thread_np(pthread_self())))
    #expect(state.priority > 0)
    #expect(state.cpuTime > 0)
  }
}
#endif
