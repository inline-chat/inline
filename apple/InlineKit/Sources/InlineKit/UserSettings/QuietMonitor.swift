import Combine
import Foundation
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

/// The one place the apps ask whether it is quiet. Follows the synced settings and the clock, so
/// banners, badges and controls all change at the same moment.
@MainActor
public final class QuietMonitor: ObservableObject {
  public static let shared = QuietMonitor(
    settings: INUserSettings.current.notification,
    timeZoneChanges: INUserSettings.current.privacy.$manualTimeZoneValue.map { _ in () }.eraseToAnyPublisher()
  )

  @Published public private(set) var state = QuietState()

  private let settings: NotificationSettingsManager
  private let timeZone: @MainActor () -> TimeZone
  private let now: @MainActor () -> Date
  private var nextChange: Task<Void, Never>?
  private var cancellables = Set<AnyCancellable>()

  init(
    settings: NotificationSettingsManager,
    timeZoneChanges: AnyPublisher<Void, Never> = Empty().eraseToAnyPublisher(),
    timeZone: @escaping @MainActor () -> TimeZone = { TimeZoneFormatter.shared.viewerTimeZone },
    now: @escaping @MainActor () -> Date = { Date() }
  ) {
    self.settings = settings
    self.timeZone = timeZone
    self.now = now

    settings.$quietUntil.combineLatest(settings.$quietHours)
      .sink { [weak self] quietUntil, hours in
        MainActor.assumeIsolated { self?.refresh(quietUntil: quietUntil, hours: hours) }
      }
      .store(in: &cancellables)

    // A timer set before sleep or a clock change can be late; look again.
    var notices = [timeZoneChanges]
    for name in [Notification.Name.NSSystemTimeZoneDidChange, .NSSystemClockDidChange] {
      notices.append(NotificationCenter.default.publisher(for: name).map { _ in () }.eraseToAnyPublisher())
    }
    #if os(macOS)
    notices.append(
      NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didWakeNotification)
        .map { _ in () }.eraseToAnyPublisher()
    )
    #elseif os(iOS)
    notices.append(
      NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)
        .map { _ in () }.eraseToAnyPublisher()
    )
    #endif
    Publishers.MergeMany(notices)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] in
        MainActor.assumeIsolated { self?.refresh() }
      }
      .store(in: &cancellables)
  }

  deinit {
    nextChange?.cancel()
  }

  public var isQuiet: Bool { state.isQuiet }

  // MARK: - Actions

  /// Zen until `date`. The Mac that started it keeps moving the date forward while the user is there.
  public func setZen(until date: Date) {
    // Whole seconds, as the server stores them.
    settings.quietUntil = Date(timeIntervalSince1970: date.timeIntervalSince1970.rounded(.down))
  }

  /// Ends what makes it quiet now: Zen on every device, or only tonight's quiet hours.
  public func end() {
    switch state.reason {
    case .zen:
      settings.quietUntil = nil
    case .night:
      settings.quietHours?.skipUntil = state.changesAt
    case nil:
      break
    }
  }

  // MARK: - Quiet hours

  /// The user's hours, or the suggested ones until they pick some.
  public var hours: QuietHours { settings.quietHours ?? .suggested }

  /// Turning it on means tonight too, also after ending this night early.
  public func setNightsEnabled(_ enabled: Bool) {
    var hours = hours
    hours.isEnabled = enabled
    hours.skipUntil = nil
    settings.quietHours = hours
  }

  public func setNightHours(startMinute: Int? = nil, endMinute: Int? = nil) {
    var hours = hours
    if let startMinute { hours.startMinute = startMinute }
    if let endMinute { hours.endMinute = endMinute }
    settings.quietHours = hours
  }

  /// The line under "Quiet at night": the hours while it is off, and what it does now while it is on.
  public var nightDescription: String {
    let hours = hours
    guard hours.isEnabled else {
      return String(
        localized: "\(QuietHourFormat.text(hours.startMinute)) to \(QuietHourFormat.text(hours.endMinute))",
        comment: "The quiet hours, as in 10:00 PM to 8:00 AM"
      )
    }
    if state.reason == .night {
      return String(localized: "On now, until \(QuietHourFormat.text(hours.endMinute))")
    }
    if let skipUntil = hours.skipUntil, skipUntil > now() {
      return String(localized: "Off for tonight")
    }
    return String(localized: "Every night")
  }

  // MARK: - Following the settings and the clock

  public func refresh() {
    refresh(quietUntil: settings.quietUntil, hours: settings.quietHours)
  }

  private func refresh(quietUntil: Date?, hours: QuietHours?) {
    let now = now()
    let state = QuietState(quietUntil: quietUntil, hours: hours, timeZone: timeZone(), now: now)
    if state != self.state { self.state = state }

    nextChange?.cancel()
    nextChange = state.changesAt.map { changesAt in
      Task { [weak self] in
        try? await Task.sleep(for: .seconds(max(0, changesAt.timeIntervalSince(now))))
        guard !Task.isCancelled else { return }
        self?.refresh()
      }
    }
  }
}
