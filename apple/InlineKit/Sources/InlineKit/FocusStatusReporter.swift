import Auth
import Combine
import Foundation
import Intents
import Logger
import RealtimeV2
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

/// Reports this device's Focus state while the user shares it with anyone.
///
/// Apple only exposes whether a Focus is on. The app reports when it becomes
/// active, reconnects, and (on macOS, where it usually stays running) on a short
/// poll. On iOS the Intents extension reports changes while the app is closed.
@MainActor
public final class FocusStatusReporter: ObservableObject {
  public static let shared = FocusStatusReporter()

  @Published public private(set) var authorization: INFocusStatusAuthorizationStatus

  private let log = Log.scoped("FocusStatus")
  private var lastSent: (focused: Bool, at: Date)?
  private var cancellables = Set<AnyCancellable>()
  private var pollTimer: Timer?
  private var started = false

  /// Unchanged values are re-sent this often so viewers stay inside the stale window.
  private static let resendInterval: TimeInterval = 60 * 60
  #if os(macOS)
  private static let pollInterval: TimeInterval = 30
  #endif

  /// `INFocusStatusCenter` answers over synchronous XPC and can block for seconds, so it is
  /// only read here, never on the main thread. Serial: a slow answer holds up one thread.
  private nonisolated static let readQueue = DispatchQueue(label: "chat.inline.focus-status", qos: .utility)
  private var isReading = false
  private var needsAnotherRead = false

  private init() {
    // `start()` runs at launch and reads the real value.
    authorization = .notDetermined
  }

  public func start() {
    guard !started else { return }
    started = true

    #if os(iOS)
    NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
      .sink { [weak self] _ in self?.refresh() }
      .store(in: &cancellables)
    #elseif os(macOS)
    NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
      .sink { [weak self] _ in self?.refresh() }
      .store(in: &cancellables)
    pollTimer = Timer.scheduledTimer(withTimeInterval: Self.pollInterval, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.refresh() }
    }
    pollTimer?.tolerance = 10
    #endif

    Api.realtime.stateObject.connectionStatePublisher
      .receive(on: DispatchQueue.main)
      .sink { [weak self] state in
        guard case .connected = state else { return }
        // A reconnect may follow a server restart or a long sleep; report afresh.
        self?.lastSent = nil
        self?.refresh()
      }
      .store(in: &cancellables)

    INUserSettings.current.privacy.$focusStatusRule
      .dropFirst()
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        self?.lastSent = nil
        self?.refresh()
      }
      .store(in: &cancellables)

    refresh()
  }

  /// Shows Apple's prompt. Called from the settings row, never at launch.
  public func requestAuthorization() async {
    let status = await withCheckedContinuation { continuation in
      INFocusStatusCenter.default.requestAuthorization { continuation.resume(returning: $0) }
    }
    authorization = status
    refresh()
  }

  public func refresh() {
    if let userId = Auth.shared.getCurrentUserId() {
      // The Intents extension reads this before reporting a change in the background.
      FocusStatusDirectReport.setSharing(INUserSettings.current.privacy.sharesFocusStatus, userId: userId)
    }
    guard !isReading else {
      needsAnotherRead = true
      return
    }
    isReading = true
    Task { [weak self] in
      let status = await Self.readSystemStatus()
      guard let self else { return }
      isReading = false
      // Report even when something changed during the read. Skipping it would never report on a Mac where a
      // read takes longer than the poll.
      report(status)
      if needsAnotherRead {
        // The answer may already be old, so read again.
        needsAnotherRead = false
        refresh()
      }
    }
  }

  private struct SystemStatus: Sendable {
    var authorization: INFocusStatusAuthorizationStatus
    /// Nil when not authorized, or when the current Focus does not share its status.
    var focused: Bool?
  }

  private nonisolated static func readSystemStatus() async -> SystemStatus {
    await withCheckedContinuation { continuation in
      readQueue.async {
        let center = INFocusStatusCenter.default
        let authorization = center.authorizationStatus
        continuation.resume(returning: SystemStatus(
          authorization: authorization,
          focused: authorization == .authorized ? center.focusStatus.isFocused : nil
        ))
      }
    }
  }

  private func report(_ status: SystemStatus) {
    if authorization != status.authorization { authorization = status.authorization }
    // Sign-in and sharing are read now, not before the wait: either may have changed.
    guard let focused = status.focused,
          Auth.shared.getCurrentUserId() != nil,
          INUserSettings.current.privacy.sharesFocusStatus
    else { return }

    if let lastSent, lastSent.focused == focused, Date().timeIntervalSince(lastSent.at) < Self.resendInterval {
      return
    }
    lastSent = (focused, Date())

    Task { [weak self] in
      do {
        _ = try await Api.realtime.send(.setFocusStatus(focused: focused))
      } catch {
        self?.log.warning("Failed to report Focus status: \(error)")
        if self?.lastSent?.focused == focused { self?.lastSent = nil }
      }
    }
  }
}
