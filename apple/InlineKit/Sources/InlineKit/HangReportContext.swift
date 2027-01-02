#if os(macOS)
import AppKit
import Logger
import os
import Sentry

/// A window controller that names the screen it shows, for hang reports.
///
/// Return type and case names only (`chat.thread`, `chatInfo.files`): never ids, titles, names or anything a person typed.
@MainActor
public protocol HangReportScreenNaming: AnyObject {
  var hangReportScreen: String { get }
}

/// Says whether a reported hang was one a person could see, and which window and screen were in front.
///
/// Sentry's macOS detector also reports an inactive app with no visible window, where the system may be running the whole
/// process at background priority. The tags tell those apart; `app.hang` records how long the hang lasted once it ends.
/// The window and screen are recorded when focus or a route changes, not while the app runs, so they cost nothing then.
final class HangReportContext: Sendable {
  struct Windows: Equatable, Sendable {
    var visible: Bool
    var appActive: Bool
    /// Type name of the front window's controller (or of the window when it has none); nil with no window.
    /// A panel, popover or sheet in front names itself here.
    var front: String? = nil
    /// What the main window's controller says it shows. Panels and popovers never become main, so the screen behind
    /// Cmd+K or a reaction picker is still named.
    var screen: String? = nil
  }

  /// Longer type names (deeply generic ones) are cut; Sentry keeps 200 characters of a tag.
  static let maxNameLength = 120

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
      NSWindow.didBecomeKeyNotification,
      NSWindow.didBecomeMainNotification,
      NSApplication.didBecomeActiveNotification,
      NSApplication.didResignActiveNotification,
    ] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
        MainActor.assumeIsolated { self?.refreshWindows() }
      }
    }
    // A closing window can still be key while its notification runs; look again once it is gone.
    NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: nil) { [weak self] _ in
      DispatchQueue.main.async {
        MainActor.assumeIsolated { self?.refreshWindows() }
      }
    }
    refreshWindows()
  }

  /// Records the front window and screen again after a window changed what it shows. Does nothing before
  /// `startObserving`, so it costs nothing when Sentry is off.
  @MainActor
  func screenChanged() {
    guard mainThreadPort.withLock({ $0 != nil }) else { return }
    refreshWindows()
  }

  @MainActor
  private func refreshWindows() {
    let picked = Self.pick(
      key: NSApp.keyWindow,
      main: NSApp.mainWindow,
      // Only needed when there is no main window, mostly while the app is inactive.
      frontmostMainCapable: { NSApp.orderedWindows.first { $0.canBecomeMain && $0.isVisible } }
    )
    let current = Windows(
      // Menu bar items are windows too and are always visible; only count windows that can be the main one.
      visible: NSApp.windows.contains { $0.canBecomeMain && $0.occlusionState.contains(.visible) },
      appActive: NSApp.isActive,
      front: picked.front.map { Self.typeName(of: $0.windowController ?? $0) },
      screen: (picked.main?.windowController as? HangReportScreenNaming).map { Self.clipped($0.hangReportScreen) }
    )
    windows.withLock { $0 = current }
    PerformanceMonitor.shared.show(Self.performanceScreen(named: current.screen))
  }

  /// The main window's screen as performance numbers are grouped by it.
  static func performanceScreen(named screen: String?) -> PerformanceMonitor.Screen {
    guard let screen else { return .other }
    if screen.hasPrefix("chat.") { return .chat }
    return ["empty", "allChats", "archivedChats"].contains(screen) ? .home : .other
  }

  /// The window in front names `hang.window`; the main window names `hang.screen`. An inactive app has neither key nor
  /// main window, so the frontmost visible one that could be main stands in for both.
  static func pick<Window>(
    key: Window?,
    main: Window?,
    frontmostMainCapable: () -> Window?
  ) -> (front: Window?, main: Window?) {
    let main = main ?? frontmostMainCapable()
    return (key ?? main, main)
  }

  static func typeName(of object: AnyObject) -> String {
    clipped(String(describing: type(of: object)))
  }

  static func clipped(_ name: String) -> String {
    String(name.prefix(maxNameLength))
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
    // "unknown" before the first look at the windows; "none" when there was no window or it names no screen.
    func name(_ value: String?) -> String {
      windows == nil ? "unknown" : value ?? "none"
    }
    return [
      "hang.visible": tag(windows?.visible),
      "hang.app_active": tag(windows?.appActive),
      "hang.throttled": tag(mainThread?.isThrottled),
      "hang.window": name(windows?.front),
      "hang.screen": name(windows?.screen),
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
