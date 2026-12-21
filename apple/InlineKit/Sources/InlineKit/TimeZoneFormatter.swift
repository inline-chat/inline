import Foundation

public final class TimeZoneFormatter: @unchecked Sendable {
  public static let shared = TimeZoneFormatter()

  public let dateFormatter: DateFormatter
  private let lock = NSLock()
  private var viewerTimeZoneOverride: TimeZone?

  public init() {
    dateFormatter = DateFormatter()
    dateFormatter.timeStyle = .short
    dateFormatter.dateStyle = .none
  }

  /// The time zone other people's local time is compared with: the one the
  /// user picked in privacy settings, or this device's.
  public var viewerTimeZone: TimeZone {
    lock.withLock { viewerTimeZoneOverride } ?? .autoupdatingCurrent
  }

  /// Follows the manual time zone setting; nil or empty uses this device's.
  public func setViewerTimeZone(identifier: String?) {
    let timeZone = identifier.flatMap { $0.isEmpty ? nil : TimeZone(identifier: $0) }
    lock.withLock { viewerTimeZoneOverride = timeZone }
  }

  /// Whether a time zone is the viewer's own, so its local time adds nothing.
  public func matchesViewer(timeZoneId: String) -> Bool {
    timeZoneId == viewerTimeZone.identifier
  }

  public func formatTimeZoneInfo(userTimeZoneId: String) -> String? {
    let viewerTimeZone = viewerTimeZone
    guard let userTimeZone = TimeZone(identifier: userTimeZoneId),
          userTimeZone.identifier != viewerTimeZone.identifier
    else {
      return nil
    }

    let localTime = lock.withLock {
      dateFormatter.timeZone = userTimeZone
      return dateFormatter.string(from: Date())
    }

    let hourDifference = (Double(userTimeZone.secondsFromGMT()) - Double(viewerTimeZone.secondsFromGMT())) / 3_600.0
    // "+3", "-9", "+5.5" in the user's digits. In right-to-left languages the signed number is isolated
    // left-to-right, or the minus sign drifts to the other side of the digits.
    var timeDiff = hourDifference.formatted(.number.precision(.fractionLength(0 ... 1)).sign(strategy: .always()))
    if Locale.current.language.characterDirection == .rightToLeft {
      timeDiff = "\u{2066}\(timeDiff)\u{2069}"
    }

    return String(localized: "\(localTime) (\(timeDiff) hr)", comment: "Their local time, then the hour difference from yours, as in 4:12 PM (-3 hr)")
  }
}
