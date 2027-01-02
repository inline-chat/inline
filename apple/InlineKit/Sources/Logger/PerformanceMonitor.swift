import Foundation
import QuartzCore

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// How fast the app is for the people using it, as health events:
///
/// - `app.launch`: one per launch, from the start of the process to the first usable screen.
/// - `chat.open`: one per chat opened, from the tap to its messages.
/// - `chat.send`: one per text sent, from the key or tap to the message in the list.
/// - `app.response`: how long the screen took to answer taps and keys, one per screen and visit.
/// - `app.smoothness`: lags, hitches, hangs and freezes while the app was in use, one per screen and visit.
/// - `app.system_day`: what the system itself measured in a day (`SystemReports`).
///
/// A visit ends when the app leaves the front, or after ten minutes there. Nothing runs while the app is idle: work is
/// timed when the main run loop wakes and sleeps anyway. Events carry times, counts and fixed words, never what or who
/// was on screen.
@MainActor
public final class PerformanceMonitor {
  public enum Screen: String, CaseIterable, Sendable {
    /// The list of chats, or a Mac window with no chat open.
    case home
    case chat
    case other
  }

  public enum Content: String, CaseIterable, Sendable { case main, onboarding }
  enum LaunchKind: String, CaseIterable { case cold, prewarmed }
  enum Outcome: String, CaseIterable {
    case shown, failed
    /// Counted without a time: what shows this late may belong to another visit of the same chat.
    case late = "over_5s"
  }

  enum Input: String, CaseIterable {
    /// A finger lifted, or a mouse click: its press or its release, whichever took longer.
    case tap
    /// A key pressed on the Mac. Elsewhere a change to a text field, timed from when it reached the app.
    case key
  }

  enum Press {
    case mouseDown, mouseUp, touch, key
  }

  typealias Send = @MainActor (_ event: String, _ data: [String: Any]) -> Void

  static let launchEvent = "app.launch"
  static let chatOpenEvent = "chat.open"
  static let chatSendEvent = "chat.send"
  static let responseEvent = "app.response"
  static let smoothnessEvent = "app.smoothness"

  static let longestWait: TimeInterval = 5
  /// An app in front that nobody has touched for this long is not in use.
  static let idleAfter: TimeInterval = 60
  static let longestInputDelay: TimeInterval = 60
  static let longestWindow: TimeInterval = 600
  /// A list can go away in the middle of a scroll and never say that it ended.
  static let longestScroll: TimeInterval = 15
  static let longestLaunch: TimeInterval = 180
  /// The main thread is busy from the start of a launch a person asked for until the app comes to the front. One the
  /// system started in the background sleeps in between.
  static let longestLaunchSleep: TimeInterval = 1

  public static let shared = PerformanceMonitor()

  /// Something a person asked for and is waiting to see.
  private struct Wait {
    let startedAt: TimeInterval
    var longestBlock: TimeInterval = 0
    /// Ready, and on screen once this pass of the run loop has drawn it.
    var isReady = false

    mutating func blocked(from start: TimeInterval, to end: TimeInterval) {
      longestBlock = max(longestBlock, end - max(start, startedAt))
    }
  }

  private struct ResponseKey: Hashable {
    let screen: Screen
    let input: Input
  }

  private let send: Send
  private let clock: @MainActor () -> TimeInterval
  private let deviceState: @MainActor () -> [String: Any]

  private var isStarted = false
  private var isActive = false

  private var processStartedAt: TimeInterval?
  private var launchKind = LaunchKind.cold
  private var launchSleep: TimeInterval = 0
  private var cameToFront = false
  private var hasLaunched = false
  /// A launch whose first screen was ready before the app came to the front.
  private var finishedLaunch: (content: Content, duration: TimeInterval)?

  private var blockStartedAt: TimeInterval?
  private var sleptAt: TimeInterval?

  private var screen = Screen.home
  private var screenSince: TimeInterval?
  private var windowStartedAt: TimeInterval = 0
  private var samples: [Screen: SmoothnessSample] = [:]
  private var responses: [ResponseKey: ResponseSample] = [:]

  private var lastUsedAt: TimeInterval = 0
  /// A block that began while nobody was using the app. It counts if someone tried to during it.
  private var idleBlock: (start: TimeInterval, end: TimeInterval)?
  /// Taps and keys the screen has not answered yet.
  private var presses: [(kind: Press, at: TimeInterval)] = []
  /// How long a mouse button's press took, until its release is answered too. Controls that track the mouse themselves
  /// never show the release.
  private var mouseDownAnswer: TimeInterval?

