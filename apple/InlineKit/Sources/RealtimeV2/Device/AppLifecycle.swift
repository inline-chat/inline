import Foundation

#if canImport(UIKit)
import UIKit

/// Watches the app come and go. Leaving asks the system for a little time, in
/// which the connection stays, so a quick trip to another app costs no reconnect.
@MainActor
final class AppLifecycle {
  static let backgroundTime: Duration = .seconds(20)

  private let center: NotificationCenter
  private let isInFront: @MainActor () -> Bool
  private let makeLease: BackgroundLease.Factory
  private var report: DeviceEvent.Report?
  private var observers: [any NSObjectProtocol] = []
  private var lease: BackgroundLease?
  private var isForeground = false
  private var isRetained = false

  nonisolated init(
    center: NotificationCenter = .default,
    isInFront: @escaping @MainActor () -> Bool = { UIApplication.shared.applicationState == .active },
    makeLease: @escaping BackgroundLease.Factory = BackgroundLease.init
  ) {
    self.center = center
    self.isInFront = isInFront
    self.makeLease = makeLease
  }

  func start(report: @escaping DeviceEvent.Report) {
    guard self.report == nil else { return }
    self.report = report
    observe(UIApplication.willResignActiveNotification) { $0.beginLease() }
    observe(UIApplication.didEnterBackgroundNotification) { $0.enteredBackground() }
    observe(UIApplication.didBecomeActiveNotification) { $0.becameActive() }
    isForeground = isInFront()
    report(.foreground(isForeground))
  }

  func stop() {
    observers.forEach(center.removeObserver)
    observers.removeAll()
    lease?.end()
    lease = nil
    report = nil
  }

  private func observe(_ name: Notification.Name, _ body: @escaping @MainActor (AppLifecycle) -> Void) {
    observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated {
        if let self { body(self) }
      }
    })
  }

  /// Asked for while still in front: in the background it may be too late.
  private func beginLease() {
    guard isForeground, lease == nil else { return }
    lease = makeLease(Self.backgroundTime) { [weak self] in self?.leaseExpired() }
  }

  private func enteredBackground() {
    guard isForeground else { return }
    beginLease()
    isForeground = false
    if lease?.isHeld == true {
      isRetained = true
      report?(.retained(true))
    }
    report?(.foreground(false))
  }

  private func becameActive() {
    if !isForeground {
      isForeground = true
      report?(.foreground(true))
    }
    release()
  }

  private func leaseExpired() {
    // Coming back wins when both happen at once.
    if isInFront() { becameActive() } else { release() }
  }

  private func release() {
    lease?.end()
    lease = nil
    guard isRetained else { return }
    isRetained = false
    report?(.retained(false))
  }
}

/// Time to keep running in the background, ended by the system or after a while.
@MainActor
final class BackgroundLease {
  typealias Factory = @MainActor (_ duration: Duration, _ expired: @escaping @MainActor () -> Void) -> BackgroundLease

  private var identifier = UIBackgroundTaskIdentifier.invalid
  private var timer: Task<Void, Never>?
  private let endTask: @MainActor (UIBackgroundTaskIdentifier) -> Void

  var isHeld: Bool { identifier != .invalid }

  convenience init(_ duration: Duration, expired: @escaping @MainActor () -> Void) {
    self.init(
      duration,
      expired: expired,
      beginTask: { UIApplication.shared.beginBackgroundTask(withName: "Realtime connection", expirationHandler: $0) },
      endTask: { UIApplication.shared.endBackgroundTask($0) }
    )
  }

  init(
    _ duration: Duration,
    expired: @escaping @MainActor () -> Void,
    beginTask: @MainActor (@escaping @MainActor @Sendable () -> Void) -> UIBackgroundTaskIdentifier,
    endTask: @escaping @MainActor (UIBackgroundTaskIdentifier) -> Void
  ) {
    self.endTask = endTask
    identifier = beginTask { [weak self] in self?.expire(expired) }
    guard isHeld else { return }
    timer = Task { [weak self] in
      try? await Task.sleep(for: duration)
      if !Task.isCancelled { self?.expire(expired) }
    }
  }

  func end() {
    timer?.cancel()
    timer = nil
    guard isHeld else { return }
    endTask(identifier)
    identifier = .invalid
  }

  private func expire(_ expired: @MainActor () -> Void) {
    guard isHeld else { return }
    end()
    expired()
  }
}
#elseif canImport(AppKit)
import AppKit

/// Watches the app come forward and the Mac sleep. A Mac app stays connected
/// whether or not it is in front.
@MainActor
final class AppLifecycle {
  private var observers: [(NotificationCenter, any NSObjectProtocol)] = []

  nonisolated init() {}

  func start(report: @escaping DeviceEvent.Report) {
    guard observers.isEmpty else { return }
    report(.foreground(true))
    let workspace = NSWorkspace.shared.notificationCenter
    observe(.default, NSApplication.didBecomeActiveNotification) { report(.activated) }
    observe(workspace, NSWorkspace.willSleepNotification) { report(.willSleep) }
    observe(workspace, NSWorkspace.didWakeNotification) { report(.didWake) }
  }

  func stop() {
    for (center, observer) in observers { center.removeObserver(observer) }
    observers.removeAll()
  }

  private func observe(_ center: NotificationCenter, _ name: Notification.Name, _ body: @escaping @Sendable () -> Void) {
    observers.append((center, center.addObserver(forName: name, object: nil, queue: .main) { _ in body() }))
  }
}
#endif
