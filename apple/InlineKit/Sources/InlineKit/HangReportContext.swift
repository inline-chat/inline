#if os(macOS)
import AppKit
import Logger
import os
import Sentry

/// Says whether a reported hang was one a person could see.
///
/// Sentry's macOS detector also reports an inactive app with no visible window, where the system may be running the whole
/// process at background priority. The tags tell those apart; `app.hang` records how long the hang lasted once it ends.
final class HangReportContext: Sendable {
  struct Windows: Equatable, Sendable {
    var visible: Bool
    var appActive: Bool
  }

  struct MainThread: Equatable, Sendable {
    /// The base priority. The current one also drops for any thread that stays busy while others compete,
    /// which would mark a busy, visible hang on a loaded Mac as throttled.
    var priority: Int
    var cpuTime: TimeInterval

    /// The kernel caps background work (App Nap included) at this priority; a normal main thread runs near 46.
    static let backgroundPriority = 4

    var isThrottled: Bool { priority <= Self.backgroundPriority }
  }

  static let shared = HangReportContext()

  /// As of the last time the main thread ran; nil until `startObserving`. A hung main thread can't be asked.
  private let windows = OSAllocatedUnfairLock<Windows?>(initialState: nil)
  private let mainThreadPort = OSAllocatedUnfairLock<thread_act_t?>(initialState: nil)

  @MainActor
  func startObserving() {
    let isFirstStart = mainThreadPort.withLock { port in
      guard port == nil else { return false }
      port = pthread_mach_thread_np(pthread_self())
      return true
    }
    guard isFirstStart else { return }

    for name in [
      NSWindow.didChangeOcclusionStateNotification,
      NSApplication.didBecomeActiveNotification,
      NSApplication.didResignActiveNotification,
    ] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
        MainActor.assumeIsolated { self?.refreshWindows() }
      }
    }
    refreshWindows()
  }

  @MainActor
  private func refreshWindows() {
    let current = Windows(
      // Menu bar items are windows too and are always visible; only count windows that can be the main one.
      visible: NSApp.windows.contains { $0.canBecomeMain && $0.occlusionState.contains(.visible) },
      appActive: NSApp.isActive
    )
    windows.withLock { $0 = current }
  }

  /// Runs on the hang detector's thread while the main thread is still blocked.
  func annotate(_ event: Event, detectionDelay: TimeInterval) {
    guard event.exceptions?.first?.mechanism?.type == "AppHang" else { return }

    let windows = windows.withLock { $0 }
    let port = mainThreadPort.withLock { $0 }
    let mainThread = port.flatMap(Self.mainThread(port:))

    event.tags = (event.tags ?? [:]).merging(Self.tags(windows: windows, mainThread: mainThread)) { _, new in new }
    if let mainThread {
      var context = event.context ?? [:]
      context["hang"] = ["main_thread_priority": mainThread.priority]
      event.context = context
    }

    let reportedAt = ProcessInfo.processInfo.systemUptime
    DispatchQueue.main.async {
      let elapsed = ProcessInfo.processInfo.systemUptime - reportedAt
      let cpuTime = port.flatMap(Self.mainThread(port:)).flatMap { end in
        mainThread.map { end.cpuTime - $0.cpuTime }
      }
      PerformanceTrace.healthEvent("app.hang", data: Self.endData(
        windows: windows,
        mainThread: mainThread,
        detectionDelay: detectionDelay,
        elapsed: elapsed,
        cpuTime: cpuTime
      ))
    }
  }

  static func tags(windows: Windows?, mainThread: MainThread?) -> [String: String] {
    func tag(_ value: Bool?) -> String {
      value.map { $0 ? "yes" : "no" } ?? "unknown"
    }
    return [
      "hang.visible": tag(windows?.visible),
      "hang.app_active": tag(windows?.appActive),
      "hang.throttled": tag(mainThread?.isThrottled),
    ]
  }

  /// `duration_ms` covers the whole hang. `elapsed_ms` and `cpu_ms` cover the part after it was reported: a busy main
  /// thread has them close together, a waiting or starved one has little CPU time.
  static func endData(
    windows: Windows?,
    mainThread: MainThread?,
    detectionDelay: TimeInterval,
    elapsed: TimeInterval,
    cpuTime: TimeInterval?
  ) -> [String: Any] {
    func milliseconds(_ interval: TimeInterval) -> Int { Int((interval * 1_000).rounded()) }
    var data: [String: Any] = [
      "duration_ms": milliseconds(detectionDelay + elapsed),
      "elapsed_ms": milliseconds(elapsed),
    ]
    data["cpu_ms"] = cpuTime.map(milliseconds)
    data["visible"] = windows?.visible
    data["app_active"] = windows?.appActive
    data["throttled"] = mainThread?.isThrottled
    return data
  }

  static func mainThread(port: thread_act_t) -> MainThread? {
    var info = thread_extended_info()
    var count = mach_msg_type_number_t(MemoryLayout<thread_extended_info>.size / MemoryLayout<natural_t>.size)
    let result = withUnsafeMutablePointer(to: &info) { pointer in
      pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        thread_info(port, thread_flavor_t(THREAD_EXTENDED_INFO), $0, &count)
      }
    }
    guard result == KERN_SUCCESS else { return nil }
    return MainThread(
      priority: Int(info.pth_priority),
      cpuTime: TimeInterval(info.pth_user_time + info.pth_system_time) / TimeInterval(NSEC_PER_SEC)
    )
  }
}
#endif