  private var open: Wait?
  private var sending: Wait?

  private var scrollStartedAt: TimeInterval?

  init(
    send: @escaping Send = PerformanceMonitor.record,
    clock: @escaping @MainActor () -> TimeInterval = { CACurrentMediaTime() },
    deviceState: @escaping @MainActor () -> [String: Any] = PerformanceMonitor.currentDeviceState
  ) {
    self.send = send
    self.clock = clock
    self.deviceState = deviceState
  }

  // MARK: - Start

  /// Call before Sentry starts: both listen for the app leaving the front, and the summary sent then has to be in
  /// Sentry's buffer by the time Sentry writes it out.
  public func start() {
    guard !isStarted else { return }
    let isPrewarmed = ProcessInfo.processInfo.environment["ActivePrewarm"] == "1"
    begin(processAge: isPrewarmed ? nil : Self.processAge())
    observeRunLoop()
    observeApp()
    observeScrolling()
    observeInput()
  }

  /// A prewarmed process has no useful age: the system may have started it hours before the person did.
  func begin(processAge: TimeInterval?) {
    isStarted = true
    launchKind = processAge == nil ? .prewarmed : .cold
    processStartedAt = processAge.map { clock() - $0 }
  }

  // MARK: - Launch

  func didFinishLaunching() {
    if launchKind == .prewarmed { processStartedAt = clock() }
  }

  func cameForward() {
    guard !cameToFront else { return }
    cameToFront = true
    reportLaunch()
  }

  /// The first screen a person can use is in place. The launch ends once this pass of the main run loop has drawn it.
  public func contentAppeared(_ content: Content) {
    guard isStarted, !hasLaunched else { return }
    DispatchQueue.main.async { self.launched(content) }
  }

  func launched(_ content: Content) {
    guard !hasLaunched else { return }
    hasLaunched = true
    let now = clock()
    restartWindow(at: now)
    guard let processStartedAt else { return }
    finishedLaunch = (content, now - processStartedAt)
    reportLaunch()
  }

  private func reportLaunch() {
    guard cameToFront, let (content, duration) = finishedLaunch else { return }
    finishedLaunch = nil
    guard launchSleep < Self.longestLaunchSleep, duration < Self.longestLaunch else { return }
    report(Self.launchEvent, [
      "duration_ms": duration.milliseconds,
      "launch_kind": launchKind.rawValue,
      "launch_content": content.rawValue,
    ])
  }

  // MARK: - Chat open

  public func chatOpenBegan() {
    guard isStarted, hasLaunched else { return }
    open = Wait(startedAt: clock())
  }

  /// Call in the run loop pass after the one that laid the messages out.
  public func chatOpened(list: String, readMs: Int? = nil, buildMs: Int? = nil) {
    guard let open else { return }
    self.open = nil
    report(Self.chatOpenEvent, outcome(of: open, ["list": list, "read_ms": readMs, "build_ms": buildMs]))
  }

  public func chatOpenFailed() {
    guard open != nil else { return }
    open = nil
    report(Self.chatOpenEvent, ["wait_outcome": Outcome.failed.rawValue])
  }

  // MARK: - Chat send

  /// A text was sent. Counts from the key or tap that sent it.
  public func sendBegan() {
    guard screenSince != nil else { return }
    sending = Wait(startedAt: presses.last?.at ?? clock())
  }

  /// The message just sent is in the list, which draws it in this pass of the run loop.
  public func sentMessageAppeared() {
    sending?.isReady = true
  }

  private func outcome(of wait: Wait, _ details: [String: Any?] = [:]) -> [String: Any] {
    let duration = clock() - wait.startedAt
    guard duration < Self.longestWait else { return ["wait_outcome": Outcome.late.rawValue] }
    return details.compactMapValues { $0 }.merging([
      "wait_outcome": Outcome.shown.rawValue,
      "duration_ms": duration.milliseconds,
      "stall_ms": wait.longestBlock.milliseconds,
    ]) { _, value in value }
  }

  // MARK: - Use

  /// A person pressed something. The screen has answered once the run loop has drawn and goes to sleep.
  func pressed(_ kind: Press, at time: TimeInterval) {
    used(at: time)
    guard screenSince != nil else { return }
    presses.append((kind, plausible(time)))
  }

