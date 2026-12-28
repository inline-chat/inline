import Foundation
import Synchronization
@preconcurrency import UserNotifications

/// A bot's callback button carried on a message notification. The server picks which ones a
/// notification may carry (callbacks only, no confirm step, a grant the recipient holds).
public struct NotificationButton: Equatable, Sendable {
  public enum Style: String, Sendable {
    case standard
    case primary
    case destructive
  }

  public let id: String
  public let title: String
  public let style: Style

  public init(id: String, title: String, style: Style) {
    self.id = id
    self.title = title
    self.style = style
  }
}

/// Buttons on message notifications: Reply on every message, plus the bot's own buttons when the
/// message carries some. iOS and macOS register categories ahead of display, so each distinct
/// button set gets its own category, named by a stable hash of its buttons.
public enum NotificationButtons {
  public static let maximumButtons = 3
  /// The server's limits, so both platforms read the same buttons.
  public static let maximumTitleLength = 64
  public static let maximumIDLength = 128
  /// A text field in the notification that sends without opening the chat.
  public static let replyActionIdentifier = "inline.reply"
  /// Category for message notifications without bot buttons: Reply only.
  public static let messageCategoryIdentifier = "inline.message"
  /// Key in a notification's `userInfo` holding the buttons, for the tap handler.
  public static let userInfoKey = "inlineButtons"

  static let buttonActionPrefix = "inline.button:"
  static let buttonCategoryPrefix = "inline.buttons."
  /// Button-set categories kept registered even when no delivered notification uses them.
  static let maximumIdleButtonCategories = 8

  // MARK: Payload

