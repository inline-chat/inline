import Foundation
import InlineProtocol

/// Hours that are quiet every night, in the user's time zone.
public struct QuietHours: Codable, Equatable, Sendable {
  /// Off keeps the hours for next time.
  public var isEnabled: Bool
  /// Minutes after midnight. An end before the start is the next morning.
  public var startMinute: Int
  public var endMinute: Int
  /// Ended early: not quiet before this time.
  public var skipUntil: Date?

  /// What the settings show until the user picks hours.
  public static let suggested = QuietHours(isEnabled: false, startMinute: 22 * 60, endMinute: 8 * 60)

  public init(isEnabled: Bool, startMinute: Int, endMinute: Int, skipUntil: Date? = nil) {
    self.isEnabled = isEnabled
    self.startMinute = startMinute
    self.endMinute = endMinute
    self.skipUntil = skipUntil
  }
}

extension QuietHours {
  init(_ hours: InlineProtocol.QuietHours) {
    self.init(
      isEnabled: hours.enabled,
      startMinute: Int(hours.startMinute),
      endMinute: Int(hours.endMinute),
      skipUntil: hours.hasSkipUntil ? Date(timeIntervalSince1970: TimeInterval(hours.skipUntil)) : nil
    )
  }

  func toProtocol() -> InlineProtocol.QuietHours {
    .with {
      $0.enabled = isEnabled
      $0.startMinute = UInt32(clamping: startMinute)
      $0.endMinute = UInt32(clamping: endMinute)
      if let skipUntil { $0.skipUntil = Int64(skipUntil.timeIntervalSince1970) }
    }
  }
}

/// Whether the user is quiet: nothing rings and no badge shows, except that an urgent nudge still
/// rings. Zen and quiet hours are the two reasons, with one and the same effect.
///
/// The server applies the same rule to phone pushes (`quietState` in `quiet.ts`).
public struct QuietState: Equatable, Sendable {
  public enum Reason: Equatable, Sendable { case zen, night }

  /// Nil when not quiet. Zen is named when both apply, because it is the one the user just turned on.
  public var reason: Reason?
  /// When this state ends: the end of `reason`, or the next night's start. Nil when nothing is set.
  public var changesAt: Date?

  public var isQuiet: Bool { reason != nil }

  public init(reason: Reason? = nil, changesAt: Date? = nil) {
    self.reason = reason
    self.changesAt = changesAt
  }

  public init(quietUntil: Date?, hours: QuietHours?, timeZone: TimeZone, now: Date) {
    if let quietUntil, quietUntil > now {
      self.init(reason: .zen, changesAt: quietUntil)
      return
    }
    let nights = hours.map { Self.nights($0, timeZone: timeZone, around: now) } ?? []
    if let tonight = nights.first(where: { $0.contains(now) }) {
      self.init(reason: .night, changesAt: tonight.upperBound)
    } else {
      self.init(changesAt: nights.map(\.lowerBound).filter { $0 > now }.min())
    }
  }

  /// The nights from yesterday's to the one after tomorrow, without what was ended early.
  private static func nights(_ hours: QuietHours, timeZone: TimeZone, around now: Date) -> [Range<Date>] {
    guard hours.isEnabled, hours.startMinute != hours.endMinute else { return [] }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let today = calendar.startOfDay(for: now)

    func moment(day: Int, minute: Int) -> Date? {
      guard let date = calendar.date(byAdding: .day, value: day, to: today) else { return nil }
      return calendar.date(
        bySettingHour: minute / 60,
        minute: minute % 60,
        second: 0,
        of: date,
        matchingPolicy: .nextTimePreservingSmallerComponents
      )
    }

    let endsNextDay = hours.endMinute < hours.startMinute
    return (-1 ... 2).compactMap { day in
      guard let start = moment(day: day, minute: hours.startMinute),
            let end = moment(day: endsNextDay ? day + 1 : day, minute: hours.endMinute)
      else { return nil }
      let from = max(start, hours.skipUntil ?? start)
      return from < end ? from ..< end : nil
    }
  }
}