  func used(at time: TimeInterval) {
    guard screenSince != nil else { return }
    if let idleBlock, plausible(time) <= idleBlock.end { count(from: idleBlock.start, to: idleBlock.end) }
    idleBlock = nil
    let now = clock()
    if now > lastUsedAt + Self.idleAfter { countActiveTime(until: now) }
    lastUsedAt = now
  }

  /// An event made by a program can carry any time, often zero.
  private func plausible(_ time: TimeInterval) -> TimeInterval {
    let now = clock()
    return time <= now && time > now - Self.longestInputDelay ? time : now
  }

  private func answerPresses(at now: TimeInterval) {
    guard !presses.isEmpty else { return }
    for (kind, time) in presses {
      let duration = now - time
      switch kind {
        case .mouseDown:
          finishClick()
          mouseDownAnswer = duration
        case .mouseUp: finishClick(release: duration)
        case .touch: answered(.tap, in: duration)
        case .key: answered(.key, in: duration)
      }
    }
    presses.removeAll(keepingCapacity: true)
  }

  private func finishClick(release: TimeInterval = 0) {
    let duration = max(mouseDownAnswer ?? 0, release)
    mouseDownAnswer = nil
    if duration > 0 { answered(.tap, in: duration) }
  }

  private func answered(_ input: Input, in duration: TimeInterval) {
    responses[ResponseKey(screen: screen, input: input), default: ResponseSample()].add(duration)
  }

  // MARK: - Screen

  public func show(_ screen: Screen) {
    guard isStarted, screen != self.screen else { return }
    finishClick()
    countActiveTime(until: clock())
    self.screen = screen
    showToSystem()
  }

  /// Hangs and hitches the system measures are told apart by screen too.
  private func showToSystem() {
    if #available(iOS 27.0, macOS 27.0, *) { SystemReports.shared?.show(isActive ? screen : nil) }
  }

  /// Call once Sentry has started: a report can be waiting.
  public func receiveSystemReports() {
    guard #available(iOS 27.0, macOS 27.0, *), SystemReports.shared == nil else { return }
    SystemReports.shared = SystemReports()
    showToSystem()
  }

  // MARK: - Front and back

  func becameActive() {
    guard !isActive else { return }
    isActive = true
    cameForward()
    // What ran before the app was in front is not something a person waited for.
    blockStartedAt = nil
    restartWindow(at: clock())
    showToSystem()
  }

  func resignedActive() {
    guard isActive else { return }
    open = nil
    sending = nil
    presses.removeAll()
    scrollEnded()
    sendSummary(at: clock())
    isActive = false
    screenSince = nil
    showToSystem()
  }

  private func restartWindow(at now: TimeInterval) {
    windowStartedAt = now
    lastUsedAt = now
    idleBlock = nil
    screenSince = isActive && hasLaunched ? now : nil
  }

  private func countActiveTime(until now: TimeInterval) {
    guard let since = screenSince else { return }
    let end = min(now, lastUsedAt + Self.idleAfter)
    if end > since { samples[screen, default: SmoothnessSample()].active += end - since }
    screenSince = now
  }

  private func sendSummary(at now: TimeInterval) {
    finishClick()
    countActiveTime(until: now)
    windowStartedAt = now
    for screen in Screen.allCases {
      if let sample = samples[screen], sample.isWorthSending {
        samples[screen] = nil
        report(Self.smoothnessEvent, sample.data.merging(["screen": screen.rawValue]) { value, _ in value })
      }
      for input in Input.allCases {
        let key = ResponseKey(screen: screen, input: input)
        guard let sample = responses[key], sample.isWorthSending else { continue }
        responses[key] = nil
        report(Self.responseEvent, sample.data.merging([
          "screen": screen.rawValue, "input": input.rawValue,
        ]) { value, _ in value })
      }
    }
  }

  // MARK: - Main thread

  /// When the work the main thread is doing now began.
  var workStartedAt: TimeInterval { blockStartedAt ?? clock() }

  func runLoopWoke() {
    let now = clock()
    if let sleptAt, !cameToFront { launchSleep += now - sleptAt }
    sleptAt = nil
    blockStartedAt = now
  }

