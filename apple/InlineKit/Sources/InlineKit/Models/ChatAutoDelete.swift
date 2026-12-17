import Foundation

/// Auto-delete periods and their wording, shared by the pickers, the service message and the badge.
/// Auto-delete removes chat history on the server; it does not promise to erase uploaded files.
public enum ChatAutoDelete {
  public static let day = 86_400

  /// Off is 0. The server accepts any whole number of days up to a year.
  public static let presets: [Int] = [day, 7 * day, 30 * day]

  /// "1 day", "1 week", "1 month", "3 weeks", "45 days".
  public static func label(_ period: Int) -> String {
    let days = max(1, period / day)
    switch days {
      case 1: return String(localized: "1 day")
      case 7: return String(localized: "1 week")
      case 30: return String(localized: "1 month")
      case let days where days % 7 == 0 && days < 30: return String(localized: "\(days / 7) weeks")
      default: return String(localized: "\(days) days")
    }
  }

  /// Compact form for the timer badge: "1d", "1w", "1m", "45d".
  public static func shortLabel(_ period: Int) -> String {
    let days = max(1, period / day)
    switch days {
      case 30: return "1m"
      case let days where days % 7 == 0 && days < 30: return "\(days / 7)w"
      default: return "\(days)d"
    }
  }

  /// Menu title for a picker row; 0 is Off.
  public static func menuTitle(_ period: Int) -> String {
    period > 0 ? label(period) : String(localized: "Off")
  }

  /// The change on its own, without an actor: "Set messages to auto-delete after 1 week".
  /// With an actor, service messages use their own sentence (Message.serviceDisplaySegments).
  public static func serviceText(period: Int) -> String {
    period > 0 ? String(localized: "Set messages to auto-delete after \(label(period))") : String(localized: "Turned off auto-delete")
  }

  /// Turning it on or shortening it deletes existing history right away, so it needs a confirmation.
  public static func needsConfirmation(from current: Int?, to next: Int) -> Bool {
    guard next > 0 else { return false }
    guard let current, current > 0 else { return true }
    return next < current
  }

  public static func confirmationTitle(_ period: Int) -> String {
    String(localized: "Auto-delete messages after \(label(period))?")
  }

  public static func confirmationMessage(_ period: Int) -> String {
    String(localized: "Messages older than \(label(period)) will be deleted for everyone, now and from then on. This can't be undone.")
  }

  /// Footer under the picker. Says what it does without promising disappearing messages; short enough
  /// for the three lines an iOS menu gives it.
  public static let explanation = "Deletes older messages for everyone in this chat."

  #if DEBUG
  /// `--auto-delete-harness-confirm`: harness screens open the turn-on confirmation for one day, for
  /// screenshots. Debug builds only.
  public static var debugConfirmationPeriod: Int? {
    CommandLine.arguments.contains("--auto-delete-harness-confirm") ? day : nil
  }
  #endif
}
