#if os(macOS)
import AppKit
import Combine
import CoreGraphics
import Foundation
import IOKit.pwr_mgt

/// Runs Zen on the Mac that turned it on.
///
/// Zen itself is only an end time in the synced settings (`quietUntil`), the same on every device. This
/// keeps moving that time a little ahead while the user is at the Mac and clears it when they step away.
/// A Mac that loses power or the network stops moving it, so no device stays quiet for long after.
@MainActor
public final class ZenKeeper: ObservableObject {
  public static let shared = ZenKeeper(monitor: .shared)

  /// Nobody touched the Mac and nothing kept its screen awake for this long: the user left.
  static let awayAfter: TimeInterval = 15 * 60
  /// An app can keep the screen awake forever; Zen can't last forever.
  static let longest: TimeInterval = 4 * 60 * 60
  static let lease: TimeInterval = 20 * 60
  static let renewEvery: TimeInterval = 5 * 60
  private static let checkEvery: Duration = .seconds(30)
  private static let startedAtKey = "zen.startedAt"

  /// When Zen was turned on here. Nil when it is off, or was turned on at another Mac.
  @Published public private(set) var startedAt: Date?

  private let monitor: QuietMonitor
  private let defaults: UserDefaults
  private let presence: @MainActor (_ now: Date) -> Date
  private let now: @MainActor () -> Date
  private var lastPresentAt: Date = .distantPast
  private var leaseEnd: Date = .distantPast
  private var checks: Task<Void, Never>?
  private var cancellables = Set<AnyCancellable>()

  init(
    monitor: QuietMonitor,
    defaults: UserDefaults = .shared,
    presence: @escaping @MainActor (_ now: Date) -> Date = ZenKeeper.lastPresence(now:),
    now: @escaping @MainActor () -> Date = { Date() }
  ) {
    self.monitor = monitor
    self.defaults = defaults
    self.presence = presence
    self.now = now

    // The app was restarted during Zen.
    if monitor.state.reason == .zen, let startedAt = defaults.object(forKey: Self.startedAtKey) as? Date {
      keep(since: startedAt, leaseEnd: monitor.state.changesAt ?? now())
    } else {
      defaults.removeObject(forKey: Self.startedAtKey)
    }

    // Ended on another device, ran out while the Mac slept, or signed out.
    monitor.$state
      .dropFirst()
      .sink { [weak self] state in
        MainActor.assumeIsolated {
          if state.reason != .zen { self?.stop() }
        }
      }
      .store(in: &cancellables)
    NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didWakeNotification)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        MainActor.assumeIsolated { self?.check() }
      }
      .store(in: &cancellables)
  }

  public var isOn: Bool { monitor.state.reason == .zen }

  public func setOn(_ on: Bool) {
    guard on != isOn else { return }
    if on { start() } else { end() }
  }

  // MARK: - Zen

  private func start() {
    let now = now()
    keep(since: now, leaseEnd: now.addingTimeInterval(Self.lease))
    monitor.setZen(until: leaseEnd)
  }

  private func end() {
    stop()
    if monitor.state.reason == .zen { monitor.end() }
  }

  private func keep(since startedAt: Date, leaseEnd: Date) {
    self.startedAt = startedAt
    self.leaseEnd = leaseEnd
    lastPresentAt = now()
    defaults.set(startedAt, forKey: Self.startedAtKey)
    checks?.cancel()
    checks = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.checkEvery)
        guard !Task.isCancelled else { return }
        self?.check()
      }
    }
  }

  private func stop() {
    checks?.cancel()
    checks = nil
    startedAt = nil
    defaults.removeObject(forKey: Self.startedAtKey)
  }

  func check() {
    guard let startedAt else { return }
    let now = now()
    let present = min(presence(now), now)
    // Coming back after a long absence (the Mac slept) ends Zen too, not only being away now.
    let wasAway = max(present.timeIntervalSince(lastPresentAt), now.timeIntervalSince(present)) >= Self.awayAfter
    guard !wasAway, now.timeIntervalSince(startedAt) < Self.longest else {
      end()
      return
    }
    lastPresentAt = max(lastPresentAt, present)

    guard leaseEnd.timeIntervalSince(now) <= Self.lease - Self.renewEvery else { return }
    leaseEnd = now.addingTimeInterval(Self.lease)
    monitor.setZen(until: leaseEnd)
  }

  // MARK: - Presence

  /// When the user was last at the Mac: the last key or mouse move, or now while something (a call, a
  /// video) keeps the screen awake. Both can be read without asking for permission.
  private static func lastPresence(now: Date) -> Date {
    if isScreenKeptAwake { return now }
    guard let anyInput = CGEventType(rawValue: ~0) else { return now }
    let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)
    return now.addingTimeInterval(-idle)
  }

  private static var isScreenKeptAwake: Bool {
    var counts: Unmanaged<CFDictionary>?
    guard IOPMCopyAssertionsStatus(&counts) == kIOReturnSuccess,
          let assertions = counts?.takeRetainedValue() as? [String: Int]
    else { return false }
    return (assertions[kIOPMAssertPreventUserIdleDisplaySleep as String] ?? 0) > 0
  }
}
#endif