  /// The main run loop finished a piece of work. It sleeps now, or goes straight on with the next piece.
  func runLoopFinishedWork(sleeps: Bool) {
    let now = clock()
    if let started = blockStartedAt { blocked(from: started, to: now) }
    blockStartedAt = sleeps ? nil : now
    sleptAt = sleeps ? now : nil
    if sleeps {
      answerPresses(at: now)
      if let sending, sending.isReady {
        self.sending = nil
        report(Self.chatSendEvent, outcome(of: sending))
      }
    }
    if screenSince != nil, !isScrolling, now - windowStartedAt >= Self.longestWindow { sendSummary(at: now) }
  }

  private func blocked(from start: TimeInterval, to end: TimeInterval) {
    open?.blocked(from: start, to: end)
    sending?.blocked(from: start, to: end)
    guard end - start >= SmoothnessSample.lag, screenSince != nil else { return }
    if start <= lastUsedAt + Self.idleAfter { count(from: start, to: end) } else { idleBlock = (start, end) }
  }

  private func count(from start: TimeInterval, to end: TimeInterval) {
    samples[screen, default: SmoothnessSample()].blocked(for: end - start, scrolling: isScrolling)
  }

  // MARK: - Scrolling

  private var isScrolling: Bool {
    scrollStartedAt.map { clock() - $0 < Self.longestScroll } ?? false
  }

  /// System scroll views are seen without this; lists that scroll by themselves call it.
  public func scrollBegan() {
    guard isStarted, screenSince != nil, !isScrolling else { return }
    scrollEnded()
    used(at: clock())
    scrollStartedAt = clock()
  }

  public func scrollEnded() {
    guard let scrollStartedAt else { return }
    samples[screen, default: SmoothnessSample()].scrolled += min(clock() - scrollStartedAt, Self.longestScroll)
    self.scrollStartedAt = nil
  }

  // MARK: - Sending

  private func report(_ event: String, _ data: [String: Any]) {
    send(event, data.merging(deviceState()) { value, _ in value })
  }

  static func record(_ event: String, _ data: [String: Any]) {
    #if DEBUG
    let fields = data.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }
    NSLog("PERFORMANCE %@ %@", event, fields.joined(separator: " "))
    #endif
    PerformanceTrace.healthEvent(event, data: data)
  }

  static func currentDeviceState() -> [String: Any] {
    let process = ProcessInfo.processInfo
    return ["low_power": process.isLowPowerModeEnabled, "thermal": process.thermalState.name]
  }

  private static func processAge() -> TimeInterval? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&name, u_int(name.count), &info, &size, nil, 0) == 0 else { return nil }
    let start = info.kp_proc.p_un.__p_starttime
    return Date().timeIntervalSince1970 - (TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000)
  }
}

// MARK: - What the system tells us

private extension PerformanceMonitor {
  func observeRunLoop() {
    // First after waking and last before sleeping, so the work includes layout and drawing, which Core Animation does
    // in its own observer just before the sleep.
    observe(.commonModes, [.afterWaiting], order: .min) { monitor, _ in monitor.runLoopWoke() }
    observe(.commonModes, [.beforeTimers, .beforeWaiting], order: .max) { monitor, activity in
      monitor.runLoopFinishedWork(sleeps: activity == .beforeWaiting)
    }
  }

  func observe(
    _ mode: CFRunLoopMode, _ activities: CFRunLoopActivity, order: CFIndex,
    _ action: @escaping @MainActor (PerformanceMonitor, CFRunLoopActivity) -> Void
  ) {
    let observer = CFRunLoopObserverCreateWithHandler(nil, activities.rawValue, true, order) { [weak self] _, activity in
      MainActor.assumeIsolated {
        guard let self else { return }
        action(self, activity)
      }
    }
    CFRunLoopAddObserver(CFRunLoopGetMain(), observer, mode)
  }