  /// Reads the decrypted push content's `actions` list: `[{ id, title, style }]`.
  public static func buttons(jsonObject: Any?) -> [NotificationButton] {
    guard let items = jsonObject as? [Any] else { return [] }
    var seen = Set<String>()
    var buttons: [NotificationButton] = []
    for item in items {
      guard let item = item as? [String: Any],
            let id = (item["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            let title = (item["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !id.isEmpty, id.count <= maximumIDLength, !title.isEmpty, seen.insert(id).inserted
      else { continue }
      let style = (item["style"] as? String).flatMap(NotificationButton.Style.init(rawValue:)) ?? .standard
      buttons.append(NotificationButton(id: id, title: String(title.prefix(maximumTitleLength)), style: style))
      if buttons.count == maximumButtons { break }
    }
    return buttons
  }

  public static func buttons(userInfo: [AnyHashable: Any]) -> [NotificationButton] {
    buttons(jsonObject: userInfo[userInfoKey])
  }

  /// The `userInfo` value for `buttons`, readable back with `buttons(userInfo:)`.
  public static func userInfoValue(_ buttons: [NotificationButton]) -> [[String: String]] {
    buttons.prefix(maximumButtons).map { ["id": $0.id, "title": $0.title, "style": $0.style.rawValue] }
  }

  // MARK: Categories

  public static func categoryIdentifier(for buttons: [NotificationButton]) -> String {
    let buttons = Array(buttons.prefix(maximumButtons))
    guard !buttons.isEmpty else { return messageCategoryIdentifier }
    // Swift's Hasher is seeded per process; the extension and the app must agree on names.
    var hash: UInt64 = 0xCBF2_9CE4_8422_2325
    for button in buttons {
      for byte in "\(button.id)\u{1F}\(button.title)\u{1F}\(button.style.rawValue)\u{1E}".utf8 {
        hash ^= UInt64(byte)
        hash = hash &* 0x0000_0100_0000_01B3
      }
    }
    return buttonCategoryPrefix + String(hash, radix: 16)
  }

  public static func actionIdentifier(forButtonID id: String) -> String {
    buttonActionPrefix + id
  }

  /// The bot's action ID when `actionIdentifier` is one of its buttons.
  public static func buttonID(fromActionIdentifier actionIdentifier: String) -> String? {
    guard actionIdentifier.hasPrefix(buttonActionPrefix) else { return nil }
    let id = String(actionIdentifier.dropFirst(buttonActionPrefix.count))
    return id.isEmpty ? nil : id
  }

  public static func category(for buttons: [NotificationButton]) -> UNNotificationCategory {
    let buttonActions = buttons.prefix(maximumButtons).map { button in
      // A bot action can book, approve or run something: never from a locked device.
      var options: UNNotificationActionOptions = [.authenticationRequired]
      if button.style == .destructive { options.insert(.destructive) }
      return UNNotificationAction(
        identifier: actionIdentifier(forButtonID: button.id),
        title: button.title,
        options: options
      )
    }
    return UNNotificationCategory(
      identifier: categoryIdentifier(for: buttons),
      actions: buttonActions + [replyAction()],
      intentIdentifiers: [],
      options: []
    )
  }

  private static func replyAction() -> UNNotificationAction {
    #if os(macOS)
    // A notification can sit on the lock screen: sending from it needs an unlocked Mac.
    UNTextInputNotificationAction(
      identifier: replyActionIdentifier,
      title: String(localized: "Reply"),
      options: [.authenticationRequired],
      textInputButtonTitle: String(localized: "Send"),
      textInputPlaceholder: String(localized: "Message")
    )
    #else
    // Sends from a locked iPhone too, as other chat apps do.
    UNTextInputNotificationAction(
      identifier: replyActionIdentifier,
      title: String(localized: "Reply"),
      options: [],
      icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"),
      textInputButtonTitle: String(localized: "Send"),
      textInputPlaceholder: String(localized: "Message")
    )
    #endif
  }

  /// Makes sure the category for `buttons` is registered, without dropping categories delivered
  /// notifications still use. Registration replaces the whole set, so it merges.
  public static func register(
    _ buttons: [NotificationButton],
    center: UNUserNotificationCenter = .current()
  ) async {
    // Reading and writing the set must not interleave in this process, or the later write drops
    // the earlier one's category. (The extension and the app are separate processes; rare.)
    await registrations.enqueue { await registerNow(buttons, center: center) }
  }

  private static let registrations = SerialQueue()
  /// Button categories registered last: their notifications may not be delivered yet.
  private static let recentlyRegistered = Mutex<[String]>([])

  private static func registerNow(_ buttons: [NotificationButton], center: UNUserNotificationCenter) async {
    let needed = category(for: buttons)
    let message = category(for: [])
    let recent = recentlyRegistered.withLock { recent in
      recent.removeAll { $0 == needed.identifier }
      recent = (recent + [needed.identifier]).suffix(maximumIdleButtonCategories)
      return Set(recent)
    }
    let existing = await center.notificationCategories()
    // Compared whole, not by name: categories outlive the app, so an update or a language change
    // has to replace the ones an earlier launch registered.
    if existing.contains(needed), existing.contains(message) { return }

    var categories = existing.filter { !$0.identifier.hasPrefix(buttonCategoryPrefix) }
    let buttonCategories = existing.filter { $0.identifier.hasPrefix(buttonCategoryPrefix) }
    if buttonCategories.count < maximumIdleButtonCategories {
      categories.formUnion(buttonCategories)
    } else {
      let inUse = recent.union(await center.deliveredNotifications().map(\.request.content.categoryIdentifier))
      categories.formUnion(buttonCategories.filter { inUse.contains($0.identifier) })
    }
    categories = categories.filter { $0.identifier != needed.identifier && $0.identifier != messageCategoryIdentifier }
    categories.insert(message)
    categories.insert(needed)
    center.setNotificationCategories(categories)
    // The set is applied asynchronously; reading it back waits until it is.
    _ = await center.notificationCategories()
  }
}

/// Runs async jobs one after another, each to completion, in call order.
private actor SerialQueue {
  private var tail: Task<Void, Never>?

  func enqueue(_ job: @escaping @Sendable () async -> Void) async {
    let previous = tail
    let task = Task {
      await previous?.value
      await job()
    }
    tail = task
    await task.value
  }
}
