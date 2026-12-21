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
    #expect(hidden == ["hang.visible": "no", "hang.app_active": "no", "hang.throttled": "yes"])

    let visible = HangReportContext.tags(
      windows: .init(visible: true, appActive: true),
      mainThread: .init(priority: 46, cpuTime: 1)
    )
    #expect(visible == ["hang.visible": "yes", "hang.app_active": "yes", "hang.throttled": "no"])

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

    #expect(Set((event.tags ?? [:]).keys) == ["hang.visible", "hang.app_active", "hang.throttled"])
  }

  @Test("only hang reports are tagged")
  func otherEvents() {
    let event = Event(level: .error)
    HangReportContext().annotate(event, detectionDelay: 2)
    #expect(event.tags == nil)
  }

  @Test("reads a live thread's priority and CPU time")
  func liveThread() throws {
    let state = try #require(HangReportContext.mainThread(port: pthread_mach_thread_np(pthread_self())))
    #expect(state.priority > 0)
    #expect(state.cpuTime > 0)
  }
}
#endif