  func observe(_ name: Notification.Name, _ action: @escaping @MainActor (PerformanceMonitor) -> Void) {
    NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self else { return }
        action(self)
      }
    }
  }

  #if os(macOS)
  func observeApp() {
    observe(NSApplication.didFinishLaunchingNotification) { $0.didFinishLaunching() }
    observe(NSApplication.didBecomeActiveNotification) { $0.becameActive() }
    observe(NSApplication.willResignActiveNotification) { $0.resignedActive() }
    observe(NSApplication.willTerminateNotification) { $0.resignedActive() }
  }

  func observeScrolling() {
    observe(NSScrollView.willStartLiveScrollNotification) { $0.scrollBegan() }
    observe(NSScrollView.didEndLiveScrollNotification) { $0.scrollEnded() }
  }

  func observeInput() {
    _ = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .keyDown, .scrollWheel]) { [weak self] event in
      let type = event.type
      let time = event.timestamp
      MainActor.assumeIsolated {
        guard let self else { return }
        switch type {
          case .scrollWheel: self.used(at: time)
          case .keyDown: self.pressed(.key, at: time)
          case .leftMouseDown: self.pressed(.mouseDown, at: time)
          default: self.pressed(.mouseUp, at: time)
        }
      }
      return event
    }
  }
  #else
  func observeApp() {
    observe(UIApplication.didFinishLaunchingNotification) { $0.didFinishLaunching() }
    observe(UIScene.willEnterForegroundNotification) { $0.cameForward() }
    observe(UIApplication.didBecomeActiveNotification) { $0.becameActive() }
    observe(UIApplication.willResignActiveNotification) { $0.resignedActive() }
    observe(UIApplication.willTerminateNotification) { $0.resignedActive() }
  }

  func observeScrolling() {
    // UIKit runs the main run loop in this mode from the start of a drag until the scroll view rests.
    observe(CFRunLoopMode(RunLoop.Mode.tracking.rawValue as CFString), [.entry, .exit], order: 0) { monitor, activity in
      if activity == .entry { monitor.scrollBegan() } else { monitor.scrollEnded() }
    }
  }

  func observeInput() {
    NotificationCenter.default.addObserver(
      forName: UIWindow.didBecomeVisibleNotification, object: nil, queue: nil
    ) { [weak self] notification in
      // Posted on the main thread.
      let window = notification.object as? UIWindow
      MainActor.assumeIsolated {
        // Every window: menus and pickers have their own, or sit in the keyboard's, over the keys.
        guard let self, let window,
              window.gestureRecognizers?.contains(where: { $0 is TouchWatcher }) != true else { return }
        window.addGestureRecognizer(TouchWatcher(monitor: self))
      }
    }
    // Keys are timed by the text they change, which hardware keyboards and dictation change too.
    observe(UITextView.textDidChangeNotification) { $0.typed() }
    observe(UITextField.textDidChangeNotification) { $0.typed() }
  }
  #endif
}

#if !os(macOS)
/// Sees every touch in a window and never claims one, so all controls keep theirs.
private final class TouchWatcher: UIGestureRecognizer, UIGestureRecognizerDelegate {
  /// A finger down longer than this was answered while it was down (a menu), or never meant to tap.
  private static let longestTap: TimeInterval = 0.5
  private static let farthestTap: CGFloat = 10
  /// Far above every window an app makes.
  private static let keyboardLevel: CGFloat = 10_000_000

  private weak var monitor: PerformanceMonitor?
  private var began: (time: TimeInterval, point: CGPoint)?

  init(monitor: PerformanceMonitor) {
    self.monitor = monitor
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
    delegate = self
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    guard let touch = touches.first else { return }
    monitor?.used(at: touch.timestamp)
    guard !Self.isOnKeyboard(touch) else { return }
    began = (touch.timestamp, touch.location(in: nil))
  }

  /// The keyboard's window also holds the app's message menu when that opens over the keys.
  private static func isOnKeyboard(_ touch: UITouch) -> Bool {
    guard let window = touch.window, window.windowLevel.rawValue >= keyboardLevel else { return false }
    return !sequence(first: touch.view ?? window, next: \.superview).contains { view in
      Bundle(for: type(of: view)).bundlePath.hasPrefix(Bundle.main.bundlePath)
    }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    if let touch = touches.first, let began, touch.timestamp - began.time < Self.longestTap {
      let point = touch.location(in: nil)
      if hypot(point.x - began.point.x, point.y - began.point.y) < Self.farthestTap {
        monitor?.pressed(.touch, at: touch.timestamp)
      }
    }
    state = .failed
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    state = .failed
  }

  override func reset() {
    super.reset()
    began = nil
  }

  func gestureRecognizer(
    _: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith _: UIGestureRecognizer
  ) -> Bool { true }
}

private extension PerformanceMonitor {
  func typed() { pressed(.key, at: workStartedAt) }
}
#endif

extension ProcessInfo.ThermalState {
  var name: String {
    switch self {
      case .nominal: "nominal"
      case .fair: "fair"
      case .serious: "serious"
      case .critical: "critical"
      @unknown default: "unknown"
    }
  }
}
