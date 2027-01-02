import Foundation
import InlineProtocol

/// When pushes arrive without sound on the user's phone, every night in their time zone. The server
/// does it; the apps only edit the times.
public struct NightSchedule: Codable, Equatable, Sendable {
  /// Off keeps the times for next time.
  public var isEnabled: Bool
  /// Minutes after midnight. An end before the start is the next morning.
  public var startMinute: Int
  public var endMinute: Int

  /// What the settings show until the user picks times.
  public static let suggested = NightSchedule(isEnabled: false, startMinute: 22 * 60, endMinute: 8 * 60)

  public init(isEnabled: Bool, startMinute: Int, endMinute: Int) {
    self.isEnabled = isEnabled
    self.startMinute = startMinute
    self.endMinute = endMinute
  }
}

// MARK: - Text

public extension NightSchedule {
  /// As in "10:00 PM to 8:00 AM", or "Off".
  var summary: String {
    guard isEnabled else { return String(localized: "Off", comment: "The night schedule is off") }
    return String(
      localized: "\(Self.text(startMinute)) to \(Self.text(endMinute))",
      comment: "The times of the night schedule, as in 10:00 PM to 8:00 AM"
    )
  }

  /// A time of day in the user's own clock format.
  static func text(_ minute: Int) -> String {
    Date(timeIntervalSinceReferenceDate: TimeInterval(minute * 60))
      .formatted(Date.FormatStyle(date: .omitted, time: .shortened, timeZone: .gmt))
  }

  /// Every half hour, and the current time if another app picked one in between.
  static func choices(including minute: Int) -> [Int] {
    let halfHours = Array(stride(from: 0, to: 24 * 60, by: 30))
    return halfHours.contains(minute) ? halfHours : (halfHours + [minute]).sorted()
  }
}

// MARK: - Protocol

extension NightSchedule {
  init(_ schedule: InlineProtocol.NightSchedule) {
    self.init(
      isEnabled: schedule.enabled,
      startMinute: Int(schedule.startMinute),
      endMinute: Int(schedule.endMinute)
    )
  }

  func toProtocol() -> InlineProtocol.NightSchedule {
    .with {
      $0.enabled = isEnabled
      $0.startMinute = UInt32(clamping: startMinute)
      $0.endMinute = UInt32(clamping: endMinute)
    }
  }
}
