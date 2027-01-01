import Foundation

/// A time of day given in minutes after midnight.
public enum QuietHourFormat {
  /// In the user's own clock format.
  public static func text(_ minute: Int) -> String {
    Date(timeIntervalSinceReferenceDate: TimeInterval(minute * 60))
      .formatted(Date.FormatStyle(date: .omitted, time: .shortened, timeZone: .gmt))
  }

  /// Every half hour, and the current time if another app picked one in between.
  public static func choices(including minute: Int) -> [Int] {
    let halfHours = Array(stride(from: 0, to: 24 * 60, by: 30))
    return halfHours.contains(minute) ? halfHours : (halfHours + [minute]).sorted()
  }
}
